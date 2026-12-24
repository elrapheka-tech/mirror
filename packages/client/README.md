# @elesh/mirror-client

Browser client SDK for [Mirror](https://github.com/elrapheka-tech/mirror): join rooms, publish local media, receive server-assigned tracks, screen share, chat, reactions and recording controls.

Mirror is a self-hosted SFU. This package speaks its signaling protocol directly and has no runtime dependencies.

## Install

```sh
npm install @elesh/mirror-client
```

## Browser client

```ts
import { MirrorClient, REACTIONS, VIDEO_SLOTS, AUDIO_SLOTS } from '@elesh/mirror-client';

const client = new MirrorClient({ url: 'https://meet.example.com' });

client.on('participants', (participants) => {
  console.log('participants', participants);
});
client.on('chat', (message) => {
  console.log(`${message.name}: ${message.text}`);
});
client.on('error', ({ code, message }) => {
  console.error(code, message);
});

// `token` should be minted by your backend (see below).
const info = await client.join({
  room: 'daily-standup',
  name: 'Ada',
  token,
});

client.setMicEnabled(false);
client.setCameraEnabled(true);
client.toggleHand();
client.sendReaction(REACTIONS[0]);
client.sendChat('Hello!');
await client.startScreenShare();

// Remote tracks are exposed by slot, so you can bind them to <video> elements.
for (const track of client.remoteVideoTracks) {
  if (track) {
    const stream = new MediaStream([track]);
    // videoEl.srcObject = stream;
  }
}

client.leave();
```

### Options

`new MirrorClient(options)` accepts:

- `url` — origin of the Mirror server. Defaults to `location.origin` in a browser.
- `iceServers` — custom ICE servers. When omitted, `join()` fetches `GET /config`.
- `credentials` — credentials mode for `POST /tokens` (default `'include'`).
- `autoVideoQuality` — adjust outgoing camera resolution and bitrate to room size (default `true`).
- `fetch`, `WebSocket`, `RTCPeerConnection` — inject platform constructors (tests, polyfills).

### Key methods and events

- **Join/leave:** `join()`, `leave()`, `getRoom()`, `getConfig()`, `getToken()`
- **Controls:** `setMicEnabled()`, `setCameraEnabled()`, `toggleMic()`, `toggleCamera()`, `setHandRaised()`, `toggleHand()`, `sendReaction()`, `sendChat()`
- **Devices/screen:** `listDevices()`, `switchDevice()`, `startScreenShare()`, `stopScreenShare()`, `toggleScreenShare()`
- **Recording:** `setRecording()`, `startRecording()`, `stopRecording()`
- **Quality:** `sampleQuality()`, `connectionQuality`, `snapshot`
- **Events:** `joined`, `participants`, `participantJoined`, `participantLeft`, `slots`, `speakers`, `camera`, `mic`, `hand`, `react`, `chat`, `recording`, `screen`, `localScreenShare`, `localMedia`, `connectionState`, `quality`, `error`, `left`

## Server helper

Mint room tokens on your backend. Never expose `apiKey` to the browser.

```ts
import { mintToken } from '@elesh/mirror-client/server';

const token = await mintToken({
  url: 'https://meet.example.com',
  apiKey: process.env.MIRROR_API_KEY!,
  room: 'daily-standup',
  identity: 'user_123',
  name: 'Ada',
});
```

Returns a room token string; throws `MirrorServerError` (with `status` and `code`) on failure.

## Protocol

See [docs/PROTOCOL.md](https://github.com/elrapheka-tech/mirror/blob/main/docs/PROTOCOL.md) for the wire protocol.

## License

Apache-2.0
