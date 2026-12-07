#!/usr/bin/env bash
# Try the Play Xbox branch at home WITHOUT touching the live portal.
# Runs a second Video Pilot from a checkout of this branch on 127.0.0.1:5611 only
# (no Caddy, no router, no public port) with its own data folder, so the live PIN,
# cookies and library are not used or changed. From your laptop:
#   ssh -L 5611:127.0.0.1:5611 peachview@<pi address>   then open http://127.0.0.1:5611/xbox/
# SSH login is the lock (requests arriving through the tunnel look local to the Pi).
# The video goes from the Xbox straight to the laptop's browser; nothing passes the Pi.
set -euo pipefail
REPO="${REPO:-$HOME/Tesla-Video-Pilot-Public}"
DATA="${XBOX_TRY_DATA:-$HOME/.local/share/video-pilot-xbox-try}"
mkdir -p "$DATA"; chmod 700 "$DATA"
cd "$REPO/pi-host"
[ -d node_modules/xal-node ] || npm install --omit=dev
echo "Branch: $(git -C "$REPO" branch --show-current). Data: $DATA. Ctrl-C to stop."
VIDEO_PILOT_PORT=5611 VIDEO_PILOT_DATA="$DATA" VIDEO_PILOT_PUBLIC_PORT=off \
  PI_CONTROL_KEY=/nonexistent VIDEO_PILOT_SECRET= \
  YT_DLP="${YT_DLP:-/opt/video-pilot/pi-host/.venv/bin/yt-dlp}" exec node src/main.mjs
