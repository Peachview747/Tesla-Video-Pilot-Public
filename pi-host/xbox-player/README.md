# Vendored Greenlight player

`src/` is a copy of `packages/player/src/client/lib` plus `types/` from
https://github.com/unknownskl/greenlight (branch main-v2, commit 30e31d9, MIT, see
`LICENSE.greenlight`). Local changes (search for "Video Pilot additions" in
`src/player.ts`): bitrate cap via SDP `b=AS`, optional jitter buffer target, and a plain
`<video>` renderer when WebGPU is missing. `src/entry.ts` is ours.

Rebuild the browser bundle (not needed on the Pi; the output is committed):
`cd pi-host/xbox-player && npm install && npm run build` → `ios/Web/xbox/player.js`.
