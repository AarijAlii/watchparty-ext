const http = require("http");
const WebSocket = require("ws");
const crypto = require("crypto");

const PORT = process.env.PORT || 8080;
const MAX_PEERS = 8;
const EMPTY_ROOM_TTL_MS = 2 * 60 * 1000; // keep empty rooms briefly so a page reload can rejoin
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L confusion
const CODE_LENGTH = 6;
const MAX_NAME = 24;
const ACTIONS = new Set(["init", "play", "pause", "seek", "rate"]);

/** code -> { code, peers: Map<clientId, ws>, leaderId, state, seq, emptyTimer } */
const rooms = new Map();

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true, service: "ary-party", rooms: rooms.size }));
  }
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("ARY Party signaling server");
});
const wss = new WebSocket.Server({ server, maxPayload: 16 * 1024 });

const send = (ws, obj) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); };
const error = (ws, code, message) => send(ws, { type: "error", code, message });
function broadcast(room, obj, except = null) { for (const p of room.peers.values()) if (p !== except) send(p, obj); }

function cleanCode(code) { return String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8); }
function cleanName(name) { return String(name || "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME); }
function cleanClientId(id) { const s = String(id || ""); return /^[A-Za-z0-9-]{8,64}$/.test(s) ? s : crypto.randomUUID(); }
function randomCode(len, alphabet = CODE_ALPHABET) { let s = ""; for (let i = 0; i < len; i++) s += alphabet[crypto.randomInt(alphabet.length)]; return s; }
function newRoomCode() { let c; do c = randomCode(CODE_LENGTH); while (rooms.has(c)); return c; }

function uniqueName(room, wanted, selfId) {
  const taken = new Set([...room.peers.values()].filter(p => p.id !== selfId).map(p => p.name.toLowerCase()));
  if (!taken.has(wanted.toLowerCase())) return wanted;
  for (let n = 2; ; n++) { const c = `${wanted.slice(0, MAX_NAME - 3)} ${n}`; if (!taken.has(c.toLowerCase())) return c; }
}
const members = room => [...room.peers.values()].map(p => ({ id: p.id, name: p.name }));

/** Validates a client-supplied playback state. `at` is the client's estimate of server time. */
function cleanState(s, fallbackRate = 1) {
  if (!s || typeof s.time !== "number" || !Number.isFinite(s.time) || s.time < 0 || s.time > 1e6) return null;
  // Out-of-range speeds (players use 0 while scrubbing) keep the current room speed instead of being clamped.
  const rate = typeof s.rate === "number" && s.rate >= 0.25 && s.rate <= 4 ? s.rate : fallbackRate;
  const now = Date.now();
  // Trust the client's (clock-corrected) timestamp only if it is plausible; otherwise use arrival time.
  const at = typeof s.at === "number" && Math.abs(s.at - now) < 5000 ? Math.min(s.at, now) : now;
  return { time: s.time, paused: !!s.paused, rate, at };
}

/** Token bucket per socket, to stop one client flooding a room. */
function allow(bucket, capacity, perSecond) {
  const now = Date.now();
  bucket.tokens = Math.min(capacity, bucket.tokens + ((now - bucket.last) / 1000) * perSecond);
  bucket.last = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

function addPeer(room, ws, msg) {
  const clientId = cleanClientId(msg.clientId);
  const existing = room.peers.get(clientId);
  if (existing && existing !== ws) {
    // Same browser tab reconnecting (reload / network blip): replace the stale socket.
    existing.replaced = true;
    room.peers.delete(clientId);
    existing.close(4000, "Replaced by a newer connection");
  } else if (room.peers.size >= MAX_PEERS) {
    return error(ws, "room_full", `This room is full (${MAX_PEERS} people max).`);
  }
  if (room.emptyTimer) { clearTimeout(room.emptyTimer); room.emptyTimer = null; }

  ws.id = clientId;
  ws.room = room.code;
  ws.name = uniqueName(room, cleanName(msg.name) || `Guest-${randomCode(4)}`, clientId);
  room.peers.set(clientId, ws);
  if (!room.leaderId || !room.peers.has(room.leaderId)) room.leaderId = clientId;

  send(ws, { type: "joined", room: room.code, you: { id: ws.id, name: ws.name }, leaderId: room.leaderId,
    members: members(room), state: room.state, seq: room.seq });
  broadcast(room, { type: "peer", joined: true, rejoined: !!existing, name: ws.name, members: members(room), leaderId: room.leaderId }, ws);
}

function removePeer(ws) {
  const room = ws.room && rooms.get(ws.room);
  ws.room = null;
  if (!room || room.peers.get(ws.id) !== ws) return;
  room.peers.delete(ws.id);
  let promoted = null;
  if (room.leaderId === ws.id) {
    const next = room.peers.values().next().value; // longest-connected peer
    room.leaderId = next ? next.id : null;
    promoted = next ? next.name : null;
  }
  broadcast(room, { type: "peer", joined: false, name: ws.name, members: members(room), leaderId: room.leaderId, promoted });
  if (room.peers.size === 0) {
    room.emptyTimer = setTimeout(() => { if (room.peers.size === 0) rooms.delete(room.code); }, EMPTY_ROOM_TTL_MS);
  }
}

wss.on("connection", ws => {
  ws.id = null; ws.room = null; ws.name = null; ws.isAlive = true;
  ws.bucket = { tokens: 40, last: Date.now() };
  ws.chatBucket = { tokens: 8, last: Date.now() };
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("error", () => {});

  ws.on("message", raw => {
    if (!allow(ws.bucket, 40, 20)) return;
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return error(ws, "bad_message", "Invalid message."); }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "time") {
      // Clock sync: client estimates (server clock - its clock) from this reply.
      return send(ws, { type: "time", t0: msg.t0, server: Date.now() });
    }

    if (msg.type === "create" || msg.type === "join") {
      if (ws.room) return error(ws, "already_joined", "Already in a room.");
      let room;
      if (msg.type === "create") {
        room = { code: newRoomCode(), peers: new Map(), leaderId: null, state: null, seq: 0, emptyTimer: null };
        rooms.set(room.code, room);
      } else {
        const code = cleanCode(msg.room);
        if (code.length !== CODE_LENGTH) return error(ws, "bad_code", "Room code must be six characters.");
        room = rooms.get(code);
        if (!room) return error(ws, "room_not_found", "Room not found. Check the code, or ask your friend to create a new room.");
      }
      return addPeer(room, ws, msg);
    }

    const room = ws.room && rooms.get(ws.room);
    if (!room) return error(ws, "not_joined", "Join a room first.");

    if (msg.type === "sync") {
      // Any member may play / pause / seek / change speed. Last action wins.
      const action = ACTIONS.has(msg.action) ? msg.action : "seek";
      if (action === "init" && room.state) return; // initial state only seeds an empty room
      const state = cleanState(msg.state, room.state ? room.state.rate : 1);
      if (!state) return;
      room.seq += 1;
      room.state = state;
      broadcast(room, { type: "sync", kind: "command", action, seq: room.seq, state, by: ws.id, name: ws.name });
    } else if (msg.type === "heartbeat") {
      // The leader's periodic position report keeps everyone from drifting. It only refines the
      // timeline of the current state: stale heartbeats (sent before the leader saw the latest
      // command) are dropped so they can never undo someone else's pause/seek.
      if (ws.id !== room.leaderId || !room.state || msg.seq !== room.seq) return;
      const state = cleanState(msg.state, room.state.rate);
      if (!state || state.paused !== room.state.paused || state.rate !== room.state.rate) return;
      room.state = state;
      broadcast(room, { type: "sync", kind: "heartbeat", seq: room.seq, state }, ws);
    } else if (msg.type === "chat") {
      const message = String(msg.message || "").trim().slice(0, 500);
      if (!message) return;
      if (!allow(ws.chatBucket, 8, 1)) return error(ws, "rate_limited", "You're sending messages too fast.");
      broadcast(room, { type: "chat", from: ws.id, name: ws.name, message, at: Date.now() });
    } else if (msg.type === "leave") {
      removePeer(ws);
      ws.close(1000, "Left room");
    }
  });

  ws.on("close", () => { if (!ws.replaced) removePeer(ws); });
});

const heartbeat = setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.isAlive) { ws.terminate(); return; }
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);
wss.on("close", () => clearInterval(heartbeat));
server.listen(PORT, () => console.log(`ARY Party server listening on ${PORT}`));
