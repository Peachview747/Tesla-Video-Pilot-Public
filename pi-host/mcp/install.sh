#!/bin/bash
# Installs (or updates) the Pi Control connector. Safe to re-run.
# On the protected (overlay) OS, system files are written both to the live
# RAM layer and to the read-only lower root, so they survive reboots without
# turning protection off. App files and state live on persistent /opt.
set -euo pipefail
[[ $EUID == 0 ]] || exec sudo "$0" "$@"
SRC=$(cd "$(dirname "$0")" && pwd)
ROOT=/opt/pi-mcp
LOWER=/media/root-ro
OVERLAY=0; [[ $(findmnt -n -o FSTYPE /) == overlay ]] && mountpoint -q $LOWER && OVERLAY=1

lower_rw() { [[ $OVERLAY == 1 ]] && mount -o remount,rw $LOWER; }
lower_ro() { [[ $OVERLAY == 1 ]] && { sync; mount -o remount,ro $LOWER; }; }
trap 'lower_ro || true' EXIT
# put_sys <source> <dest> <mode>: write a system file to both layers.
put_sys() {
  install -D -m "$3" -o root -g root "$1" "$2"
  [[ $OVERLAY == 1 ]] && install -D -m "$3" -o root -g root "$1" "$LOWER$2"
  return 0
}

# 1. Service user (same uid/gid in both layers).
lower_rw
if ! id pi-mcp >/dev/null 2>&1; then
  uid=''
  for n in $(seq 989 -1 900); do
    getent passwd $n >/dev/null || getent group $n >/dev/null && continue
    [[ $OVERLAY == 1 ]] && grep -qE "^[^:]*:x?:$n:" $LOWER/etc/passwd $LOWER/etc/group && continue
    uid=$n; break
  done
  [[ -n $uid ]] || { echo 'No free system uid' >&2; exit 1; }
  groupadd --system -g $uid pi-mcp
  useradd --system -u $uid -g $uid -G video --home-dir $ROOT --no-create-home --shell /usr/sbin/nologin pi-mcp
  echo "Created user pi-mcp ($uid)"
fi
if [[ $OVERLAY == 1 ]] && ! grep -q '^pi-mcp:' $LOWER/etc/passwd; then
  uid=$(id -u pi-mcp)
  groupadd -R $LOWER --system -g $uid pi-mcp
  useradd -R $LOWER --system -u $uid -g $uid -G video --home-dir $ROOT --no-create-home --shell /usr/sbin/nologin pi-mcp
  echo "Added pi-mcp to the protected root too"
fi

# 2. App files (root-owned: neither the service nor jobs can change them).
install -d -m 0755 -o root -g root $ROOT $ROOT/app $ROOT/bin
install -m 0644 -o root -g root "$SRC"/server.mjs "$SRC"/admin.mjs "$SRC"/guard.mjs "$SRC"/job-settings.json "$SRC"/job-prompt.md $ROOT/app/
install -m 0755 -o root -g root "$SRC"/run-job "$SRC"/cancel-job "$SRC"/user-status $ROOT/bin/
install -d -m 0700 -o pi-mcp -g pi-mcp $ROOT/state $ROOT/state/logs
install -d -m 0700 -o peachview -g peachview $ROOT/secrets
install -d -m 0755 -o peachview -g peachview /home/peachview/pi-tasks /home/peachview/pi-tasks/notes
install -d -m 0700 -o peachview -g peachview /home/peachview/pi-tasks/.run

# 3. System files (both layers).
visudo -cf "$SRC"/sudoers.pi-mcp >/dev/null
put_sys "$SRC"/sudoers.pi-mcp /etc/sudoers.d/pi-mcp 0440
put_sys "$SRC"/pi-mcp /usr/local/sbin/pi-mcp 0755
put_sys "$SRC"/pi-mcp.service /etc/systemd/system/pi-mcp.service 0644
ln -sf /etc/systemd/system/pi-mcp.service /etc/systemd/system/multi-user.target.wants/pi-mcp.service
[[ $OVERLAY == 1 ]] && ln -sf /etc/systemd/system/pi-mcp.service $LOWER/etc/systemd/system/multi-user.target.wants/pi-mcp.service
lower_ro

systemctl daemon-reload
systemctl restart pi-mcp.service || true
sleep 1
systemctl is-active pi-mcp.service
