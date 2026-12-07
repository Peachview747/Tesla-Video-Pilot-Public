# Play Xbox (Xbox Remote Play / xHome) — design, Phase 1

Goal: a "Play Xbox" tile so the family can play the home Xbox Series X from the
Tesla browser. The Pi does **sign-in and session set-up only**. Video and audio
go Xbox → browser over WebRTC. The Pi never relays or re-encodes media (the Pi 5
has no H.264 encoder, and the Xbox already sends H.264 that the browser decodes).

## Research summary (checked 2026-12-06)

| Project | License | State | Use |
|---|---|---|---|
| unknownskl/greenlight (branch `main-v2`) | MIT | active; release v2.4.2 (2026-06-05), pushes through 2026-11-30 | source of the player and set-up protocol |
| `@greenlight/player` (in greenlight, `packages/player`) | MIT | active, rewritten (WebGPU renderer, input v9, chat/control/message channels) | **reuse as the browser client** |
| `@greenlight/platform` (`packages/platform`) | MIT | active; tRPC + `xal-node` + `xbox-webapi` | reference for server calls |
| unknownskl/xal-node | MIT | active (pushed 2026-12-06) | **reuse for Microsoft auth** |
| unknownskl/xbox-xcloud-player (the old standalone library) | **no license file** (GitHub shows none; npm metadata says MIT, unverified), last push 2025-11 | stale, superseded by the Greenlight player | **do not copy** |

Pick: **Greenlight v2's `@greenlight/player` (client) and `xal-node` (auth), both
MIT**, vendored with their LICENSE and copyright notice kept. Not the old
xbox-xcloud-player, because of the unclear license and no recent work.

### How it works (read from Greenlight v2 source)
- **Auth** (`xal-node` `Msal`): device-code flow. Pi shows a short code and
  `microsoft.com/link`; the user signs in once on any real browser. The result is a
  user refresh token. Each use: refresh it, get a GSSV token, then
  `getStreamToken(gssv, 'xhome')` for the home-streaming bearer token (xcloud
  tokens are not needed). Streaming token comes with the regional host to call.
- **Console list**: `xbox-webapi` smartglass `getConsolesList()` with the web token
  (uhs + token); the console must be on and have "Remote features" enabled.
- **Session** (Greenlight `player/src/server/index.ts`, host from the token):
  1. `POST {host}/v5/sessions/home/play` with `serverId` = console id → session path
  2. poll `GET /{session}/state` until `Provisioned`
  3. browser creates the offer; `POST /{session}/sdp` (offer incl. channel config:
     chat, control 1-3, input 1-9, message, reliable/unreliable input v9), `GET` the answer
  4. `POST/GET /{session}/ice` candidates both ways
  5. `POST /{session}/connect` with a transfer token (refresh-token grant, scope
     `PURPOSE_XBOX_CLOUD_CONSOLE_TRANSFER_TOKEN`), then `keepalive` periodically
- **Input**: WebRTC data channels `input`/`control`/`message`/`chat`; Gamepad API
  packets encoded in `player/src/client/lib/channel/input/packet.ts`.
- Headers needed: `X-Gssv-Client: XboxComBrowser`, `X-MS-Device-Info`, `Authorization: Bearer`.

### Why a Pi backend is needed
The gssv endpoints do not send CORS headers for our origin, and the tokens must
not sit in the browser. So the browser calls **our** `/api/xbox/*`, and the Pi
makes the Microsoft calls. These are small JSON calls. Media never goes through the Pi.

## Design

### Pi side (`pi-host/src/xbox.mjs`, inside video-pilot.service)
- `xal-node` TokenStore subclass writing to the data dir.
- Routes (all under `/api/xbox/`): `status`, `settings` (GET/POST), `login`,
  `login/poll`, `signout`, `consoles`, `session`, `session/sdp`, `session/ice`,
  `session/keepalive`, `session/stop`. Phase 1: only `status` and `settings` work;
  the rest return 501.
- One active session at a time; the Pi owns keepalive timers so a closed tab ends it.

### Where tokens live
`/var/lib/video-pilot/xbox-tokens.json`, mode 0600, owner video-pilot (same folder
and pattern as `nanit.json` and the PIN files). `/var/lib/video-pilot` is on the
persistent SD partition, so it works with the read-only OS and is already in the
daily encrypted backup. Settings (no secrets) are in `xbox-settings.json` beside it.
Only the refresh token and derived tokens are kept; the Microsoft password is never
seen by the Pi. No tokens in the repo, logs or the browser (the browser only gets
session SDP/ICE and the short-lived transfer data it needs). A refresh failure just
shows "Sign in again".

