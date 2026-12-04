# ARY Party (prototype)

A small Chrome Manifest V3 extension plus a WebSocket signaling server. Each person watches ARY Plus in their own browser/account. The host's play/pause/seek state is sent to the guest, and the page overlay includes room chat.

## Important limitations

- This is an early prototype, not an officially supported ARY Plus integration.
- The test you ran confirms the HTML video element is script-controllable in your current session. ARY Plus may change its player, use a different video element on another episode, or restrict playback in some situations.
- The host controls playback. The guest's local controls are not authoritative.
- The server keeps room state in memory. Restarting/redeploying the server ends active rooms.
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

If Chrome blocks the connection due to host permissions, add your deployed host to `host_permissions` in `extension/manifest.json`, e.g.:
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

1. Both people open the same ARY Plus episode in Chrome and sign in separately.
2. Host opens the extension and clicks **Create a room**.
3. Host shares the six-character code privately.
4. Friend opens the extension, enters the code, and clicks **Join room**.
5. The ARY Party overlay appears at the bottom-right of the episode page.
6. Host presses play. Guest playback follows. Host can pause or seek; chat is available in the overlay.

## Troubleshooting

- **"Server not configured"**: update `extension/config.js`, then click Reload on `chrome://extensions`.
- **"Room not found"**: host must create the room first and keep the ARY Plus tab open.
- **"Connection error"**: confirm your server is deployed, uses `wss://`, and supports WebSockets.
- **No overlay**: refresh the ARY Plus episode tab after installing/reloading the extension.
- **Guest doesn't start playback**: click once on the guest's video page first; browsers may require a user gesture before allowing script-triggered playback.
- **Sync drifts**: host state is sent every 2.5 seconds; network latency and buffering can still cause small differences.
- **Changed ARY Plus page/player**: reload the page. The prototype currently targets an HTML `<video>` element on `aryplus.tv`.

## Security notes

This prototype does not provide user accounts, encryption beyond WSS transport, moderation, or persistent chat history. Treat room codes as private. For a public production service, add authentication, rate limits, abuse controls, and room expiry.
