const $ = (id) => document.getElementById(id);
const connect = $("connect"), active = $("active");
async function activeTab() {
  const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
  if (!tab || !tab.id || !tab.url || !tab.url.includes("aryplus.tv")) throw new Error("Open an ARY Plus episode tab first.");
  return tab;
}
async function command(action, room) {
  const tab = await activeTab();
  return chrome.tabs.sendMessage(tab.id, {kind:"ARY_PARTY_COMMAND", action, room});
}
function showRoom(code) {
  connect.hidden = true; active.hidden = false; $("roomcode").textContent = code;
  $("status").textContent = "Room connection requested";
}
$("create").addEventListener("click", async () => {
  $("error").textContent = "";
  try {
    const code = Math.random().toString(36).slice(2,8).toUpperCase();
    const result = await command("create", code);
    if (!result?.ok) throw new Error(result?.error || "Could not start the room.");
    await chrome.storage.local.set({aryPartyRoom:code});
    showRoom(code);
  } catch(e) {$("error").textContent=e.message;}
});
$("join").addEventListener("click", async () => {
  $("error").textContent = "";
  const code = $("room").value.trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) {$("error").textContent="Enter a 6-character room code.";return;}
  try {
    const result = await command("join", code);
    if (!result?.ok) throw new Error(result?.error || "Could not join the room.");
    await chrome.storage.local.set({aryPartyRoom:code});
    showRoom(code);
  } catch(e) {$("error").textContent=e.message;}
});
$("copy").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("roomcode").textContent);
  $("copy").textContent="Copied";
});
$("leave").addEventListener("click", async () => {
  try { await command("leave"); } catch {}
  await chrome.storage.local.remove("aryPartyRoom");
  active.hidden=true; connect.hidden=false; $("copy").textContent="Copy";
});
(async()=>{
  const saved = await chrome.storage.local.get("aryPartyRoom");
  if(saved.aryPartyRoom){$("room").value=saved.aryPartyRoom;}
})();