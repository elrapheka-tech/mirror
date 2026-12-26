# Mirror

Self-hosted video rooms. A Node.js process handles tokens, rooms, and the browser, and a C process per CPU core forwards the media. Calls are not recorded unless a participant starts recording. Recordings are written to local disk and can be uploaded to S3-compatible storage later.

Mirror is an SFU: each person sends one audio and one video track, and the server forwards a selection of other people back. A room page shows at most 10 video tiles. Tiles follow who is talking, and audio is forwarded only for people who are speaking.

## What you get

- Browser client at `/`: a lobby with camera preview, mic level, and camera, microphone, and speaker pickers; in the call, mute, camera, raise hand, reactions, pin, paging, grid or speaker view, in-call chat, a connection quality indicator, and keyboard shortcuts (press `?` in a call).
- Screen sharing from desktop browsers, with the shared tab's or computer's sound when the browser offers it (Chrome and Edge do for tabs, and for the whole system on Windows). The sound is mixed with the presenter's mic, so muting the mic leaves it playing. One person presents at a time; presenting takes over from whoever was sharing. Viewers, phones included, see the screen large with cameras in a strip, and can open it full screen. Phone and tablet browsers cannot capture their own screen, so the Present button there explains that instead. A recording keeps each share as its own file, and the room video switches to a screen-and-cameras layout while someone presents.
- Noise cancellation, on each person's device before their voice is sent: Off, Standard (the browser's own), or Strong (the default), where an AI model (GTCRN, with RNNoise as fallback) removes keyboard clicks, fans, traffic and other background noise while keeping the voice. Noise alone no longer makes someone count as speaking. Where the browser supports it, voice isolation also quiets other voices nearby. Switchable mid-call.
- Video enhancement, on each person's device before their camera is sent: grain and colour noise removed (more strongly in still areas, without trails behind movement), dim rooms brightened without clipping highlights, and detail sharpened. A cleaner picture also lets the encoder spend its bits on detail, so viewers get a clearer image at the same bitrate. It runs on the device's own graphics in WebGL2, at about 1 ms a frame on a laptop, and nothing runs on the server. Devices without WebGL2, or too slow to keep up, send the camera as it is. On by default; switchable mid-call.
- A chime when someone raises their hand.
- Light and dark themes that follow the operating system, with a manual toggle. The call view is always dark.
- Recording is off when a meeting starts. Any participant can start or stop it from the call, and everyone sees a Recording badge and a notice while it runs.
- Email and password accounts, invite only. The first account, made on first visit, is the admin. Admins invite people with one-time links, make password reset links, and change roles under Settings > People. Each link is emailed to the address it was made for when email is set up, and an admin can always copy it and send it themselves instead.
- Members start meetings. Guests join a meeting by its link with no account, once a member has opened it, and cannot start or stop recording.
- Meeting scheduling: a Meetings page with agenda, week, and month views; one-off or repeating meetings (daily, weekdays, weekly on chosen days, monthly), with single dates skippable; invite teammates and outside guests by email, who answer with links in the invitation or their calendar app's Accept and Decline; see invitees' availability while choosing a time; each meeting keeps one link that guests can use from 15 minutes before the start. Calendars: add-to-Google and Outlook links, `.ics` files, a private subscription feed for any calendar app, email invitations over your SMTP server or a Postal mailer's HTTP API (with accept and decline), and optional Google and Microsoft calendar sync, which writes meetings into people's calendars and reads their busy times.
- A Recordings page lists past recordings. Each one plays the room video (or one person's own video), shows the AI notes and a searchable transcript where clicking a line jumps the video there, and offers every file for download. Members see recordings of meetings they were in; admins see all of them and can delete them.
- Admins allow or block recording, and set up AI transcription, under Settings > Server. The choices are saved in `data/settings.json`.
- Recording costs almost no CPU during a call: the worker writes the packets it already has to disk. When a session stops, each person's audio and video is copied into their own WebM within seconds, with no re-encoding.
- One room file per session, `room.mp4` (every camera in a 720p 16:9 grid at 24 fps, everyone's audio mixed), built later from a queue: one at a time, single-threaded, at the lowest CPU priority, and by default only while no meeting is live. See `RECORDING_COMPOSE` in [SETUP.md](SETUP.md).
- VP9 preferred, VP8 if the room's first participant cannot send VP9.
- Cameras send 24 fps. In VP9 rooms they send three sizes at once (full, half, quarter), and each viewer gets what fits their connection: the server measures what every layer of every camera costs and fills each viewer's bandwidth estimate, shared screen first, then pinned and speaking tiles, from quarter size at 12 fps up to full size at 24. Quality changes by switching layers between frames, never by dropping packets out of a frame, so a slow connection gets a smaller or slower picture that keeps moving rather than one that freezes and jumps. A tile that cannot fit at all pauses and shows the person, labelled "weak connection", instead of a frozen frame; on a poor connection the browser also buffers a little more. VP8 rooms have one size and step between 12 and 24 fps.
- A TURN relay (coturn) runs beside Mirror in docker compose for people whose network blocks UDP, with nothing to configure: Mirror generates its secret, hands browsers credentials that expire, and the relay forwards only to Mirror.
- Lip sync: each speaker's voice arrives in the same media stream as their tile, and the server sends RTCP sender reports for every stream it forwards, so browsers line audio up with video.
- Transport-wide congestion control in both directions: the server reports arrival times so each browser's own estimator sizes its upload, and it reads viewers' reports to back off a download before a building queue turns into loss.
- Recordings made before AI was set up, or whose transcription failed, can be transcribed from the recording page.
- Client protocol, for SDKs: [docs/PROTOCOL.md](docs/PROTOCOL.md).
- Serving more than one organisation, each on its own instance and subdomain:
  [docs/MULTI-TENANCY.md](docs/MULTI-TENANCY.md).

## Run it locally

Setup steps, system packages, and every environment variable are in [SETUP.md](SETUP.md).

```sh
pnpm install
pnpm build:native
pnpm dev
```

Open `http://127.0.0.1:7880`. `ANNOUNCED_IP` must be an address the browser can send UDP to. `127.0.0.1` is correct when the browser is on the same machine.

## Layout

| Path | Role |
| --- | --- |
| `apps/signaling` | HTTP API, WebSocket signaling, worker processes |
| `apps/control` | Multi-tenant control plane: org sign-up, one instance per org |
| `native/sfu-worker` | UDP, ICE-lite, DTLS, SRTP, forwarding, raw recording |
| `apps/egress` | Compose one room file with ffmpeg, manifest, upload, delete |
| `apps/web/public` | The room page and the admin page |
| `packages/protocol` | Message types shared by the Node apps |

## Limits worth knowing

- Bandwidth control is loss-based. A receiver bandwidth report (REMB) caps the send rate only after that receiver reports loss, so a report that merely echoes the current video bitrate does not shrink the queue. This is not full transport-cc congestion control.
- UDP generic segmentation offload is not used. Packet sizes vary, so the sender batches with `sendmmsg` on Linux and a normal send loop elsewhere.
- Subscribers are not sent sender reports, so players cannot use RTCP to line up audio and video.
- There is no simulcast. Each publisher sends one encoded video stream.
- A room lives on a single media worker. Workers do not share a room.
- Optional AI transcription with OpenAI, Gemini, Grok, Mistral, or MiniMax, and AI meeting notes from any of those or Anthropic Claude, configured in Settings. Each line of the transcript is labelled with its speaker. Turning it on sends meeting audio to the chosen provider.
- The room file is a 16:9 grid of every camera, in join order. The live page still shows at most 10 tiles and follows who is talking; the file keeps every camera. Audio in the file is everyone mixed.
- Each start-to-stop session is its own recording folder. Blocking recording in Settings > Server does not stop a recording already running.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
