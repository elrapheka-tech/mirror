# Mirror client protocol

What a client (the web app, or an SDK) needs to join a Mirror meeting: how to get a token, the
WebRTC offer the server expects, and the WebSocket messages. Types live in
`packages/protocol/src/signal.ts`; the HTTP API is listed in [SETUP.md](../SETUP.md#http-api).

Changes are additive. A client written against an older version of this document keeps
working; the [changelog](#changelog) says what each addition enables.

## Joining

1. Get a meeting token: `POST /tokens` with `{ room, name }`. A signed-in member's session
   cookie, or `Authorization: Bearer <API_KEY>`, makes the token a member's. Without either the
   token is a guest's, and the server refuses it (`403`, `code: "not_started"`) until a member
   has opened the meeting.
2. Get `GET /config` and create one `RTCPeerConnection` with its `iceServers` (they include
   short-lived TURN credentials when the server runs a relay; fetch it again for each join) and
   `bundlePolicy: "max-bundle"`. Add the transceivers below in this order, and create an offer.
3. Open a WebSocket to `/ws` and send `{ "type": "join", "token": "...", "sdp": "<offer>" }`.
4. The server answers `joined` with its SDP answer and which offer `mid` carries which slot.

The server is ICE-lite and DTLS passive, bundles everything on one UDP port, and accepts one
codec per kind: Opus, and VP9 (profile 0) or VP8, whichever the room's first participant could
send.

## The offer

Transceivers, in this order. The server finds sections by kind and direction, so the order
within each group matters, and the groups must not interleave.

| # | Kind | Direction | Count | Required | Carries |
| --- | --- | --- | --- | --- | --- |
| 1 | audio | sendonly | 1 | yes | your microphone |
| 2 | video | sendonly | 1 | yes | your camera |
| 3 | video | sendonly | 1 | optional | your screen share; empty until you present |
| 4 | audio | recvonly | 5 (`AUDIO_SLOTS`) | yes | speakers who have no tile (see below) |
| 5 | video | recvonly | 10 (`VIDEO_SLOTS`) | yes | the video tiles |
| 6 | video | recvonly | 1 | optional | the presenter's screen |
| 7 | audio | recvonly | 10 (`VIDEO_SLOTS`) | optional | paired audio: the voice of whoever is in tile k |

Notes on the optional sections:

- **Screen share (3, 6).** Leave the send section without a track and attach the capture with
  `replaceTrack` when presenting; no renegotiation. The server tells camera from screen by the
  SSRC you announce in the offer (`a=ssrc` / `a=ssrc-group:FID`), so a screen section without
  one is refused (port 0) and `canShareScreen` is `false`.
- **Paired audio (7).** Offer all ten or none. With them, the server sends a speaker's voice on
  the audio section paired with their tile, and the answer puts that audio and the tile's video
  in the same media stream (`a=msid`), which is what makes the browser sync lips to voice.
  Section 4 then carries only speakers without a tile. Without them, every voice arrives on
  section 4, unsynced.

Recommended sender settings, which the web app uses:

- Camera: 24 fps. In a VP9 room (the answer's video codec), `scalabilityMode: "L3T2_KEY"`:
  full, half, and quarter size in one stream, each in two temporal layers. The server sends
  each viewer the largest size their connection carries, stepping down one level per second
  under congestion: half size, quarter size, quarter size at 12 fps, then pausing tiles beyond
  the four most active. In a VP8 room, `"L1T2"` (12 + 12 fps); congestion then drops to 12 fps.
  Start with L1T2 and switch with `setParameters` after the answer. Do not set
  `contentHint = "detail"` on a camera: VP9 then encodes it as screen content, which has no
  spatial layers, and the encoder stops. Clients that send 30 fps L1T3 still work; their grid
  tiles get 15 fps.
- Screen: `maxFramerate: 15`, `maxBitrate: 1500000`, `contentHint = "detail"`.
- Microphone: include `urn:ietf:params:rtp-hdrext:ssrc-audio-level`; speaker detection needs it.

### What the server negotiates

- **Transport-cc** (`http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01`
  plus `a=rtcp-fb:<pt> transport-cc`) on every section where the offer has it. The server sends
  transport-cc feedback for your media, so your browser's own congestion control sizes your
  upload; and it numbers what it sends you and reads your feedback to pace your download.
  Browsers offer this by default.
- **REMB** (`goog-remb`) towards publishers, as an upper bound on the upload (2 Mbps, plus
  1.5 Mbps while presenting).
- **RTCP sender reports** on every stream it sends you, translated from the publishers' own,
  so receivers can align audio and video.
- NACK, PLI, and FIR on video.
- **NACK on audio** (`a=rtcp-fb:<pt> nack` on Opus). The server asks for voice packets lost on
  the way in and resends voice it forwarded when you NACK it. It is optional: a client that
  ignores it just loses those packets, as before. libwebrtc-based clients honour it as is.
- Voice is never dropped or delayed by the server's pacing, even when your download is too slow
  for everything: video steps down or pauses instead.

## Slots

Tiles are slots, not people. The server decides who is in each video slot (speakers first,
then pins, then join order, with paging) and tells you with `slots`:

```json
{ "type": "slots", "video": ["P_ab", null, ...10], "paused": [false, ...10], "audio": ["P_cd", null, ...5] }
```

`paused[k]` is true while video slot k sends nothing because this connection cannot fit even its
smallest layer: show the person (avatar, name) rather than the last frame. `video[k]` is who is on
the video section `slotMids.video[k]`; paired audio section
`slotMids.pairedAudio[k]` carries the same person's voice while they speak. `audio` lists who is
on each shared audio section. Ask for different tiles with `prefs`.

## Messages

Client to server:

| Message | Meaning |
| --- | --- |
| `{ type: "join", token, sdp }` | first message |
| `{ type: "prefs", pins, page, hidden }` | participant ids to keep in tiles, which page of tiles, and whether the tab is hidden (hidden pauses video) |
| `{ type: "camera", on }`, `{ type: "mic", on }` | presence, shown to others |
| `{ type: "hand", raised }` | raise or lower your hand |
| `{ type: "react", emoji }` | one of `REACTIONS` |
| `{ type: "chat", text }` | up to `CHAT_MAX_CHARS`; about one per second |
| `{ type: "record", on }` | start or stop recording; members only |
| `{ type: "screen", on }` | start or stop presenting; starting takes over from anyone presenting |
| `{ type: "leave" }` | leave |

Server to client: `joined`, `participantJoined`, `participantLeft`, `slots`, `speakers`,
`camera`, `mic`, `hand`, `react`, `chat`, `recording`, `screen`, `error`. Shapes are in
`signal.ts`. Notable fields:

- `joined.slotMids`: `{ video[10], audio[5], screen | null, pairedAudio[10] | [] }`.
- `joined.canShareScreen`: whether this connection can present.
- `joined.presenter`: who is presenting when you join, or `null`.
- `joined.recordingAllowed`: whether you may start recording (members only, and only if the
  server allows recording).
- `screen`: `{ id }` when someone starts presenting, `{ id: null }` when presenting stops. If
  you were presenting and `id` is someone else, stop your capture.

## Changelog

**2026-12-17**

- Paired audio: optional offer section 7 and `joined.slotMids.pairedAudio`. Gives lip sync.
- RTCP sender reports on every forwarded stream (no client change needed).
- Transport-cc in both directions where offered (no client change needed). REMB stays.
- Cameras: the web app now sends 24 fps L1T2, and the server forwards full frame rate to grids.
- `POST /api/recordings/:id/transcribe` queues a transcript for an existing recording.
- Worker stats gain optional `delayLimited` and `twccFeedback`.

**2026-12-19 (later)**

- Repeating meetings. `GET /api/meetings` now lists one entry per occurrence in the range:
  `startsAt` is that occurrence's start, with new `seriesStartsAt` and `repeats` (a description,
  `""` for a one-off). One-off meetings are listed as before. Meeting details gain `recurrence`,
  `skipped` (start times), and `nextStart`. New `POST /api/meetings/:id/skip`.
- Guests may join from 15 minutes before any occurrence of a repeating meeting.

**2026-12-19**

- Scheduling over HTTP: `/api/meetings`, `/api/calendar`, the private feed `/calendar/:token.ics`
  (see [SETUP.md](../SETUP.md#http-api)). A guest token (`POST /tokens` without a session) is now
  also granted for a meeting scheduled to start within 15 minutes, until 30 minutes after it
  ends; `GET /rooms/:room` reports `open: true` then.

**2026-12-18**

- `slots` gains `paused` (one boolean per video slot). Absent from older servers: treat as all
  false. The server now chooses layers per viewer from a bandwidth budget rather than after
  packet loss.
- Receivers may set `RTCRtpReceiver.jitterBufferTarget` (the web app uses 250 ms on poor
  connections) to ride out jitter; set it on audio and video alike to keep them in sync.

- `GET /config` `iceServers` includes a TURN relay with credentials that expire (default 12 h)
  when the server sets `TURN_SECRET`. Fetch it per join rather than caching it.

**2026-12-17 (later)**

- VP9 spatial layers (L3T2_KEY): the server picks a size per viewer. No protocol change;
  clients that keep sending one layer still work.
- The publisher upload cap (REMB) is 2 Mbps, up from 1.
- Worker stats gain optional `slDrops` and `maxCongestion`.

**2026-12-17 (earlier)**

- Screen sharing: optional offer sections 3 and 6, `screen` messages, `joined.slotMids.screen`,
  `joined.canShareScreen`, `joined.presenter`.
- Accounts: tokens are minted from the session cookie; guests join open meetings only and
  cannot record.
