# Setup

Production target is Linux. Development and the checks below were done on macOS.

You need Node.js 22.18 or newer, pnpm 10 (`packageManager` in `package.json` pins 10.10.0), a C toolchain, CMake, OpenSSL 3, libsrtp2, libuv, and ffmpeg. Enable pnpm with `corepack enable && corepack prepare pnpm@10.10.0 --activate`, or install it with your package manager. `npm install` is refused.

## macOS

These are the commands used to build and run Mirror on macOS:

```sh
brew install cmake pkg-config openssl@3 srtp libuv ffmpeg
node --version   # 22.18 or newer
pnpm install
pnpm build:native
pnpm test
pnpm test:native
cp .env.example .env
pnpm dev
```

The native build finds Homebrew's OpenSSL by itself. Open `http://127.0.0.1:7880`.

`pnpm e2e` installs Playwright's Chromium on first use (`pnpm exec playwright install chromium`) and runs three headless browsers against the server and the C worker.

## Linux (Debian or Ubuntu)

Package names the build expects:

```sh
sudo apt-get update
sudo apt-get install -y build-essential cmake pkg-config libssl-dev libsrtp2-dev libuv1-dev ffmpeg
pnpm install
pnpm build:native
pnpm dev
```

This package list has not been re-run inside a Linux container yet. The CMake file asks pkg-config for `libsrtp2` and `libuv`, and CMake's OpenSSL finder for OpenSSL 3.

## Firewall

Signaling listens on TCP `SIGNALING_PORT` (7880). Each media worker listens on one UDP port, starting at `MEDIA_PORT_BASE` (40000). Open that TCP port and `WORKER_COUNT` UDP ports.

Set `ANNOUNCED_IP` to the address browsers should send media to. Leave it as `127.0.0.1` only when the browser is on the same machine. For callers on other machines, set it to this host's reachable IP.

### TURN relay

Some networks (offices, hotels, some mobile carriers) block the UDP that WebRTC uses. A TURN relay lets those people join: their browser reaches the relay over UDP or TCP, and the relay forwards to Mirror's media ports. `docker-compose.yaml` runs one (coturn) next to Mirror, on by default with nothing to configure:

- **Secret.** Mirror makes a random secret on first start and keeps it in its data volume (`data/turn.secret`); the relay reads it from there. Mirror signs browser credentials with it that expire after `TURN_TTL_SEC`, so no lasting password reaches browsers. Set `TURN_SECRET` to use your own instead (the same value reaches both services), or `TURN_ENABLED=false` to turn the relay off.
- **Ports.** Compose publishes `3478` UDP and TCP and `49160-49200` UDP (one port per relayed person, so about 40 at once); Docker opens published ports in the host firewall itself. Only a firewall outside the server, such as a cloud provider's security group, needs them too.
- **Address.** Without `TURN_URLS`, browsers are pointed at `ANNOUNCED_IP:3478`. To use a hostname instead, its DNS record must point straight at the server (in Cloudflare, "DNS only"): Cloudflare's proxy does not carry TURN.

Outside Docker (`pnpm dev`) no relay runs, so TURN stays off unless you set `TURN_ENABLED` or `TURN_SECRET` and run one yourself.

The relay only forwards to `ANNOUNCED_IP`, so it cannot be used to reach anything else. For networks that allow only HTTPS, mount a certificate and set `TURN_TLS_CERT` and `TURN_TLS_KEY` (paths inside the turn container), open `5349` TCP, and add `turns:your.host:5349?transport=tcp` to `TURN_URLS`.

## Environment

Copy `.env.example` to `.env`. `pnpm dev` loads it. An empty value means the default.

### Process

