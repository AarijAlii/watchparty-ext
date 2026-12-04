(() => {
  if (window.__ARY_PARTY_INSTALLED__) return;
  window.__ARY_PARTY_INSTALLED__ = true;

  let socket = null, roomCode = null, isHost = false, applyingRemote = false;
  let syncTimer = null, lastSyncAt = 0;
  let panel = null, chatLog = null, chatInput = null, statusEl = null;
  const server = globalThis.ARY_PARTY_SERVER;

  function video() { return document.querySelector("video"); }
  function setStatus(s) { if (statusEl) statusEl.textContent = s; }

  function ensurePanel() {
    if (panel) return;
    panel = document.createElement("div");
    panel.id = "ary-party-panel";
    panel.innerHTML = `
      <div class="ap-head"><b>▶ ARY Party</b><span id="ap-status">Not connected</span><button id="ap-min">−</button></div>
      <div class="ap-room">Room <strong id="ap-code">—</strong><button id="ap-copy">Copy</button></div>
      <div class="ap-chat" id="ap-chat"><div class="ap-system">Your watch-party chat appears here.</div></div>
      <form id="ap-form"><input id="ap-input" maxlength="500" placeholder="Message your friend…" autocomplete="off"><button>Send</button></form>
    `;
    const style = document.createElement("style");
    style.textContent = `
      #ary-party-panel{position:fixed;z-index:2147483647;right:18px;bottom:18px;width:310px;height:390px;background:#111827;color:#f8fafc;border:1px solid #475569;border-radius:14px;box-shadow:0 12px 40px #0008;font:13px system-ui;display:flex;flex-direction:column;overflow:hidden}
      #ary-party-panel *{box-sizing:border-box}#ary-party-panel .ap-head{display:flex;align-items:center;gap:8px;padding:11px;background:#1f2937}
      #ary-party-panel .ap-head b{font-size:14px}#ary-party-panel #ap-status{font-size:10px;color:#86efac;flex:1}
      #ary-party-panel button{border:0;border-radius:7px;padding:6px 9px;background:#4f46e5;color:white;cursor:pointer}
      #ary-party-panel #ap-min{background:#374151;font-size:17px;padding:2px 9px}
      #ary-party-panel .ap-room{padding:8px 11px;background:#172033;display:flex;align-items:center;gap:8px;color:#cbd5e1}
      #ary-party-panel .ap-room strong{letter-spacing:2px;flex:1;color:white}
      #ary-party-panel .ap-room button{font-size:10px}
      #ary-party-panel .ap-chat{padding:10px;flex:1;overflow:auto;display:flex;flex-direction:column;gap:7px}
      #ary-party-panel .ap-system{text-align:center;color:#94a3b8;font-size:11px;padding:8px}
      #ary-party-panel .ap-msg{max-width:90%;background:#263449;padding:7px 9px;border-radius:9px;overflow-wrap:anywhere}
      #ary-party-panel .ap-msg small{display:block;color:#a5b4fc;font-size:10px;margin-bottom:3px}
      #ary-party-panel #ap-form{display:flex;gap:6px;padding:9px;border-top:1px solid #334155}
      #ary-party-panel #ap-input{min-width:0;flex:1;background:#1f2937;border:1px solid #475569;color:white;border-radius:8px;padding:9px;font:12px system-ui}
      #ary-party-panel.ap-collapsed{height:auto}#ary-party-panel.ap-collapsed .ap-room,#ary-party-panel.ap-collapsed .ap-chat,#ary-party-panel.ap-collapsed #ap-form{display:none}
    `;
    document.documentElement.append(style, panel);
    chatLog = panel.querySelector("#ap-chat");
    chatInput = panel.querySelector("#ap-input");
    statusEl = panel.querySelector("#ap-status");
    panel.querySelector("#ap-code").textContent = roomCode || "—";
    panel.querySelector("#ap-min").onclick = () => panel.classList.toggle("ap-collapsed");
    panel.querySelector("#ap-copy").onclick = () => navigator.clipboard.writeText(roomCode || "");
    panel.querySelector("#ap-form").onsubmit = (e) => {
      e.preventDefault();
      const message = chatInput.value.trim();
      if (!message || !socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({type:"chat", message}));
      chatInput.value = "";
    };
  }

  function addChat(name, message, system=false) {
    if (!chatLog) ensurePanel();
    const el = document.createElement("div");
    el.className = system ? "ap-system" : "ap-msg";
    if (system) el.textContent = message;
    else {
      const who = document.createElement("small"); who.textContent = name || "Friend";
      const body = document.createElement("div"); body.textContent = message;
      el.append(who, body);
    }
    chatLog.append(el); chatLog.scrollTop = chatLog.scrollHeight;
  }

  function sendState(force=false) {
    const v = video();
    if (!isHost || !v || !socket || socket.readyState !== WebSocket.OPEN || applyingRemote) return;
    const now = Date.now();
    if (!force && now-lastSyncAt < 500) return;
    lastSyncAt = now;
    socket.send(JSON.stringify({type:"sync", state:{time:v.currentTime, paused:v.paused, rate:v.playbackRate, sentAt:now}}));
  }

  async function applyState(state) {
    const v = video();
    if (!v || isHost || !state) return;
    applyingRemote = true;
    try {
      const expected = Math.max(0, state.time + (state.paused ? 0 : (Date.now()-state.sentAt)/1000 * (state.rate || 1)));
      if (Number.isFinite(expected) && Math.abs(v.currentTime-expected) > 1.1) v.currentTime = Math.min(expected, Number.isFinite(v.duration) ? v.duration : expected);
      if (state.paused && !v.paused) v.pause();
      else if (!state.paused && v.paused) { try { await v.play(); } catch {} }
    } finally { setTimeout(()=>{applyingRemote=false;},150); }
  }

  function connectRoom(code, host) {
    if (!server || server.includes("YOUR-SERVER-HOST")) throw new Error("Server not configured. Follow the README to deploy the ARY Party server and set config.js.");
    if (socket) socket.close();
    roomCode = code; isHost = host; ensurePanel();
    panel.querySelector("#ap-code").textContent = code;
    setStatus("Connecting…");
    socket = new WebSocket(server);
    socket.onopen = () => socket.send(JSON.stringify({type:"join", room:code, role:host?"host":"guest"}));
    socket.onmessage = async (event) => {
      let data; try { data=JSON.parse(event.data); } catch { return; }
      if (data.type==="joined") {
        setStatus(isHost ? "Room ready · You are host" : "Connected · Guest");
        addChat("ARY Party", isHost ? "Room created. Share the code with your friend." : "You joined the room.", true);
        if (data.state) applyState(data.state);
        if (syncTimer) clearInterval(syncTimer);
        if (isHost) { sendState(true); syncTimer=setInterval(()=>sendState(true),2500); }
      } else if (data.type==="sync") applyState(data.state);
      else if (data.type==="chat") addChat(data.name, data.message);
      else if (data.type==="peer") addChat("ARY Party", data.joined ? "Your friend joined." : "Your friend disconnected.", true);
      else if (data.type==="error") { setStatus("Error"); addChat("ARY Party", data.message, true); }
    };
    socket.onclose = () => { setStatus("Disconnected"); if(syncTimer)clearInterval(syncTimer); };
    socket.onerror = () => setStatus("Connection error");
    const attach = () => {
      const v = video(); if (!v) return false;
      ["play","pause","seeked"].forEach(ev=>v.addEventListener(ev,()=>{if(isHost&&!applyingRemote)sendState(true);}));
      v.addEventListener("ratechange",()=>{if(isHost&&!applyingRemote)sendState(true);});
      return true;
    };
    if (!attach()) {
      const obs = new MutationObserver(()=>{if(attach())obs.disconnect();});
      obs.observe(document.documentElement,{childList:true,subtree:true});
      setTimeout(()=>obs.disconnect(),30000);
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.kind !== "ARY_PARTY_COMMAND") return;
    try {
      if (msg.action==="create") connectRoom(msg.room,true);
      else if (msg.action==="join") connectRoom(msg.room,false);
      else if (msg.action==="leave") {
        if(socket)socket.close(); socket=null; roomCode=null; isHost=false;
        if(syncTimer)clearInterval(syncTimer); if(panel)panel.remove(); panel=null;
      }
      sendResponse({ok:true});
    } catch(e) { sendResponse({ok:false,error:e.message}); }
    return true;
  });
})();