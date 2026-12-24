(() => {
  // A newer copy of this script (e.g. injected again after the extension reloads) replaces older ones.
  const TEARDOWN_EVENT = "ary-party:teardown";
  document.dispatchEvent(new CustomEvent(TEARDOWN_EVENT));

  const SERVER = String(globalThis.ARY_PARTY_SERVER || "").replace(/\/+$/, "");
  const SESSION_KEY = "aryParty.session";
  const CLIENT_KEY = "aryParty.clientId";
  const COLLAPSED_KEY = "aryPartySidebarCollapsed";
  const SIDEBAR_WIDTH = 340;
  const HEARTBEAT_MS = 2000;
  const COMMAND_TOLERANCE = 0.5;   // s of drift accepted after someone's play/pause/seek
  const HEARTBEAT_TOLERANCE = 1.2; // s of drift accepted during normal playback
  const LOCAL_SEEK_MIN = 1.0;      // a local seek closer than this to the room position is not an action
  const JOIN_TIMEOUT_MS = 60000;   // free hosts can take ~30-50 s to wake up

  let ws = null, connected = false, session = null, me = null, leaderId = null, members = [];
  let roomState = null, roomSeq = 0, awaitingEchoUntil = 0;
  let pendingJoin = null, creating = false, reconnectTimer = null, reconnectDelay = 1000;
  let heartbeatTimer = null, clockTimer = null, videoTimer = null, seekTimer = null;
  let clockSamples = [], clockOffset = 0;
  let video = null, ignoreSeekUntil = 0;
  let ui = null, collapsed = false, unread = 0;

  const clientId = (() => {
    try {
      let id = sessionStorage.getItem(CLIENT_KEY);
      if (!id) { id = crypto.randomUUID(); sessionStorage.setItem(CLIENT_KEY, id); }
      return id;
    } catch { return crypto.randomUUID(); }
  })();

  /* ---------------- helpers ---------------- */

  const serverNow = () => Date.now() + clockOffset;
  const isLeader = () => !!me && leaderId === me.id;
  const userInitiated = () => !navigator.userActivation || navigator.userActivation.isActive;
  // Players briefly set odd speeds (e.g. 0 while scrubbing / fast-forwarding); never share those.
  const validRate = r => typeof r === "number" && r >= 0.25 && r <= 4;
  const cleanName = n => String(n || "").replace(/\s+/g, " ").trim().slice(0, 24);

  function fmt(t) {
    t = Math.max(0, Math.floor(t || 0));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = String(t % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
  }

  const NAME_KEY = "aryPartyName";
  const INVITE_RE = /[#&]aryparty=([A-Za-z0-9]{6})/;
  /** Link to this episode that opens it and invites the person into the room. */
  function inviteLink(code = session?.room) {
    if (!code) return null;
    const u = new URL(location.href);
    u.hash = `aryparty=${code}`;
    return u.href;
  }

  function loadSession() { try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch { return null; } }
  function saveSession() {
    try { session ? sessionStorage.setItem(SESSION_KEY, JSON.stringify(session)) : sessionStorage.removeItem(SESSION_KEY); } catch {}
  }

  function send(obj) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }

  /* ---------------- clock sync ---------------- */
  // Estimate (server clock − local clock) from the lowest-latency ping, so playback positions can be
  // timestamped in server time and extrapolated correctly even if the two PCs' clocks disagree.

  function pingClock() { send({ type: "time", t0: Date.now() }); }
  function onTime(msg) {
    const t1 = Date.now(), rtt = t1 - msg.t0;
    if (!(rtt >= 0 && rtt < 10000) || typeof msg.server !== "number") return;
    clockSamples.push({ rtt, offset: msg.server + rtt / 2 - t1 });
    if (clockSamples.length > 10) clockSamples.shift();
    clockOffset = clockSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).offset;
  }

  /* ---------------- video ---------------- */

  const VIDEO_EVENTS = ["play", "pause", "seeked", "ratechange"];
  const area = v => { const r = v.getBoundingClientRect(); return r.width * r.height; };

  function findVideo() {
    // Stick with the bound video while it is still on the page; otherwise prefer the visible video
    // with the longest duration (the episode rather than a short ad), then the largest.
    if (video && video.isConnected && area(video) > 0) return video;
    const vids = [...document.querySelectorAll("video")];
    if (!vids.length) return null;
    const dur = v => (Number.isFinite(v.duration) ? v.duration : 0);
    return vids.sort((a, b) => (area(b) > 0) - (area(a) > 0) || dur(b) - dur(a) || area(b) - area(a))[0];
  }

  function bindVideo(v) {
    if (video === v) return;
    if (video) VIDEO_EVENTS.forEach(ev => video.removeEventListener(ev, onLocalEvent));
    video = v;
    if (!v) return;
    VIDEO_EVENTS.forEach(ev => v.addEventListener(ev, onLocalEvent));
    if (connected) roomState ? applyRoomState(roomState, COMMAND_TOLERANCE) : sendInit();
  }
  const watchVideo = () => bindVideo(findVideo());

  function expectedTime(state) {
    if (state.paused) return state.time;
    return state.time + (Math.max(0, serverNow() - state.at) / 1000) * (state.rate || 1);
  }

  function localState() {
    return { time: video.currentTime, paused: video.paused, rate: validRate(video.playbackRate) ? video.playbackRate : roomState?.rate || 1, at: serverNow() };
  }

  async function applyRoomState(state, tolerance) {
    const v = video;
    if (!v || !state) return;
    if (validRate(state.rate) && Math.abs(v.playbackRate - state.rate) > 0.001) v.playbackRate = state.rate;
    let target = expectedTime(state);
    if (Number.isFinite(v.duration)) target = Math.min(target, Math.max(0, v.duration - 0.25));
    if (Math.abs(v.currentTime - target) > tolerance) {
      ignoreSeekUntil = Date.now() + 4000; // our own seek must not be re-broadcast
      v.currentTime = target;
    }
    if (state.paused) {
      if (!v.paused) v.pause();
      showBlocked(false);
    } else if (v.paused) {
      try { await v.play(); showBlocked(false); }
      catch (e) { if (e && e.name === "NotAllowedError") showBlocked(true); }
    } else showBlocked(false);
  }

  // Local play/pause/seek/speed changes made by this person are shared with the room.
  // Changes caused by applying someone else's action (or by the site itself, without a user
  // gesture) are filtered out so they are never echoed back.
  function onLocalEvent(e) {
    if (!connected || !video) return;
    if (e.type === "seeked" && Date.now() < ignoreSeekUntil) { ignoreSeekUntil = 0; return; }
    if (!userInitiated()) return;
    if (e.type === "play" || e.type === "pause") {
      if (roomState && roomState.paused === video.paused) return;
      clearTimeout(seekTimer); seekTimer = null; // play/pause carries the position anyway
      sendCommand(video.paused ? "pause" : "play");
    } else if (e.type === "ratechange") {
      if (!validRate(video.playbackRate) || (roomState && Math.abs(roomState.rate - video.playbackRate) < 0.001)) return;
      sendCommand("rate");
    } else if (e.type === "seeked") {
      clearTimeout(seekTimer); // dragging the scrubber fires many seeks; send the last one
      seekTimer = setTimeout(() => {
        seekTimer = null;
        if (!video || (roomState && Math.abs(expectedTime(roomState) - video.currentTime) < LOCAL_SEEK_MIN)) return;
        sendCommand("seek");
      }, 250);
    }
  }

  // ARY Plus pauses its player when the window is minimized or the tab is hidden, and plays it again on
  // return. In a room, playback follows the room instead. The first listener runs before the site's
  // handler and the second right after it, so the site's change is undone before it takes effect (and
  // is never mistaken for this person pausing the room).
  let pausedBeforeHide = null;
  function beforeVisibilityChange() { pausedBeforeHide = session && video ? video.paused : null; }
  function afterVisibilityChange() {
    if (pausedBeforeHide === null || !video || video.paused === pausedBeforeHide) return;
    if (pausedBeforeHide) video.pause();
    else video.play().catch(() => {}); // if refused, the next heartbeat retries
  }
  window.addEventListener("visibilitychange", beforeVisibilityChange, true);
  window.addEventListener("visibilitychange", afterVisibilityChange);

  function sendCommand(action) {
    if (!video) return;
    roomState = localState();
    awaitingEchoUntil = Date.now() + 3000; // ignore heartbeats that predate this action
    send({ type: "sync", action, state: roomState });
  }

  function sendInit() { if (video && !roomState) send({ type: "sync", action: "init", state: localState() }); }

  function sendHeartbeat() {
    const v = video;
    // Sent while paused too, so anyone whose player changed on its own (not shared) is put back.
    if (!connected || !isLeader() || !v || !roomState || Date.now() < awaitingEchoUntil) return;
    if (v.paused !== roomState.paused || v.seeking || Math.abs(v.playbackRate - roomState.rate) > 0.001) return;
    if (!v.paused && v.readyState < 3) return; // buffering: don't drag everyone back
    roomState = localState();
    send({ type: "heartbeat", seq: roomSeq, state: roomState });
  }

  /* ---------------- connection ---------------- */

  function stopTimers() {
    clearInterval(heartbeatTimer); clearInterval(clockTimer); clearTimeout(seekTimer);
    heartbeatTimer = clockTimer = seekTimer = null;
  }

  function dropSocket() {
    if (!ws) return;
    const old = ws; ws = null; // detach first so a late close event can't touch the new connection
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try { old.close(); } catch {}
  }

  function connect(intent) {
    clearTimeout(reconnectTimer);
    dropSocket();
    stopTimers();
    connected = false;
    setStatus("Connecting…", "pending");
    const sock = new WebSocket(SERVER);
    ws = sock;
    sock.onopen = () => {
      clockSamples = [];
      for (let i = 0; i < 5; i++) setTimeout(() => { if (ws === sock) pingClock(); }, i * 200);
      clockTimer = setInterval(pingClock, 20000);
      send({ ...intent, name: session.name, clientId });
    };
    sock.onmessage = e => { let msg; try { msg = JSON.parse(e.data); } catch { return; } onMessage(msg); };
    sock.onclose = e => {
      ws = null; connected = false; stopTimers();
      if (e.code === 4000) { // the same tab identity connected elsewhere (e.g. a duplicated tab)
        addSystem("Disconnected: this room was opened in another tab.");
        endSession(false);
        return setStatus("Disconnected", "bad");
      }
      scheduleReconnect();
    };
    sock.onerror = () => {}; // onclose follows
  }

  function scheduleReconnect() {
    if (!session) return;
    if (!session.joinedOnce) { failJoin("Could not reach the ARY Party server. It may be waking up — try again in a minute."); return; }
    setStatus("Reconnecting…", "pending");
    reconnectTimer = setTimeout(() => connect({ type: "join", room: session.room }), reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 15000);
  }

  function onMessage(msg) {
    switch (msg.type) {
      case "time": return onTime(msg);
      case "joined": return onJoined(msg);
      case "sync": return onSync(msg);
      case "chat": return addChat(msg);
      case "peer": return onPeer(msg);
      case "error": return onServerError(msg);
    }
  }

  function onJoined(msg) {
    connected = true; reconnectDelay = 1000;
    me = msg.you; leaderId = msg.leaderId; members = msg.members || [];
    const first = !session.joinedOnce, rejoinAfterReload = session.joinedOnce && !ui.chat.childElementCount;
    // Keep the assigned name (e.g. Guest-XXXX) so reconnects and reloads don't rename this person.
    session.room = msg.room; session.name = me.name; session.joinedOnce = true; saveSession();
    roomSeq = msg.seq; roomState = msg.state; awaitingEchoUntil = 0;
    renderRoom();
    setStatus("Connected", "ok");
    if (first && creating) addSystem("Room created. Click \"Copy invite link\" and send it to your friends: it opens this episode and joins them to the room.");
    else if (first || rejoinAfterReload) addSystem(`You joined as ${me.name}.`);
    else addSystem("Reconnected.");
    creating = false;
    heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_MS);
    watchVideo();
    if (video) roomState ? applyRoomState(roomState, COMMAND_TOLERANCE) : sendInit();
    if (pendingJoin) { clearTimeout(pendingJoin.timer); pendingJoin.resolve({ ok: true, room: msg.room, name: me.name }); pendingJoin = null; }
  }

  function onSync(msg) {
    if (!msg.state || msg.seq < roomSeq) return;
    if (msg.kind === "heartbeat") {
      if (msg.seq !== roomSeq || Date.now() < awaitingEchoUntil) return;
      roomState = msg.state;
      // While paused a seek is cheap, so line frames up closely; while playing, avoid needless rebuffering.
      return applyRoomState(roomState, roomState.paused ? COMMAND_TOLERANCE : HEARTBEAT_TOLERANCE);
    }
    roomSeq = msg.seq; roomState = msg.state;
    if (me && msg.by === me.id) awaitingEchoUntil = 0;
    const who = me && msg.by === me.id ? "You" : msg.name;
    const t = fmt(msg.state.time);
    const text = { play: `${who} pressed play at ${t}`, pause: `${who} paused at ${t}`, seek: `${who} jumped to ${t}`,
      rate: `${who} set speed to ${msg.state.rate}×` }[msg.action];
    if (text) addSystem(text);
    applyRoomState(roomState, COMMAND_TOLERANCE);
  }

  function onPeer(msg) {
    members = msg.members || members; leaderId = msg.leaderId;
    renderMembers();
    if (!msg.rejoined) addSystem(`${msg.name} ${msg.joined ? "joined" : "left"}.`);
    if (msg.promoted) addSystem(isLeader() ? "You are now the host." : `${msg.promoted} is now the host.`);
  }

  function onServerError(msg) {
    if (!connected && ["room_not_found", "room_full", "bad_code"].includes(msg.code)) {
      if (pendingJoin) return failJoin(msg.message);
      addSystem(msg.message || "The room has closed.");
      endSession(false);
      setStatus("Room closed", "bad");
      return;
    }
    addSystem(msg.message || "Something went wrong.");
  }

  function failJoin(message) {
    if (pendingJoin) { clearTimeout(pendingJoin.timer); pendingJoin.reject(new Error(message)); pendingJoin = null; }
    addSystem(message);
    endSession(false);
    setStatus("Not connected", "bad");
  }

  /** Closes the connection. `leave` tells the room we left; otherwise this tab may rejoin later. */
  function stopConnection(leave) {
    clearTimeout(reconnectTimer);
    clearInterval(videoTimer); videoTimer = null;
    stopTimers();
    if (leave) send({ type: "leave" });
    dropSocket();
    bindVideo(null);
    connected = false; me = null; leaderId = null; members = []; roomState = null; roomSeq = 0;
  }

  function endSession(leave = true) { stopConnection(leave); session = null; creating = false; saveSession(); }

  function start(intent, name) {
    if (!SERVER || SERVER.includes("YOUR-SERVER-HOST")) {
      throw new Error("Server not configured. Follow the README to deploy the ARY Party server and set config.js.");
    }
    if (pendingJoin) failJoin("Cancelled.");
    endSession(true);
    session = { room: intent.room || null, name: cleanName(name), joinedOnce: false };
    creating = intent.type === "create";
    ensureUI();
    hideInvite();
    ui.chat.textContent = "";
    renderRoom();
    videoTimer = setInterval(watchVideo, 1000);
    return new Promise((resolve, reject) => {
      pendingJoin = { resolve, reject, timer: setTimeout(() => failJoin("Timed out reaching the server. It may be waking up — try again in a minute."), JOIN_TIMEOUT_MS) };
      connect(intent);
    });
  }

  function resume(saved) {
    session = saved;
    ensureUI();
    renderRoom();
    videoTimer = setInterval(watchVideo, 1000);
    connect({ type: "join", room: session.room });
  }

  function leave() { endSession(true); removeUI(); }

  /* ---------------- sidebar UI ---------------- */

  const CSS = `
    :host{all:initial}
    *{box-sizing:border-box;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
    [hidden]{display:none!important}
    button{font:inherit;border:0;cursor:pointer;color:inherit;background:none}
    .side{position:fixed;top:0;right:0;width:${SIDEBAR_WIDTH}px;height:100vh;display:flex;flex-direction:column;
      background:#10131b;color:#f4f6fb;border-left:1px solid #2a3142;font-size:13px;box-shadow:-8px 0 30px #0006;
      transition:transform .2s ease}
    .collapsed .side{transform:translateX(100%);box-shadow:none}
    .tab{position:fixed;top:50%;right:0;transform:translateY(-50%);width:34px;height:64px;border-radius:12px 0 0 12px;
      background:#6d5dfc;color:#fff;font-size:15px;display:none;align-items:center;justify-content:center;box-shadow:-4px 0 18px #0007}
    .collapsed .tab{display:flex}
    .badge{position:absolute;top:-6px;left:-6px;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:#ef4444;
      font-size:11px;font-weight:700;display:grid;place-items:center}
    header{display:flex;align-items:center;gap:10px;padding:14px;border-bottom:1px solid #232a39}
    .logo{width:32px;height:32px;border-radius:10px;background:#6d5dfc;display:grid;place-items:center;font-size:14px;flex:none}
    .title{flex:1;min-width:0}.title b{font-size:15px}
    .status{display:flex;align-items:center;gap:6px;color:#9ba4b5;font-size:11px;margin-top:2px}
    .dot{width:7px;height:7px;border-radius:50%;background:#6b7280}.dot.ok{background:#4ade80}.dot.pending{background:#fbbf24}.dot.bad{background:#f87171}
    .icon{width:30px;height:30px;border-radius:8px;background:#1a2030;font-size:16px;color:#c8ced9}
    .icon:hover{background:#252c3e}
    .room{padding:12px 14px;border-bottom:1px solid #232a39}
    .code-row{display:flex;align-items:center;gap:8px}
    .label{font-size:10px;color:#9ba4b5;letter-spacing:1px}
    .code{flex:1;font-size:17px;letter-spacing:3px}
    .small{padding:5px 10px;border-radius:7px;background:#1a2030;border:1px solid #343b4c;font-size:11px;font-weight:600}
    .small:hover{background:#252c3e}
    .members{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
    .chip{padding:3px 8px;border-radius:20px;background:#1a2030;border:1px solid #2f3647;font-size:11px;color:#dbe0ea;max-width:100%;
      overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .chip.me{border-color:#6d5dfc}.chip em{font-style:normal;color:#a5b4fc;margin-left:4px}
    .hint{margin:8px 0 0;color:#778195;font-size:11px}
    .blocked{margin:10px 14px 0;padding:9px 10px;border-radius:9px;background:#3a2f12;border:1px solid #6b5a1e;color:#fde68a;
      display:flex;align-items:center;gap:8px;font-size:12px}
    .blocked span{flex:1}
    .chat{flex:1;overflow-y:auto;padding:12px 14px;display:flex;flex-direction:column;gap:8px}
    .sys{align-self:center;text-align:center;color:#8590a3;font-size:11px;padding:2px 6px}
    .msg{align-self:flex-start;max-width:85%;background:#1c2333;padding:7px 10px;border-radius:10px 10px 10px 3px;overflow-wrap:anywhere;line-height:1.4}
    .msg.mine{align-self:flex-end;background:#3b3398;border-radius:10px 10px 3px 10px}
    .msg small{display:block;color:#a5b4fc;font-size:10px;margin-bottom:2px}.msg.mine small{color:#d4cffd}
    .composer{display:flex;gap:6px;padding:10px 14px;border-top:1px solid #232a39}
    .composer input{flex:1;min-width:0;background:#1a2030;border:1px solid #343b4c;color:#fff;border-radius:9px;padding:9px 10px;font:13px system-ui;outline:none}
    .composer input:focus{border-color:#6d5dfc}
    .composer button{padding:0 14px;border-radius:9px;background:#6d5dfc;color:#fff;font-weight:600}
    .primary{display:block;width:100%;margin-top:10px;padding:8px 10px;border-radius:9px;background:#6d5dfc;color:#fff;font-weight:600}
    .primary:hover{background:#5b4be8}
    .invite{padding:18px 14px;display:flex;flex-direction:column;gap:10px;line-height:1.5}
    .invite p{margin:0}.invite strong{letter-spacing:2px}
    .invite label{display:flex;flex-direction:column;gap:6px;color:#c8ced9;font-size:12px}.invite label span{color:#778195}
    .invite input{background:#1a2030;border:1px solid #343b4c;color:#fff;border-radius:9px;padding:9px 10px;font:13px system-ui;outline:none}
    .invite input:focus{border-color:#6d5dfc}.invite .link{align-self:center;color:#9ba4b5}
    .inviting .room,.inviting .chat,.inviting .composer,.inviting footer,.inviting .blocked{display:none!important}
    footer{display:flex;align-items:center;justify-content:space-between;padding:8px 14px 12px;color:#778195;font-size:11px}
    .link{color:#ffb5c2;font-size:11px;padding:4px 0}.link:hover{text-decoration:underline}
  `;

  function ensureUI() {
    if (ui) return;
    const host = document.createElement("div");
    host.id = "ary-party-root";
    host.style.cssText = "all:initial;position:fixed;top:0;right:0;width:0;height:0;z-index:2147483647";
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>${CSS}</style>
      <div class="wrap">
        <button class="tab" title="Open ARY Party chat">▶<span class="badge" hidden></span></button>
        <aside class="side">
          <header>
            <div class="logo">▶</div>
            <div class="title"><b>ARY Party</b><div class="status"><i class="dot"></i><span class="status-text">Not connected</span></div></div>
            <button class="icon collapse" title="Hide sidebar">»</button>
          </header>
          <section class="room">
            <div class="code-row"><span class="label">ROOM</span><strong class="code">—</strong><button class="small copy-code">Copy code</button></div>
            <button class="primary copy">Copy invite link</button>
            <div class="members"></div>
            <p class="hint">Anyone in the room can play, pause, seek or change speed.</p>
          </section>
          <form class="invite" hidden>
            <p>You've been invited to watch together in room <strong class="invite-code"></strong>.</p>
            <label><div>Your name <span>(optional)</span></div><input class="invite-name" maxlength="24" placeholder="Shown as Guest-XXXX if blank" autocomplete="nickname"></label>
            <button class="primary">Join room</button>
            <button type="button" class="link dismiss">Not now</button>
          </form>
          <div class="blocked" hidden><span>Your browser blocked playback.</span><button class="small resume">Click to sync</button></div>
          <div class="chat" role="log" aria-live="polite"></div>
          <form class="composer"><input maxlength="500" placeholder="Say something…" autocomplete="off"><button>Send</button></form>
          <footer><span class="you"></span><button class="link leave">Leave room</button></footer>
        </aside>
      </div>`;
    const $ = s => root.querySelector(s);
    ui = { host, root, wrap: $(".wrap"), chat: $(".chat"), input: $(".composer input"), code: $(".code"), members: $(".members"),
      statusText: $(".status-text"), dot: $(".dot"), badge: $(".badge"), blocked: $(".blocked"), you: $(".you"), copy: $(".copy"), copyCode: $(".copy-code"),
      invite: $(".invite"), inviteCode: $(".invite-code"), inviteName: $(".invite-name") };

    $(".collapse").onclick = () => setCollapsed(true);
    $(".tab").onclick = () => setCollapsed(false);
    $(".leave").onclick = leave;
    $(".resume").onclick = () => applyRoomState(roomState, COMMAND_TOLERANCE);
    const copier = (btn, text, getValue) => async () => {
      const value = getValue();
      if (!value) return;
      try { await navigator.clipboard.writeText(value); btn.textContent = "Copied!"; }
      catch { btn.textContent = "Copy failed"; }
      setTimeout(() => { btn.textContent = text; }, 1500);
    };
    ui.copy.onclick = copier(ui.copy, "Copy invite link", () => inviteLink());
    ui.copyCode.onclick = copier(ui.copyCode, "Copy code", () => session?.room);
    ui.invite.onsubmit = e => {
      e.preventDefault();
      const code = ui.inviteCode.textContent, name = ui.inviteName.value.trim();
      try { chrome.storage.local.set({ [NAME_KEY]: name }); } catch {}
      hideInvite();
      try { start({ type: "join", room: code }, name).catch(() => {}); }
      catch (err) { addSystem(err.message); }
    };
    $(".dismiss").onclick = removeUI;
    $(".composer").onsubmit = e => {
      e.preventDefault();
      const message = ui.input.value.trim();
      if (!message || !connected) return;
      send({ type: "chat", message });
      ui.input.value = "";
    };
    // Keep the site's keyboard shortcuts (space = pause, f = fullscreen…) from firing while typing.
    for (const ev of ["keydown", "keyup", "keypress"]) [ui.input, ui.inviteName].forEach(el => el.addEventListener(ev, e => e.stopPropagation()));

    const style = document.createElement("style");
    style.id = "ary-party-page-style";
    // In fullscreen the browser forces width:100%, so margins and widths are ignored. A border still
    // takes space away from everything inside, including absolutely positioned video and controls.
    style.textContent = `html.ary-party-open{margin-right:${SIDEBAR_WIDTH}px!important}
      [data-ary-party-fs]{box-sizing:border-box!important;border-right:${SIDEBAR_WIDTH}px solid #000!important}
      [data-ary-party-fit]{min-width:0!important;max-width:calc(100vw - ${SIDEBAR_WIDTH}px)!important}`;
    ui.pageStyle = style;
    document.documentElement.append(style, host);
    document.addEventListener("fullscreenchange", placeUI);

    try {
      chrome.storage.local.get(COLLAPSED_KEY).then(v => { if (ui) setCollapsed(!!v[COLLAPSED_KEY], false); }, () => setCollapsed(false, false));
    } catch { setCollapsed(false, false); }
  }

  function removeUI() {
    if (!ui) return;
    document.removeEventListener("fullscreenchange", placeUI);
    clearFullscreenFit();
    ui.host.remove(); ui.pageStyle.remove();
    document.documentElement.classList.remove("ary-party-open");
    ui = null;
    window.dispatchEvent(new Event("resize"));
  }

  const FS_ATTR = "data-ary-party-fs", FIT_ATTR = "data-ary-party-fit";

  function clearFullscreenFit() {
    for (const attr of [FS_ATTR, FIT_ATTR]) document.querySelectorAll(`[${attr}]`).forEach(el => el.removeAttribute(attr));
  }

  // Some players size the video from the whole screen (100vw or fixed pixels) instead of from their
  // container. Cap whatever still reaches under the sidebar.
  function fitFullscreenVideo() {
    const fs = document.fullscreenElement;
    if (!ui || collapsed || !fs || !video || !fs.contains(video)) return;
    const limit = window.innerWidth - SIDEBAR_WIDTH + 1;
    const chain = [];
    for (let el = video; el && el !== fs; el = el.parentElement) chain.unshift(el);
    for (const el of chain) if (el.getBoundingClientRect().right > limit) el.setAttribute(FIT_ATTR, "");
  }

  // The sidebar always sits beside the player: it pushes the page aside normally, and in fullscreen it
  // moves into the fullscreen element and takes space from it. Only when the site makes the bare
  // <video> fullscreen can nothing be shown next to it.
  function placeUI() {
    if (!ui) return;
    const root = document.documentElement, fs = document.fullscreenElement;
    const parent = fs && fs.tagName !== "VIDEO" ? fs : root;
    if (ui.host.parentNode !== parent) parent.append(ui.host);
    const pushPage = !collapsed && (!fs || fs === root);
    const pushFullscreen = !collapsed && fs && parent === fs && fs !== root;
    clearFullscreenFit();
    root.classList.toggle("ary-party-open", pushPage);
    if (pushFullscreen) fs.setAttribute(FS_ATTR, "");
    window.dispatchEvent(new Event("resize")); // let the player re-measure itself
    if (!collapsed && fs) { requestAnimationFrame(fitFullscreenVideo); setTimeout(fitFullscreenVideo, 400); }
  }

  function setCollapsed(value, persist = true) {
    collapsed = value;
    if (!ui) return;
    ui.wrap.classList.toggle("collapsed", collapsed);
    if (!collapsed) { unread = 0; ui.badge.hidden = true; }
    placeUI();
    if (persist) try { chrome.storage.local.set({ [COLLAPSED_KEY]: collapsed }); } catch {}
  }

  function setStatus(text, kind) {
    if (!ui) return;
    ui.statusText.textContent = text;
    ui.dot.className = `dot ${kind || ""}`;
  }

  function showBlocked(show) { if (ui) ui.blocked.hidden = !show; }

  function renderRoom() {
    if (!ui) return;
    ui.code.textContent = session?.room || "—";
    ui.you.textContent = me ? `You are ${me.name}` : "";
    renderMembers();
  }

  function renderMembers() {
    if (!ui) return;
    ui.members.textContent = "";
    for (const m of members) {
      const chip = document.createElement("span");
      chip.className = "chip" + (me && m.id === me.id ? " me" : "");
      chip.textContent = m.name + (me && m.id === me.id ? " (you)" : "");
      if (m.id === leaderId) { const tag = document.createElement("em"); tag.textContent = "host"; chip.append(tag); }
      ui.members.append(chip);
    }
  }

  function appendToChat(el) {
    if (!ui) return;
    const atBottom = ui.chat.scrollHeight - ui.chat.scrollTop - ui.chat.clientHeight < 40;
    ui.chat.append(el);
    while (ui.chat.childElementCount > 300) ui.chat.firstElementChild.remove();
    if (atBottom) ui.chat.scrollTop = ui.chat.scrollHeight;
  }

  function addSystem(text) {
    const el = document.createElement("div");
    el.className = "sys";
    el.textContent = text;
    appendToChat(el);
  }

  function addChat(msg) {
    const mine = !!me && msg.from === me.id;
    const el = document.createElement("div");
    el.className = "msg" + (mine ? " mine" : "");
    const who = document.createElement("small");
    const at = new Date(msg.at || Date.now());
    who.textContent = `${mine ? "You" : msg.name || "Guest"} · ${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`;
    const body = document.createElement("div");
    body.textContent = msg.message;
    el.append(who, body);
    appendToChat(el);
    if (collapsed && !mine && ui) { unread += 1; ui.badge.textContent = unread > 99 ? "99+" : String(unread); ui.badge.hidden = false; }
  }

  /* ---------------- popup bridge & lifecycle ---------------- */

  function status() {
    return { ok: true, inRoom: !!session, connected, room: session?.room || null, link: inviteLink(), name: me?.name || session?.name || null,
      members: members.length };
  }

  function onRuntimeMessage(msg, sender, sendResponse) {
    if (msg?.kind !== "ARY_PARTY_COMMAND") return;
    if (msg.action === "status") { sendResponse(status()); return; }
    if (msg.action === "leave") { leave(); sendResponse({ ok: true }); return; }
    if (msg.action === "create" || msg.action === "join") {
      let joining;
      try { joining = start(msg.action === "create" ? { type: "create" } : { type: "join", room: msg.room }, msg.name); }
      catch (e) { sendResponse({ ok: false, error: e.message }); return; }
      if (collapsed) setCollapsed(false);
      joining.then(sendResponse, e => sendResponse({ ok: false, error: e.message }));
      return true; // respond asynchronously
    }
  }
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  // Replaced by a newer copy: close quietly but keep the session so the new copy can rejoin.
  document.addEventListener(TEARDOWN_EVENT, () => {
    stopConnection(false); removeUI();
    window.removeEventListener("visibilitychange", beforeVisibilityChange, true);
    window.removeEventListener("visibilitychange", afterVisibilityChange);
    window.removeEventListener("hashchange", joinFromLink);
    try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch {}
  }, { once: true });

  // Rejoin automatically after a page reload or in-tab navigation.
  function showInvite(code) {
    ensureUI();
    ui.wrap.classList.add("inviting");
    ui.invite.hidden = false;
    ui.inviteCode.textContent = code;
    setStatus("Not joined yet", "pending");
    setCollapsed(false, false);
    try { chrome.storage.local.get(NAME_KEY).then(v => { if (ui && !ui.inviteName.value) ui.inviteName.value = v[NAME_KEY] || ""; }, () => {}); } catch {}
    ui.inviteName.focus();
  }
  function hideInvite() { if (!ui) return; ui.wrap.classList.remove("inviting"); ui.invite.hidden = true; }

  // Opened from an invite link (…#aryparty=CODE): join straight away with the saved name, or as a
  // guest. If joining fails, the invite form offers another try. Returns false if there is no invite.
  function joinFromLink() {
    const invited = INVITE_RE.exec(location.hash);
    if (!invited) return false;
    const code = invited[1].toUpperCase();
    history.replaceState(history.state, "", location.href.replace(INVITE_RE, "").replace(/#$/, ""));
    if (session?.room === code) return true; // already in (or joining) this room
    const saved = loadSession();
    if (!session && saved?.room === code && saved.joinedOnce && SERVER) { resume(saved); return true; }
    (async () => {
      let name = "";
      try { name = (await chrome.storage.local.get(NAME_KEY))[NAME_KEY] || ""; } catch {}
      try { await start({ type: "join", room: code }, name); }
      catch (e) {
        if (session) return; // the person has started or joined another room meanwhile
        showInvite(code);
        setStatus(e.message, "bad");
      }
    })();
    return true;
  }
  // Also handles a link pasted into a tab that already has the episode open (no page load happens).
  window.addEventListener("hashchange", joinFromLink);

  if (!joinFromLink()) {
    const saved = loadSession();
    if (saved?.room && saved.joinedOnce && SERVER) resume(saved);
  }
})();
