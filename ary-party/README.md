# ARY Party (prototype)

A small Chrome Manifest V3 extension plus a WebSocket signaling server. Each person watches ARY Plus in their own browser/account. Anyone in the room can play, pause, seek or change speed and everyone else follows. Chat, the member list and the room code live in a collapsible sidebar on the episode page.

## How sync works

- Every play/pause/seek/speed change a person makes is sent to the server as a numbered command. The server stores it and relays it to everyone, so the last action wins.
- Only changes the person actually made (with a click or key press) are shared. Changes caused by applying someone else's action, or by the site itself, are not sent back.
- The room's **host** (the creator, or the longest-connected person after they leave) reports its position every 2 seconds. Anyone more than 1.2 s away is corrected. A report sent before the host saw someone else's newer action is ignored, so it can't undo that action.
- Positions are stamped in server time. Each client estimates its clock offset to the server, so PCs whose clocks disagree still line up.

## Important limitations

- This is an early prototype, not an officially supported ARY Plus integration.
- The test you ran confirms the HTML video element is script-controllable in your current session. ARY Plus may change its player, use a different video element on another episode, or restrict playback in some situations.
- Up to 8 people per room.
- The server keeps room state in memory. Restarting/redeploying the server ends active rooms. An empty room is kept for 2 minutes so a page reload can rejoin it.
- Room codes are unguessable enough for casual private use but are not authentication. Anyone with the code can join; do not share it publicly.
- Use only with content and accounts you are authorized to access. This extension does not bypass DRM or access controls.

## 1. Deploy the signaling server

You need a Node.js hosting service that supports persistent WebSocket connections (for example, Render, Railway, or your own VPS).

1. Create a new service from the `server` folder.
2. Build command: `npm install`
3. Start command: `npm start`
4. The host must support WebSockets and provide HTTPS/WSS.
5. Once deployed, note its HTTPS URL, e.g. `https://your-service.example.com`.

The matching WebSocket URL is the same host with `wss://`, e.g. `wss://your-service.example.com`. The health check is `/health`.

For a quick local test, run from `server`:
```bash
npm install
npm start
```
For local-only testing, change `extension/config.js` to `ws://localhost:8080`. A remote friend cannot use your localhost server.

## 2. Configure the extension

Edit `extension/config.js`:
```js
globalThis.ARY_PARTY_SERVER = "wss://YOUR-DEPLOYED-HOST";
```
Replace the placeholder with your deployed `wss://` URL (no trailing slash).

Also add your deployed host to `host_permissions` in `extension/manifest.json`, e.g.:
```json
"wss://your-service.example.com/*"
```

## 3. Install in Chrome on BOTH PCs

1. Extract this ZIP.
2. Open `chrome://extensions`.
3. Enable **Developer mode**.
4. Click **Load unpacked**.
5. Select the `extension` folder.
6. Repeat on the other PC using the same configured extension.

## 4. Start a watch party

1. The host opens the ARY Plus episode, opens the extension, optionally types a name, and clicks **Create a room**. The invite link is copied automatically. It is also in the popup and under **Copy invite link** in the sidebar.
2. They send the link privately. It looks like the episode's own address with `#aryparty=CODE` added.
3. Friends who have the extension open the link. It takes them to the same episode and joins the room automatically, using the name last typed in their popup, or `Guest-XXXX`. If joining fails, the sidebar offers another try. Joining with the code in the popup still works too.
4. Each person still needs to be signed in to ARY Plus in their own browser.
5. The ARY Party sidebar opens on the right of the episode page and pushes the page aside. Click **»** to collapse it to a small tab (with an unread-message badge) and click the tab to open it again. In fullscreen the video shrinks to make room for it, and collapsing it gives the video the full screen again.
6. Anyone presses play, pause or seeks and everyone follows. Chat is in the sidebar.
7. Reloading the page rejoins the room automatically. Brief network drops reconnect on their own.

## Troubleshooting

- **"Server not configured"**: update `extension/config.js`, then click Reload on `chrome://extensions`.
- **"Room not found"**: check the code. Rooms close 2 minutes after the last person leaves.
- **"Could not reach the server" / timeout**: confirm your server is deployed, uses `wss://`, and supports WebSockets. Free hosts sleep when idle and can take up to a minute to wake, so try again.
- **No sidebar**: the popup injects the script on demand. If it still doesn't appear, refresh the ARY Plus tab.
- **"Your browser blocked playback"**: browsers may need a click on the page before a script can start playback. Click **Click to sync** in the sidebar.
- **Sync drifts**: the host reports its position every 2 seconds. Network latency and buffering can still cause small differences, up to about 1.2 s.
- **Changed ARY Plus page/player**: reload the page. The prototype currently targets an HTML `<video>` element on `aryplus.tv`.

## Security notes

This prototype does not provide user accounts, encryption beyond WSS transport, moderation, or persistent chat history. Treat room codes as private. For a public production service, add authentication, rate limits, abuse controls, and room expiry.
