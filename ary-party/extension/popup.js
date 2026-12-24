const $ = (id) => document.getElementById(id);
const connect = $("connect"), active = $("active");
const NAME_KEY = "aryPartyName", ROOM_KEY = "aryPartyRoom";

function isAryPlus(url) {
  try { const h = new URL(url).hostname; return h === "aryplus.tv" || h.endsWith(".aryplus.tv"); } catch { return false; }
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id || !isAryPlus(tab.url)) throw new Error("Open an ARY Plus episode tab first.");
  return tab;
}

// Sends a command to the tab's content script, injecting it first if the tab was opened before the
// extension was installed or reloaded (so there's no need to refresh the page).
async function command(action, extra = {}) {
  const tab = await activeTab();
  const msg = { kind: "ARY_PARTY_COMMAND", action, ...extra };
  try {
    return await chrome.tabs.sendMessage(tab.id, msg);
  } catch (e) {
    if (!/Receiving end does not exist|Could not establish connection/i.test(e.message || "")) throw e;
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["config.js", "content.js"] });
    return await chrome.tabs.sendMessage(tab.id, msg);
  }
}

let inviteLink = null;
function showRoom(code, statusText, link) {
  connect.hidden = true; active.hidden = false;
  $("roomcode").textContent = code || "…";
  inviteLink = link || null;
  $("link").textContent = inviteLink || "";
  $("status").textContent = statusText;
}
function showConnect() { active.hidden = true; connect.hidden = false; $("copylink").textContent = "Copy invite link"; }
async function copyLink() {
  if (!inviteLink) return false;
  try { await navigator.clipboard.writeText(inviteLink); $("copylink").textContent = "Invite link copied!"; return true; }
  catch { $("copylink").textContent = "Copy failed - select the link below"; return false; }
}

function setBusy(busy, label) {
  for (const id of ["create", "join"]) $(id).disabled = busy;
  if (label) $("error").textContent = label;
}

async function startRoom(action, extra) {
  $("error").textContent = "";
  const name = $("name").value.trim();
  await chrome.storage.local.set({ [NAME_KEY]: name });
  setBusy(true, "Connecting… (the server may take up to a minute to wake up)");
  $("error").classList.add("pending");
  try {
    const result = await command(action, { ...extra, name });
    if (!result?.ok) throw new Error(result?.error || "Could not connect to the room.");
    await chrome.storage.local.set({ [ROOM_KEY]: result.room });
    $("error").textContent = "";
    const status = await command("status").catch(() => null);
    showRoom(result.room, `Connected as ${result.name}`, status?.link);
    if (action === "create") await copyLink();
  } catch (e) {
    $("error").textContent = e.message;
  } finally {
    setBusy(false);
    $("error").classList.remove("pending");
  }
}

// Saved as it is typed, so invite links opened later join with this name.
$("name").addEventListener("input", () => chrome.storage.local.set({ [NAME_KEY]: $("name").value.trim() }));
$("create").addEventListener("click", () => startRoom("create"));
$("join").addEventListener("click", () => {
  const code = $("room").value.trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) { $("error").textContent = "Enter a 6-character room code."; return; }
  startRoom("join", { room: code });
});
$("room").addEventListener("keydown", e => { if (e.key === "Enter") $("join").click(); });
$("copylink").addEventListener("click", copyLink);
$("leave").addEventListener("click", async () => {
  try { await command("leave"); } catch {}
  showConnect();
});

(async () => {
  const saved = await chrome.storage.local.get([NAME_KEY, ROOM_KEY]);
  if (saved[NAME_KEY]) $("name").value = saved[NAME_KEY];
  if (saved[ROOM_KEY]) $("room").value = saved[ROOM_KEY];
  // Reflect the tab's current room, if it's already in one.
  try {
    const s = await command("status");
    if (s?.inRoom) {
      const who = s.name ? ` as ${s.name}` : "";
      showRoom(s.room, s.connected ? `Connected${who} · ${s.members} in room` : `Reconnecting${who}…`, s.link);
    }
  } catch {}
})();