### PIN and trusted-browser gating
- Page files `/xbox/`, `/xbox/xbox.js`, `.css` are static, served like `/health/`
  and `/browse/` (no secrets in them). Every data call is `/api/xbox/*`, which sits
  after the PIN check in `server.mjs`: outside the Pi, needs the unlocked
  `x-vp-device` key; the device gate (trusted-browser cookie `vp_pass`) already
  applies to the whole public port, so untrusted browsers get nothing.
- Caddy needs **no change**: `@portal` proxies everything on the host with
  `flush_interval -1`, which also carries websockets.
- Websockets: Phase 1 uses none (plain polling/POST). If Phase 2 adds one (for
  progress events), its `upgrade` handler must repeat the same gate + PIN checks;
  the HTTP handler's checks do not cover upgrades.
- CSP: page uses the existing page CSP (`script-src 'self'`); the player bundle is
  served from `/xbox/`. RTCPeerConnection is not limited by `connect-src`.

### Settings exposed (`/xbox/` page, saved in xbox-settings.json)
- Resolution 720p / 1080p (default 1080p; sent as the session's stream settings).
- Max bitrate cap in kbps (2000–40000, default 15000), applied to the video sender
  /remote via SDP `b=AS` and the session config.
- Jitter buffer: `RTCRtpReceiver.jitterBufferTarget` (Chromium 114+); `null` =
  browser default. Page feature-detects it and hides the control if missing. Needs
  testing on the Tesla's Chromium build.
- Controller/touch layout options come from the player in Phase 2.

### Network reality check (the real risk)
The Xbox is at home; the Tesla is usually on cellular or elsewhere. At home,
WebRTC finds the LAN path. Away, the browser and Xbox must connect directly
through NAT (Greenlight handles IPv4/IPv6/Teredo candidates). That may not work on
CGNAT cellular, and Microsoft's service does not relay home-stream media. The
Pi must not relay either. So Phase 2 must test this first; a fallback is a TURN
server we run (relay, not re-encode, but traffic would pass it).

## Phase 2 (built on this branch, not deployed)
- `pi-host/src/xbox.mjs`: device-code sign-in (xal-node), 0600 token file
  `/var/lib/video-pilot/xbox-tokens.json`, serialized token refresh (refresh tokens rotate),
  console list from `GET /v6/servers/home` (power state), wake via xbox-webapi `powerOn`,
  session routes: play, state (the Pi does the console "connect" sign-in itself), sdp, ice,
  keepalive, stop. The Pi stops a session if the page is silent for 90 s. Hosts must end in
  `.xboxlive.com`; session and console ids are validated; error text never includes tokens.
- `ios/Web/xbox/player.js`: Greenlight player bundle (built from `pi-host/xbox-player/`, MIT
  notice in `/xbox/LICENSE.greenlight`), with bitrate cap (SDP `b=AS`), jitter buffer target,
  and a `<video>` fallback when WebGPU is missing. Gamepad API → Xbox input channel is the
  Greenlight gamepad code (input v9).
- Page `/xbox/`: sign-in code, consoles (Wake / Play), settings, stats overlay (bitrate, RTT,
  loss, dropped frames, fps, jitter), Stop.
- All `/api/xbox/*` are behind the PIN lock; Caddy unchanged. No websockets are used.
- `pi-host/try-xbox-branch.sh` runs the branch on 127.0.0.1:5611 with its own data folder for
  trials over an SSH tunnel.
- Deploy step for later: `npm install --omit=dev` in `/opt/video-pilot/pi-host`, rsync
  `ios/Web` and `pi-host/src`, restart. Not done.

Untested without a real console: the whole Microsoft/Xbox exchange (tests use fakes), WebRTC
connection, gamepad input, the 1080p/bitrate/jitter effects, and the Tesla browser (WebGPU,
`jitterBufferTarget`, Gamepad API there).

## Phase 1 (this branch)
Tile in the portal and Apps menu, `/xbox/` placeholder page, `/api/xbox/*` routes
(status/settings live, rest 501), settings validation and persistence, tests
(`pi-host/test/xbox.test.mjs`). Not deployed.

## Phase 2 plan
1. One-time Microsoft sign-in (device code) + token store + refresh.
2. Console list and session start/poll via server routes.
3. Vendor `@greenlight/player` client (MIT, keep notice), build to a static bundle
   under `ios/Web/xbox/` (CSP-safe, no CDN); wire SDP/ICE/connect/keepalive.
4. Gamepad (Bluetooth/USB pad in the Tesla) and on-screen touch controls.
5. Settings applied; stats overlay; session teardown on page close.
6. Test on the home network first, then away from home (see network risk).
7. Add `xal-node` dependency to pi-host and update install.sh/backup lists if needed.