| Variable | Default | Meaning |
| --- | --- | --- |
| `SIGNALING_HOST` | `0.0.0.0` | HTTP bind address |
| `SIGNALING_PORT` | `7880` | HTTP and WebSocket port |
| `WEB_PUBLIC_DIR` | `apps/web/public` | Static files, relative to the repo |
| `ADMIN_API_KEY` | empty | Setup key for the first account: while no account exists, creating it asks for this key, so a stranger cannot claim a fresh public server. Scripts may also send it as `Authorization: Bearer` to call `/admin/settings` |
| `API_KEY` | empty | For scripts only: `Authorization: Bearer` with it may mint tokens for any room and read `/stats`, like a member |
| `JWT_SECRET` | generated | HMAC secret for room tokens and session cookies. If unset, a random one is made on first start and kept in `SECRET_FILE` |
| `SECRET_FILE` | `data/secret.key` | Where the generated secret is kept |
| `ACCOUNTS_FILE` | `data/accounts.json` | Accounts (scrypt password hashes) and pending invites, readable by the server user only |
| `SETTINGS_FILE` | `data/settings.json` | Saved admin settings, including whether recording is allowed |
| `ICE_SERVERS` | `[]` | JSON array of extra RTCIceServer objects handed to the browser |
| `TURN_ENABLED` | `true` in docker compose, `false` otherwise | Run and announce the TURN relay. See [TURN relay](#turn-relay) |
| `TURN_SECRET` | generated | Secret shared with the `turn` service. Unset: generated into `TURN_SECRET_FILE` |
| `TURN_SECRET_FILE` | `data/turn.secret` | Where the generated TURN secret is kept |
| `TURN_URLS` | `turn:ANNOUNCED_IP:3478` over UDP and TCP | Comma-separated TURN URLs handed to browsers |
| `TURN_TTL_SEC` | `43200` | How long browser TURN credentials last |
| `TURN_TLS_CERT`, `TURN_TLS_KEY` | empty | Certificate and key paths in the turn container; enables TLS on 5349 |

### Media workers

| Variable | Default | Meaning |
| --- | --- | --- |
| `WORKER_BINARY` | `build/native/sfu-worker` | C worker path |
| `WORKER_COUNT` | one less than the CPU count | Worker processes. Core 0 is left for Node |
| `WORKER_PIN_CPUS` | `true` | Pin worker `i` to CPU `i+1` on Linux. Pinning is skipped on macOS |
| `MEDIA_BIND_IP` | `127.0.0.1` when `ANNOUNCED_IP` is loopback, otherwise `0.0.0.0` | UDP bind address. Do not use `0.0.0.0` together with `ANNOUNCED_IP=127.0.0.1`; the replies come from the wrong address and browsers drop the call |
| `MEDIA_PORT_BASE` | `40000` | First worker's UDP port. The next workers take the following ports |
| `ANNOUNCED_IP` | `127.0.0.1` | Address placed in the SDP answer |
| `VIDEO_CODECS` | `vp9,vp8` | Preference order. The room uses the first codec the first participant can send |
| `ROOM_EMPTY_TIMEOUT_SEC` | `10` | How long an empty room stays open before it closes and any running recording is finalized |

Worker tuning, applied only when the variable is set:

| Variable | Worker flag | Role |
| --- | --- | --- |
| `AUDIO_LEVEL_THRESHOLD` | `--audio-threshold` | RFC 6464 level at or below which a person counts as speaking. Default in the worker is 55 |
| `SURFACE_MS` | `--surface-ms` | Speech time before someone is pulled into a tile. Default 1000 |
| `MIN_TILE_MS` | `--min-tile-ms` | Minimum time a tile stays. Default 4000 |
| `HANGOVER_MS` | `--hangover-ms` | How long someone stays "speaking" after going quiet. Default 500 |
| `QUEUE_MS` | `--queue-ms` | Per-subscriber send queue bound. Default 100 |
| `PUBLISHER_KBPS` | `--publisher-kbps` | Upload cap (REMB) the worker sends to publishers, plus 1500 while presenting. Default 2000 |
| `SUBSCRIBER_START_KBPS` | `--start-kbps` | Initial send estimate. Default 3000 |
| `SUBSCRIBER_MAX_KBPS` | `--max-kbps` | Estimate ceiling. Default 8000 |
| `PARTICIPANT_TIMEOUT_MS` | `--timeout-ms` | Drop a participant after this long with no packets. Default 15000 |

### Capacity

Joins are refused when the projected outbound rate would pass `CAPACITY_MBPS`. The projection is `n * (min(n-1, 10) * VIDEO_TILE_KBPS + min(n-1, AVG_SPEAKERS) * AUDIO_KBPS)` per room.

| Variable | Default |
| --- | --- |
| `CAPACITY_MBPS` | `900` |
| `VIDEO_TILE_KBPS` | `120` |
| `AUDIO_KBPS` | `40` |
| `AVG_SPEAKERS` | `1.5` |

### Recording and upload

| Variable | Default | Meaning |
| --- | --- | --- |
| `RECORDING_ENABLED` | `true` | Whether participants may start recording. Rooms are never recorded until someone does. Starting value, until an admin changes it; the saved setting then wins |
| `RECORDINGS_DIR` | `recordings` | Local recording directories |
| `RECORDING_MIN_FREE_GB` | `10` | Below this, new rooms are not recorded |
| `CLEANUP_WATERMARK_GB` | `30` | Below this free space, upload runs immediately |
| `CLEANUP_TIME` | `02:00` | Daily local time for the upload run, `HH:MM` |
| `CLEANUP_MAX_MBPS` | `200` | Upload cap. The live call rate is subtracted from `CAPACITY_MBPS` first |
| `FFMPEG_PATH` | `ffmpeg` | Copies raw tracks into per-person WebM files and builds the room file |
| `RECORDING_COMPOSE` | `idle` | When the room file (camera grid, mixed audio) is built: `idle` only while no meeting is live, pausing if one starts; `night` only inside the nightly window; `immediate` right away; `off` never, keeping only per-person files |
| `COMPOSE_NIGHT_START` | `00:00` | Start of the nightly window for `RECORDING_COMPOSE=night`, `HH:MM` |
| `COMPOSE_NIGHT_HOURS` | `6` | Length of the nightly window in hours |

### AI transcription and notes

Off unless configured. Admins can set all of this in **Settings → Server → AI transcription and notes**; the values below are only the starting point, and settings saved there win. Keys are stored in `SETTINGS_FILE` (mode 600) and never sent to browsers.

When on, every recording is transcribed after it stops. Each participant's audio is sent separately, so each line of the transcript names its speaker. The recording folder gets `transcript.txt`, `transcript.vtt`, `transcript.json`, and, when notes are on, `notes.md` (summary, decisions, action items, open questions). Upload to S3 waits until they are done. **Meeting audio leaves your server**: it goes to the transcription provider, and the transcript goes to the notes provider.

| Variable | Default | Meaning |
| --- | --- | --- |
| `TRANSCRIBE_PROVIDER` | empty (off) | `openai`, `gemini`, `xai`, `mistral`, `minimax`, or `whisper` (a self-hosted [whisper.cpp server](https://github.com/ggml-org/whisper.cpp/tree/master/examples/server)). Anthropic has no audio input, so it can write notes but not transcribe |
| `TRANSCRIBE_API_KEY` | empty | Key for the transcription provider. For `whisper`, only if your server checks one; it is sent as `Authorization: Bearer <key>` |
| `TRANSCRIBE_BASE_URL` | empty | `whisper` only: the server address. Put `user:password@` in it for a proxy with basic auth. whisper.cpp has no login of its own, so keep it off the public internet or behind one |
| `TRANSCRIBE_MODEL` | provider default | `whisper-1`, `gemini-flash-latest`, `grok-voice-transcribe-2.0`, `voxtral-mini-transcribe-3`, `asr-1.0`. OpenAI models other than `whisper-1` return no timestamps, so their lines are timed per 8-minute chunk |
| `TRANSCRIBE_LANGUAGE` | empty (auto) | Two-letter language hint, such as `en` |
| `NOTES_PROVIDER` | empty (off) | Any transcription provider, or `anthropic` |
| `NOTES_API_KEY` | transcription key when the provider matches | Key for the notes provider |
| `NOTES_MODEL` | provider default | `claude-opus-5-5`, `gpt-5-mini`, `gemini-flash-latest`, `grok-4`, `mistral-medium-latest`, `MiniMax-M2` |

Default model names change as providers release new ones; set the model explicitly if a provider rejects the default.
| `S3_ENDPOINT` | empty | Set for MinIO, R2, or any non-AWS endpoint |
| `S3_REGION` | `us-east-1` | |
| `S3_BUCKET` | empty | Upload stays off until this is set |
| `S3_ACCESS_KEY_ID` | empty | Required when `S3_BUCKET` is set |
| `S3_SECRET_ACCESS_KEY` | empty | Required when `S3_BUCKET` is set |
| `S3_PREFIX` | `recordings/` | Key prefix inside the bucket |
| `S3_FORCE_PATH_STYLE` | `true` | Path-style URLs, which MinIO needs |

`pnpm cleanup` uploads every finalized recording once, ignoring the clock.

## HTTP API

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /healthz` | none | `200` when at least one worker is up |
| `GET /config` | none | `{ iceServers }` for the browser |
| `GET /auth/me` | none | `{ user, setupNeeded, setupNeedsKey }` |
| `POST /auth/setup` | none, once | Body `{ name, email, password, setupKey }`. Creates the admin while no account exists |
| `POST /auth/login`, `POST /auth/logout` | none | Body `{ email, password }`. Sets or clears the session cookie. Five wrong passwords lock the email for a while |
| `GET`, `POST /auth/invites/:token` | invite link | Describe, or accept with `{ name, email, password }` |
| `PATCH /auth/me`, `POST /auth/password` | member | `{ name }`; `{ current, next }` |
| `GET /admin/users`, `POST /admin/invites`, `DELETE /admin/invites/:id`, `PATCH`/`DELETE /admin/users/:id`, `POST /admin/users/:id/reset` | admin | Manage people and invites |
| `GET /api/recordings` | member | Recordings the user may see: meetings they were in, or all for admins |
| `GET /api/recordings/:id` | member | One recording with its transcript lines, notes, people, and files |
| `GET /api/recordings/:id/files/:name` | member | A file listed in the manifest, with byte ranges; `?download` saves it |
| `DELETE /api/recordings/:id` | admin | Deletes a finished recording from the server |
| `GET /rooms/:room` | none | Who is in a meeting, and whether guests may join yet |
| `POST /tokens` | member, or guest for an open meeting | Body `{ room, name }`. Scripts with `API_KEY` may also pass `identity`, `ttlSec`, `canPublish`, `canSubscribe` |
| `GET /stats` | member | Rooms, projected Mbps, worker counters, free disk |
| `GET /admin/settings` | admin | Current settings and how many rooms are recording |
| `PUT /admin/settings` | admin | Body `{ "recordingEnabled": true }` or `false` |
| `GET /ws` | room token | WebSocket signaling |

Room names match `[A-Za-z0-9_-]{1,48}`.

## Checks

```sh
pnpm typecheck
pnpm test
pnpm test:native
pnpm e2e
```

`pnpm test` currently has no test files. The C tests and `pnpm e2e` are the checks that exercise the media path.
