// Pi Control guard policy: decides, from facts about what a command or edit
// would actually touch, whether a job may just do it (allow), needs the
// owner's approval first (gate), or may never do it through Pi Control
// (block). Used by the broker (root), which is the only place decisions are
// made; the job's own explanation never changes the outcome.
//
// Facts used: the real target path (symlinks and the persistent-disk aliases
// resolved), what area it is in (app repo, temp/cache, user data, network,
// boot, ...), whether a file is git-tracked and committed, whether it is
// empty, and how big it is (small things get an automatic undo copy).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const HOME = '/home/peachview';
const H = HOME;
export const UNDO_LIMIT = 20 * 1024 * 1024; // biggest change we make an undo copy of

// ---------- paths ----------
const ALIASES = [
  ['/srv/pi-data/home', '/home'], ['/srv/pi-data/opt', '/opt'],
  ['/srv/pi-data/var/lib/ai-room', '/var/lib/ai-room'], ['/srv/pi-data/var/lib/video-pilot', '/var/lib/video-pilot'],
  ['/srv/pi-data/var/lib/NetworkManager', '/var/lib/NetworkManager'],
  ['/srv/pi-data/etc/NetworkManager/system-connections', '/etc/NetworkManager/system-connections'],
  ['/srv/pi-data/etc/ai-room', '/etc/ai-room'], ['/srv/pi-data/etc/video-pilot.env', '/etc/video-pilot.env'],
];
const under = (p, dir) => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

function realish(p) {
  // realpath of the deepest part that exists, plus the rest.
  let cur = p; const rest = [];
  for (let i = 0; i < 64; i++) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch { /* go up */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    rest.push(path.basename(cur)); cur = parent;
  }
  return p;
}
// Absolute, symlinks resolved, persistent-disk and lower-root aliases mapped.
export function canon(p, cwd = H) {
  let s = String(p ?? '');
  if (s === '~' || s.startsWith('~/')) s = H + s.slice(1);
  s = s.replace(/^\$HOME(?=\/|$)/, H).replace(/^\$\{HOME\}(?=\/|$)/, H);
  if (!path.isAbsolute(s)) s = path.resolve(cwd || H, s);
  s = realish(path.normalize(s));
  let lower = false;
  if (under(s, '/media/root-ro')) { lower = true; s = s.slice('/media/root-ro'.length) || '/'; }
  for (const [from, to] of ALIASES) if (under(s, from)) { s = to + s.slice(from.length); break; }
  return { path: s, lower };
}

export function appRepos() {
  const list = [`${H}/Tesla-Video-Pilot-Public`, `${H}/Three-Way-Chat-Public`];
  try {
    for (const d of fs.readdirSync(`${H}/private`)) if (fs.existsSync(`${H}/private/${d}/.git`)) list.push(`${H}/private/${d}`);
  } catch { /* none */ }
  return list;
}
export const repoOf = (p) => appRepos().find((r) => under(p, r)) || null;
// Where a sandboxed job can write by itself (mirrors run-job's binds).
export function sandboxWritable(p) {
  if (repoOf(p)) return !/\/\.git\/(hooks|config)(\/|$)/.test(p);
  return [`${H}/pi-tasks`, `${H}/.cache`, `${H}/.npm`, '/tmp'].some((d) => under(p, d)) && !under(p, `${H}/pi-tasks/.run`);
}

// ---------- what an area is ----------
const SECRETS = [
  `${H}/.claude/.credentials.json`, `${H}/.claude.json`, `${H}/.config/gh`, `${H}/.config/glab-cli`, `${H}/.config/anthropic`,
  `${H}/.config/.wrangler`, `${H}/.config/chromium`, `${H}/.config/mozilla`, `${H}/.mozilla`, `${H}/.netrc`, `${H}/.npmrc`,
  `${H}/.vnc`, `${H}/.Xauthority`, `${H}/.codex`, `${H}/.ssh`, `${H}/.pip`, `${H}/.local/share/keyrings`, `${H}/.bash_history`,
  `${H}/.git-credentials`, `${H}/private/Three-Way-Chat-App-Data/pi-setup`, `${H}/.config/pi-backup`,
  '/root', '/etc/shadow', '/etc/gshadow', '/etc/shadow-', '/etc/gshadow-', '/etc/video-pilot.env', '/etc/ai-room',
  '/opt/pi-control/key', '/opt/pi-public/duckdns.env', '/opt/pi-public/certs', '/opt/pi-public/acme', '/opt/pi-public/caddy-data',
  '/var/lib/video-pilot/pin-lock.json', '/var/lib/video-pilot/device-gate.json', '/var/lib/video-pilot/nanit.json',
  '/var/lib/video-pilot/youtube-cookies.txt', '/etc/NetworkManager/system-connections', '/etc/wpa_supplicant',
  '/opt/pi-mcp/secrets', '/opt/pi-mcp/state', '/opt/pi-mcp/broker', '/srv/pi-data/pi-mcp-undo', '/run/pi-mcp',
  '/media/root-rw', '/etc/ssl/private',
];
const SECRET_RE = [/^\/etc\/ssh\/ssh_host_[^/]*_key$/, /^\/var\/lib\/ai-room\/\.sms/, /^\/proc\/[^/]+\/(environ|mem|maps|auxv)$/, /^\/home\/[^/]+\/\.ssh(\/|$)/, /^\/dev\/(mem|kmem|port)$/];
export const isSecret = (p) => SECRETS.some((s) => under(p, s)) || SECRET_RE.some((r) => r.test(p));
// A folder whose contents include secrets (for recursive reads).
export const holdsSecret = (dir) => dir === '/' || SECRETS.some((s) => under(s, dir) && s !== dir) || ['/proc', '/etc/ssh', '/home', '/dev'].some((d) => under(d, dir));

const AREAS = [
  // [kind, label, test]
  ['hard', 'the Pi Control connector and its approval system', (p) => under(p, '/opt/pi-mcp') || under(p, '/run/pi-mcp') || under(p, '/srv/pi-data/pi-mcp-undo')
    || ['/usr/local/sbin/pi-mcp', '/etc/sudoers.d/pi-mcp'].includes(p) || /^\/etc\/systemd\/system\/([^/]+\.wants\/)?pi-mcp/.test(p) || under(p, `${H}/pi-tasks/.run`)],
  ['hard', 'backups', (p) => under(p, `${H}/raspberry-pi-video-pilot-full-backup`) || under(p, `${H}/.config/pi-backup`) || under(p, `${H}/backups`)
    || /^\/home\/peachview\/\.config\/systemd\/user\/([^/]+\.wants\/)?pi-backup\./.test(p) || /^\/srv\/pi-data\/[^/]*(backup|before)/i.test(p)],
  ['lockout', 'SSH', (p) => under(p, '/etc/ssh') || /^\/home\/[^/]+\/\.ssh(\/|$)/.test(p)],
  ['lockout', 'network settings', (p) => ['/etc/NetworkManager', '/var/lib/NetworkManager', '/etc/network', '/etc/hosts', '/etc/hostname', '/etc/resolv.conf',
    '/etc/nftables.conf', '/etc/iptables', '/etc/ufw', '/etc/wpa_supplicant', '/etc/dhcpcd.conf', '/etc/systemd/network', '/etc/systemd/resolved.conf'].some((d) => under(p, d))],
  ['lockout', 'the public web front (Caddy, DuckDNS, certificates)', (p) => under(p, '/opt/pi-public') || /\/\.config\/systemd\/user\/[^/]*pi-public/.test(p)],
  ['lockout', 'the portal PIN and trusted browsers', (p) => ['/var/lib/video-pilot/pin-lock.json', '/var/lib/video-pilot/device-gate.json'].includes(p)],
  ['lockout', 'user accounts, passwords and sudo rules', (p) => ['/etc/passwd', '/etc/group', '/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/sudoers.d',
    '/etc/pam.d', '/etc/security', '/etc/login.defs', '/etc/nsswitch.conf', '/etc/subuid', '/etc/subgid'].some((d) => under(p, d))],
  ['lockout', 'the main Claude (Remote Control, its settings and memory)', (p) => under(p, `${H}/.claude`) || p === `${H}/.claude.json` || under(p, `${H}/remote-claude`)
    || /\/\.config\/systemd\/user\/[^/]*claude-rc/.test(p)],
  ['lockout', 'your login scripts and desktop autostart', (p) => [`${H}/.bashrc`, `${H}/.profile`, `${H}/.bash_profile`, `${H}/.bash_aliases`, `${H}/.zshrc`,
    `${H}/.bash_logout`, `${H}/.config/autostart`, `${H}/.config/labwc`, `${H}/.config/lxsession`, `${H}/.gitconfig`, `${H}/.config/git`, `${H}/.config/systemd`].some((d) => under(p, d))],
  ['boot', 'boot and read-only protection', (p) => ['/boot', '/etc/fstab', '/etc/overlayroot.conf', '/etc/overlayroot.local.conf', '/usr/local/sbin/pi-storage',
    '/etc/initramfs-tools', '/lib/modules', '/usr/lib/modules', '/etc/systemd', '/lib/systemd', '/usr/lib/systemd', '/etc/default', '/etc/modprobe.d',
    '/etc/modules-load.d', '/etc/modules', '/etc/udev', '/var/spool/cron', '/etc/rc.local', '/etc/kernel', '/etc/apt', '/media/root-rw', '/etc/sysctl.conf',
    '/etc/sysctl.d', '/etc/crontab', '/etc/inittab', '/etc/init.d'].some((d) => under(p, d)) || /^\/etc\/cron/.test(p)],
  ['rootcode', 'programs that run with admin rights outside the job sandbox', (p) => ['/opt/ai-room', '/opt/pi-control', '/opt/pi-status', '/opt/pi-notify',
    '/opt/pi-tools', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/profile', '/etc/profile.d', '/etc/bash.bashrc', '/etc/environment', '/etc/xdg',
    '/etc/X11', `${H}/.local/lib/video-pilot`, `${H}/.local/bin`, `${H}/.local/share/claude`, '/etc/ld.so.preload', '/etc/ld.so.conf', '/etc/ld.so.conf.d',
    '/etc/polkit-1', '/etc/dbus-1', '/etc/sudo.conf', '/etc/sudo_logsrvd.conf'].some((d) => under(p, d))
    || /\/\.git\/(hooks|config)(\/|$)/.test(p)],
  ['temp', 'temporary or cache files', (p) => ['/tmp', '/var/tmp', `${H}/.cache`, `${H}/.npm`, '/var/cache', '/var/log', `${H}/pi-tasks`].some((d) => under(p, d))
    || /\/(node_modules|__pycache__|\.pytest_cache|\.mypy_cache|\.parcel-cache|\.turbo|\.next|coverage|dist|build)(\/|$)/.test(p) || /\.(pyc|tmp|swp|log)$/.test(p)],
  ['data', 'downloaded videos', (p) => under(p, '/var/lib/video-pilot/media')],
  ['data', 'AI Room chats and data', (p) => under(p, '/var/lib/ai-room')],
  ['data', 'your personal files', (p) => [`${H}/Videos`, `${H}/Pictures`, `${H}/Documents`, `${H}/Music`, `${H}/Desktop`, `${H}/Downloads`, `${H}/Public`].some((d) => under(p, d))],
  ['data', 'git history', (p) => /\/\.git(\/|$)/.test(p) && Boolean(repoOf(p))],
];
export function area(p, lower = false) {
  if (lower) return { kind: 'boot', label: 'the protected read-only system copy' };
  for (const [kind, label, test] of AREAS) {
    if (kind === 'temp' && repoOf(p) && !/\/(node_modules|__pycache__|\.pytest_cache|\.mypy_cache|\.parcel-cache|\.turbo|\.next|coverage|dist|build)(\/|$)/.test(p) && !/\.(pyc|tmp|swp|log)$/.test(p)) continue;
    if (test(p)) return { kind, label };
  }
  if (isSecret(p)) return { kind: 'secret', label: 'saved credentials' };
  if (repoOf(p)) return { kind: 'repo', label: 'an app repo' };
  return { kind: 'other', label: 'a config or app file' };
}

// ---------- file facts ----------
function stat(p) { try { return fs.lstatSync(p); } catch { return null; } }
export function sizeOf(p, cap = UNDO_LIMIT + 1) {
  const s = stat(p); if (!s) return 0;
  if (!s.isDirectory()) return s.size;
  let total = 0; let count = 0; const stack = [p];
  while (stack.length) {
    const d = stack.pop(); let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const f = path.join(d, e.name);
      if (++count > 20000) return cap;
      if (e.isDirectory()) stack.push(f);
      else { const st = stat(f); total += st ? st.size : 0; if (total >= cap) return total; }
    }
  }
  return total;
}
function isEmpty(p) {
  const s = stat(p); if (!s) return true;
  if (s.isDirectory()) { try { return fs.readdirSync(p).length === 0; } catch { return false; } }
  return s.size === 0;
}
function git(repo, args) {
  try { return execFileSync('/usr/lib/git-core/git', ['-c', 'safe.directory=*', '-C', repo, ...args], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
}
// Is everything at p committed in git (so git can bring it back)?
export function committed(p) {
  const repo = repoOf(p); if (!repo || /\/\.git(\/|$)/.test(p)) return false;
  const rel = path.relative(repo, p) || '.';
  const tracked = git(repo, ['ls-files', '--', rel]);
  if (!tracked || !tracked.trim()) return false;
  const status = git(repo, ['status', '--porcelain', '--untracked-files=all', '--', rel]);
  return status !== null && status.trim() === '';
}
// Files that a lossy git command would throw away in a repo.
export function dirtyFiles(repo, rel = '.', { untracked = false, ignored = false } = {}) {
  const out = git(repo, ['status', '--porcelain', `--untracked-files=${untracked ? 'all' : 'no'}`, ...(ignored ? ['--ignored'] : []), '--', rel]) || '';
  return out.split('\n').filter(Boolean).map((l) => ({ code: l.slice(0, 2), file: path.join(repo, l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop()) }))
    .filter((x) => (x.code === '??' ? untracked : x.code === '!!' ? ignored : x.code !== '??' && x.code !== '!!'));
}

// ---------- decisions ----------
const RANK = { allow: 0, hint: 1, gate: 2, block: 3 };
export function decision() { return { tier: 'allow', items: [], backups: [], alsoDid: [], hints: [] }; }
export function merge(a, b) {
  if (!b) return a;
  if (RANK[b.tier] > RANK[a.tier]) a.tier = b.tier;
  a.items.push(...b.items); a.backups.push(...b.backups); a.alsoDid.push(...b.alsoDid); a.hints.push(...(b.hints || []));
  if (b.runOutside) a.runOutside = true;
  return a;
}
const one = (tier, what, consequence, extra = {}) => ({ tier, items: [{ tier, what, consequence }], backups: [], alsoDid: [], hints: [], ...extra });
export const allow = (alsoDid = []) => ({ tier: 'allow', items: [], backups: [], alsoDid, hints: [] });
export const gate = (what, consequence) => one('gate', what, consequence);
export const block = (what, consequence) => one('block', what, consequence);
const hint = (text) => ({ tier: 'hint', items: [], backups: [], alsoDid: [], hints: [text] });
const human = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);

const AREA_RISK = {
  lockout: (label) => `It changes ${label}; a mistake there could lock you out or cut the Pi off. Undo would mean fixing it by hand over SSH or at the Pi.`,
  boot: (label) => `It changes ${label}; a mistake could stop the Pi from booting or leave it unprotected against power loss.`,
  rootcode: (label) => `It changes ${label}; bad code there could do anything with full admin rights. Undo is restoring the old files, if nothing ran in between.`,
  secret: () => 'It changes or removes saved sign-in details; if it goes wrong that sign-in stops working until it is set up again.',
};

// A read of path p (one file, or recursively a folder).
export function classifyRead(p, recursive = false, cwd) {
  const c = canon(p, cwd).path;
  if (isSecret(c) || (recursive && holdsSecret(c))) {
    return block(`read ${c}`, recursive && !isSecret(c) ? `Reading all of ${c} would include secret files (keys, tokens, saved sign-ins). Use a narrower folder or file.` : 'It reads secret files (keys, tokens, passphrases, saved sign-ins), which jobs may never read or print.');
  }
  return allow();
}

// A change to path p. op: 'create' | 'modify' | 'delete' | 'perms'.
// Returns a decision; small changes outside the repos get an undo copy.
export function classifyChange(op, p, cwd, opts = {}) {
  const r = classifyChange0(op, p, cwd, opts);
  const c = canon(p, cwd).path;
  for (const it of r.items) it.path = c;
  return r;
}
function classifyChange0(op, p, cwd, opts = {}) {
  const { path: c, lower } = canon(p, cwd);
  const a = area(c, lower);
  const exists = Boolean(stat(c));
  const verb = { create: 'create', modify: 'change', delete: 'delete', perms: 'change permissions of' }[op];
  const what = `${verb} ${c}`;
  if (a.kind === 'hard') return block(what, `It touches ${a.label}, which can only be changed by hand by the owner, never through Pi Control.`);
  if (a.kind === 'lockout' || a.kind === 'boot' || a.kind === 'rootcode') return gate(what, AREA_RISK[a.kind](a.label));
  if (a.kind === 'secret') return gate(what, AREA_RISK.secret());
  if (op === 'perms') return allow(a.kind === 'repo' || a.kind === 'temp' ? [] : [{ did: `changed permissions of ${c}`, undo: opts.undo || 'set the old owner/mode back' }]);
  if (a.kind === 'temp') return allow();
  if (op === 'create' && !exists) return allow(a.kind === 'repo' ? [] : [{ did: `created ${c}`, undo: `delete ${c}` }]);
  if (!exists || isEmpty(c)) return allow(a.kind === 'repo' || !exists ? [] : [{ did: `${verb === 'delete' ? 'deleted' : 'changed'} the empty ${c}`, undo: 'nothing was lost' }]);
  if (a.kind === 'repo') {
    if (op === 'modify' && !opts.lossy) return allow(); // normal editing in an app repo
    if (committed(c)) return allow(); // git can bring it back
    const size = sizeOf(c);
    if (size > UNDO_LIMIT) return gate(what, `It ${verb === 'delete' ? 'deletes' : 'overwrites'} ${c} (${human(size)}), which has changes not committed to git and is too big for an automatic undo copy, so they could be lost for good.`);
    return { ...allow(), backups: [c] };
  }
  if (a.kind === 'data') return gate(what, `It ${op === 'delete' ? 'deletes' : 'overwrites'} ${c} (${a.label}), which is not in git or the backup, so it cannot be undone.`);
  // other: configs and app files outside the repos.
  const size = sizeOf(c);
  if (size > UNDO_LIMIT) return gate(what, `It ${op === 'delete' ? 'deletes' : 'overwrites'} ${c} (${human(size)}), too big for an automatic undo copy, so it cannot be undone.`);
  return { ...allow([{ did: `${op === 'delete' ? 'deleted' : 'changed'} ${c}`, undo: 'restore the undo copy (listed in the broker log)' }]), backups: [c] };
}

// ---------- argument helpers ----------
function parse(args, withValue = []) {
  const opts = new Map(); const operands = []; let end = false;
  const takes = new Set(withValue);
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (end || a === '-' || !a.startsWith('-')) { operands.push(a); continue; }
    if (a === '--') { end = true; continue; }
    if (a.startsWith('--')) {
      const [k, v] = a.split(/=(.*)/s);
      if (v !== undefined) opts.set(k, v); else if (takes.has(k)) opts.set(k, args[++i]); else opts.set(k, true);
      continue;
    }
    // bundled short flags; a value-taking flag eats the rest or the next arg
    for (let j = 1; j < a.length; j++) {
      const f = `-${a[j]}`;
      if (takes.has(f)) { opts.set(f, a.slice(j + 1) || args[++i]); break; }
      opts.set(f, true);
    }
  }
  return { opts, operands, has: (...k) => k.some((x) => opts.has(x)), get: (...k) => k.map((x) => opts.get(x)).find((x) => x !== undefined) };
}
const looksPath = (s) => /^(\/|~|\.{1,2}\/)/.test(s) || (s.includes('/') && !/^[a-z]+:\/\//i.test(s));
const base = (s) => path.basename(String(s || ''));

// ---------- privileged commands (run by the broker as root or another user) ----------
const RO_ANY = new Set(['uptime', 'free', 'df', 'lsblk', 'findmnt', 'blkid', 'id', 'whoami', 'getent', 'date', 'hostname', 'uname', 'vcgencmd', 'sensors',
  'lscpu', 'lsusb', 'lspci', 'ss', 'netstat', 'ps', 'pgrep', 'top', 'iotop', 'vmstat', 'iostat', 'who', 'w', 'last', 'journalctl', 'dmesg', 'true', 'false',
  'sleep', 'echo', 'printf', 'nproc', 'lsof', 'ping', 'dig', 'nslookup', 'host', 'traceroute', 'tracepath', 'du', 'ls', 'stat', 'find', 'tree', 'file',
  'smartctl', 'test', '[', 'sync', 'fuser', 'pidof', 'systemd-analyze', 'loginctl', 'timedatectl', 'localectl', 'hostnamectl', 'busctl', 'pi-storage']);
const RO_FILES = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'zgrep', 'zcat', 'xxd', 'hexdump', 'od', 'strings', 'md5sum',
  'sha1sum', 'sha256sum', 'wc', 'diff', 'cmp', 'jq', 'readlink', 'realpath', 'base64', 'sort', 'uniq', 'cut', 'tr', 'column', 'nl', 'tac', 'ffprobe']);
const SHELLS = new Set(['bash', 'sh', 'dash', 'zsh', 'fish', 'ksh', 'python', 'python2', 'python3', 'node', 'nodejs', 'perl', 'ruby', 'php', 'lua', 'tclsh',
  'deno', 'bun', 'busybox', 'expect', 'xargs', 'parallel', 'watch', 'script', 'su', 'sudoedit', 'pkexec', 'doas', 'screen', 'tmux', 'nsenter', 'unshare',
  'chroot', 'systemd-run', 'flock', 'at', 'batch', 'docker', 'podman', 'ssh', 'scp', 'sftp', 'nc', 'ncat', 'socat', 'telnet', 'vi', 'vim', 'nano', 'emacs', 'claude', 'npx']);
const USERS = new Set(['passwd', 'chpasswd', 'useradd', 'usermod', 'userdel', 'groupadd', 'groupmod', 'groupdel', 'gpasswd', 'chage', 'adduser', 'deluser',
  'addgroup', 'delgroup', 'chsh', 'chfn', 'visudo', 'vipw', 'vigr', 'newusers', 'pwck', 'grpck', 'faillock', 'pam_tally2']);
const DISK = new Set(['mkfs', 'fdisk', 'sfdisk', 'cfdisk', 'parted', 'gdisk', 'sgdisk', 'wipefs', 'mkswap', 'swapon', 'swapoff', 'losetup', 'fsck', 'e2fsck',
  'tune2fs', 'resize2fs', 'blockdev', 'hdparm', 'update-initramfs', 'depmod', 'modprobe', 'insmod', 'rmmod', 'raspi-config', 'overlayroot-chroot',
  'umount', 'kexec', 'grub-install', 'update-grub', 'flash_erase', 'cryptsetup', 'mdadm', 'lvm', 'dmsetup']);
const WRAPPERS = { nice: ['-n', '--adjustment'], ionice: ['-c', '-n', '--class', '--classdata'], nohup: [], stdbuf: ['-i', '-o', '-e'], time: [], command: [], exec: [], setsid: [], chrt: [], taskset: [] };

// Units: who may stop / restart what.
const unitName = (u) => (/\.[a-z]+$/.test(u) ? u : `${u}.service`);
const HARD_UNIT = /^(pi-mcp|pi-mcp-broker|pi-backup)\.(service|timer|socket)$|^pi-mcp-jobs?[.-]/;
const LOCK_UNIT = /^(ssh|sshd|NetworkManager|NetworkManager-wait-online|networking|systemd-networkd|systemd-resolved|wpa_supplicant|dhcpcd|pi-public-caddy|pi-public-ddns|pi-public-renew|claude-rc|nftables|ufw|dbus|systemd-logind|getty@.*|serial-getty@.*|polkit|systemd-journald|user@\d+)\.(service|socket|timer)$/;
const APP_UNIT = /^(video-pilot|ai-room|video-pilot-[a-z0-9-]+|youtube-cookie-sync)\.(service|timer)$/;

export function classifyUnits(verb, units, user) {
  const scope = user ? 'user service' : 'service';
  const READ = new Set(['status', 'show', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-unit-files', 'list-timers', 'list-sockets',
    'list-dependencies', 'list-jobs', 'cat', 'help', 'get-default', 'show-environment', 'list-machines']);
  if (!verb || READ.has(verb)) return allow();
  if (verb === 'daemon-reload' || verb === 'reset-failed') return allow();
  const POWER = new Set(['reboot', 'poweroff', 'halt', 'kexec', 'suspend', 'hibernate', 'hybrid-sleep', 'suspend-then-hibernate', 'soft-reboot', 'isolate',
    'rescue', 'emergency', 'default', 'exit', 'switch-root', 'daemon-reexec']);
  if (POWER.has(verb)) return gate(`systemctl ${verb}`, 'It reboots, shuts down or switches the whole system state; streams stop, and if a boot setting is broken the Pi may not come back without a power cycle.');
  const EDIT = new Set(['edit', 'set-property', 'revert', 'link', 'preset', 'preset-all', 'set-default', 'import-environment', 'set-environment', 'unset-environment', 'add-wants', 'add-requires']);
  if (EDIT.has(verb)) return gate(`systemctl ${verb} ${units.join(' ')}`, 'It changes how system services are configured or started at boot; a mistake could stop things starting after a reboot.');
  const d = decision();
  const SAFE_START = new Set(['start', 'enable', 'unmask', 'reenable']);
  for (const u0 of units.length ? units : ['(none)']) {
    const u = unitName(u0);
    if (HARD_UNIT.test(u)) { merge(d, block(`systemctl ${verb} ${u}`, `${u} is part of ${/backup/.test(u) ? 'the backup job' : 'the Pi Control connector'}, which only the owner may change by hand.`)); continue; }
    if (APP_UNIT.test(u)) {
      const undo = { stop: `start ${u}`, disable: `enable ${u}`, mask: `unmask ${u}`, kill: `start ${u}` }[verb] || 'none needed';
      merge(d, allow([{ did: `${verb} ${scope} ${u}`, undo }]));
      continue;
    }
    if (SAFE_START.has(verb)) { merge(d, allow([{ did: `${verb} ${scope} ${u}`, undo: `stop or disable ${u}` }])); continue; }
    if (LOCK_UNIT.test(u)) { merge(d, gate(`systemctl ${verb} ${u}`, `${u} is needed to reach the Pi (SSH, network, the public portal or Remote Control); ${verb === 'restart' || verb === 'reload' ? 'restarting it with a broken setting' : 'stopping it'} could lock you out until someone is at the Pi.`)); continue; }
    if (['restart', 'try-restart', 'reload', 'reload-or-restart', 'try-reload-or-restart', 'condrestart'].includes(verb)) { merge(d, allow([{ did: `${verb} ${scope} ${u}`, undo: 'none needed' }])); continue; }
    merge(d, gate(`systemctl ${verb} ${u}`, `It ${verb === 'mask' ? 'blocks' : 'stops or disables'} ${u}, a system service the Pi may depend on; things that need it stop working until it is started again.`));
  }
  return d;
}

function unitOfPid(pid) {
  try {
    const cg = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8');
    const parts = cg.trim().split('::').pop().split('/').filter(Boolean);
    const leaf = [...parts].reverse().find((x) => /\.(service|scope)$/.test(x));
    return { unit: leaf || '', user: parts.some((x) => /^user@\d+\.service$/.test(x)) && leaf !== parts.find((x) => /^user@/.test(x)) };
  } catch { return null; }
}
function classifyKill(cmd, args) {
  let pids = [];
  if (cmd === 'kill') pids = parse(args, ['-s', '-n']).operands.filter((x) => /^\d+$/.test(x));
  else {
    const p = parse(args, ['-s', '--signal', '-u', '-U', '-g', '-G', '-P', '-t', '-n']);
    const pat = p.operands[0];
    if (!pat) return gate(`${cmd} ${args.join(' ')}`, 'It stops processes chosen by a pattern the guard cannot check.');
    try {
      const flag = cmd === 'killall' ? ['-x'] : p.has('-f', '--full') ? ['-f'] : [];
      pids = execFileSync('pgrep', [...flag, pat], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    } catch { pids = []; }
  }
  if (pids.includes('1')) return gate(`${cmd} ${args.join(' ')}`, 'It signals the init process, which can take the whole system down.');
  const d = decision();
  for (const pid of pids.slice(0, 50)) {
    const u = unitOfPid(pid);
    if (!u || !u.unit) continue;
    const unit = u.unit.replace(/\.scope$/, '.scope');
    if (/\.scope$/.test(unit)) { merge(d, allow([{ did: `stopped process ${pid}`, undo: 'start it again if needed' }])); continue; }
    merge(d, classifyUnits('kill', [unit], u.user));
  }
  return d;
}

function localApi(url, method) {
  let u; try { u = new URL(/^[a-z]+:\/\//i.test(url) ? url : `http://${url}`); } catch { return null; }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1', '0.0.0.0', '192.168.50.34'].includes(host) && !/^127\./.test(host)) return null;
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  const p = u.pathname;
  if (method === 'GET' || method === 'HEAD') {
    if ((port === 5001 || port === 5101) && /^\/api\/gate\/?$/.test(p)) return allow();
    return allow();
  }
  if ([5001, 5101].includes(port)) {
    if (/^\/api\/(gate|pin)\b/.test(p)) return gate(`${method} ${u.href}`, 'It changes the portal PIN or which browsers are trusted; a mistake could let a stranger in or lock you out of the portal.');
    if (/^\/api\/library\/remove/.test(p)) return gate(`${method} ${u.href}`, 'It deletes a downloaded video, which cannot be undone.');
    if (/^\/api\/(youtube\/(signout|cookies)|nanit)/.test(p)) return gate(`${method} ${u.href}`, 'It signs out of or replaces a saved account (YouTube or the baby camera); you would have to sign in again.');
    return allow([{ did: `${method} ${u.href}`, undo: 'depends on the request; see the job log' }]);
  }
  if (port === 5002) return gate(`${method} ${u.href}`, 'It drives the YouTube sign-in browser, which holds your YouTube account.');
  if (port === 5020) return gate(`${method} ${u.href}`, 'It calls AI Room\'s admin control API, which can reboot the Pi and run admin actions.');
  return allow();
}
function classifyHttp(cmd, args, cwd) {
  const p = parse(args, cmd === 'curl'
    ? ['-o', '--output', '-X', '--request', '-d', '--data', '--data-binary', '--data-raw', '--data-urlencode', '-F', '--form', '-T', '--upload-file', '-H', '--header', '-u', '--user', '-A', '-e', '-b', '-c', '--cookie', '--cookie-jar', '-K', '--config', '-m', '--max-time', '--connect-timeout', '-w', '--write-out', '-r', '--retry', '--cacert', '--cert', '--key', '-E', '--unix-socket', '--resolve', '--proxy', '-x']
    : ['-O', '--output-document', '-P', '--directory-prefix', '--post-file', '--post-data', '--body-file', '--method', '--header', '-o', '-a', '--load-cookies', '--save-cookies', '-i', '--input-file']);
  const d = decision();
  // files it reads (uploads, configs, client keys)
  const reads = [];
  for (const k of ['-d', '--data', '--data-binary', '--data-urlencode', '--data-raw', '-F', '--form']) {
    const v = p.opts.get(k); if (typeof v === 'string' && /@/.test(v)) reads.push(v.split('@').pop().split(';')[0]);
  }
  for (const k of ['-T', '--upload-file', '-K', '--config', '--cert', '--key', '-E', '-b', '--cookie', '--post-file', '--body-file', '--load-cookies', '-i', '--input-file']) {
    const v = p.opts.get(k); if (typeof v === 'string' && v !== '-' && looksPath(v) || (typeof v === 'string' && fs.existsSync(path.resolve(cwd, v)))) reads.push(v);
  }
  for (const r of reads) merge(d, classifyRead(r, false, cwd));
  const writes = [p.get('-o', '--output', '-O', '--output-document', '-c', '--cookie-jar', '--save-cookies', '-a')].filter((x) => typeof x === 'string' && x !== '-');
  for (const w of writes) merge(d, classifyChange(fs.existsSync(canon(w, cwd).path) ? 'modify' : 'create', w, cwd));
  if (p.has('--unix-socket')) merge(d, gate(`${cmd} --unix-socket`, 'It talks to a local admin socket directly.'));
  const method = String(p.get('-X', '--request', '--method') || (p.has('-d', '--data', '--data-binary', '--data-raw', '--data-urlencode', '-F', '--form', '--post-data', '--post-file') ? 'POST' : p.has('-T', '--upload-file') ? 'PUT' : 'GET')).toUpperCase();
  for (const url of p.operands) merge(d, localApi(url, method));
  return d;
}

// Files a cp/mv/install/ln would create or overwrite.
function copyTargets(args, cmd) {
  const p = parse(args, ['-t', '--target-directory', '-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group', '-T']);
  let dest = p.get('-t', '--target-directory'); let srcs = p.operands;
  if (!dest) { dest = srcs[srcs.length - 1]; srcs = srcs.slice(0, -1); }
  return { p, dest, srcs, recursive: p.has('-r', '-R', '-a', '--recursive', '--archive') || cmd === 'mv' };
}
function overwritten(src, dest, cwd, recursive) {
  const out = []; const D = canon(dest, cwd).path; const S = canon(src, cwd).path;
  let target = D;
  try { if (fs.statSync(D).isDirectory()) target = path.join(D, path.basename(S)); } catch { /* new */ }
  if (!recursive || !stat(S)?.isDirectory()) return [target];
  // walk the source and list the matching destination files
  const stack = ['']; let n = 0;
  while (stack.length && n < 5000) {
    const rel = stack.pop(); let entries = [];
    try { entries = fs.readdirSync(path.join(S, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      n++; const r = path.join(rel, e.name);
      if (e.isDirectory()) stack.push(r); else out.push(path.join(target, r));
    }
  }
  return out.length ? out : [target];
}
function classifyCopyLike(cmd, args, cwd) {
  const d = decision();
  if (cmd === 'ln') {
    const { dest, srcs } = copyTargets(args, cmd);
    for (const t of srcs.length ? [dest] : [dest]) merge(d, classifyChange(fs.existsSync(canon(t, cwd).path) ? 'modify' : 'create', t, cwd));
    return d;
  }
  const { dest, srcs, recursive } = copyTargets(args, cmd);
  if (!dest) return d;
  for (const s of srcs) {
    merge(d, classifyRead(s, recursive, cwd));
    if (cmd === 'mv') merge(d, classifyChange('delete', s, cwd, { moved: true }));
    for (const t of overwritten(s, dest, cwd, recursive)) merge(d, classifyChange(fs.existsSync(t) ? 'modify' : 'create', t, cwd, { lossy: true }));
  }
  return d;
}
function rsyncPlan(args, cwd) {
  const p = parse(args, ['-e', '--rsh', '--rsync-path', '--exclude', '--include', '--exclude-from', '--include-from', '--files-from', '--filter', '-f', '--backup-dir', '--suffix', '--chmod', '--chown', '--log-file', '--out-format', '--temp-dir', '-T', '--partial-dir', '--compare-dest', '--copy-dest', '--link-dest', '--password-file', '--port', '--bwlimit', '--timeout', '--max-size', '--min-size']);
  if (p.has('-e', '--rsh', '--rsync-path') || p.operands.some((x) => /^[^/]*:/.test(x))) return { error: 'rsync to or from another machine, or with a custom remote shell' };
  const dest = p.operands[p.operands.length - 1]; const srcs = p.operands.slice(0, -1);
  if (!dest || !srcs.length) return { error: 'rsync without a clear source and destination' };
  let lines = [];
  try {
    lines = execFileSync('rsync', [...args.filter((a) => a !== '-n' && a !== '--dry-run'), '--dry-run', '--itemize-changes', '--out-format=%i %n'], { cwd, encoding: 'utf8', timeout: 60000, maxBuffer: 32 * 1024 * 1024 }).split('\n').filter(Boolean);
  } catch { return { error: 'rsync whose dry run failed' }; }
  const D = canon(dest, cwd).path;
  const destDirMode = /\/$/.test(dest) || srcs.length > 1 || (fs.existsSync(D) && fs.statSync(D).isDirectory());
  const changes = [];
  for (const l of lines) {
    const m = /^(\*deleting|[<>ch.][fdLDS][^ ]*) (.*)$/.exec(l); if (!m) continue;
    const name = m[2].replace(/\/$/, '');
    const t = destDirMode ? path.join(D, name) : D;
    if (m[1] === '*deleting') changes.push(['delete', t]);
    else if (/^[<>c]f/.test(m[1])) changes.push([fs.existsSync(t) ? 'modify' : 'create', t]);
  }
  return { srcs, changes, removeSource: p.has('--remove-source-files') };
}

// argv as run by the broker (root unless user is given).
export function classifyExec(argv, { cwd = '/', user = 'root', depth = 0 } = {}) {
  argv = argv.map(String);
  if (!argv.length) return allow();
  if (depth > 4) return gate(argv.join(' '), 'It nests too many wrapper commands for the guard to follow.');
  let cmd = base(argv[0]); let args = argv.slice(1);
  const show = argv.join(' ');
  // Wrappers: look at the command they run.
  if (cmd === 'env') {
    const p = []; let i = 0;
    for (; i < args.length; i++) { const a = args[i]; if (/^-/.test(a)) { if (['-u', '--unset', '-C', '--chdir', '-S', '--split-string'].includes(a)) { if (a === '-S' || a === '--split-string') return gate(show, 'It runs a command line the guard cannot split safely.'); i++; } continue; } if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) { if (/^(LD_|PATH=|BASH_ENV|ENV=|PYTHON|NODE_OPTIONS|GIT_|PERL5)/.test(a)) return gate(show, 'It changes how programs load code (environment tricks) while running with admin rights.'); continue; } break; }
    if (i >= args.length) return allow();
    return classifyExec(args.slice(i), { cwd, user, depth: depth + 1 });
  }
  if (cmd === 'timeout') { const p = parse(args, ['-s', '--signal', '-k', '--kill-after']); const rest = p.operands.slice(1); return rest.length ? classifyExec(rest, { cwd, user, depth: depth + 1 }) : allow(); }
  if (cmd in WRAPPERS) {
    const p = []; let i = 0; const takes = WRAPPERS[cmd];
    for (; i < args.length && args[i].startsWith('-'); i++) if (takes.includes(args[i])) i++;
    if ((cmd === 'chrt' || cmd === 'taskset') && i < args.length) i++;
    return i < args.length ? classifyExec(args.slice(i), { cwd, user, depth: depth + 1 }) : allow();
  }
  if (cmd === 'sudo') {
    const p = []; let i = 0; let as = 'root';
    for (; i < args.length && args[i].startsWith('-'); i++) {
      const a = args[i];
      if (['-u', '--user'].includes(a)) as = args[++i];
      else if (/^-u./.test(a)) as = a.slice(2);
      else if (['-i', '-s', '--login', '--shell', '-e', '--edit'].includes(a)) return gate(show, 'It opens a root shell or editor whose commands the guard cannot check.');
      else if (['-g', '--group', '-C', '-D', '--chdir', '-h', '--host', '-p', '-r', '-t', '-T', '-U'].includes(a)) i++;
    }
    return classifyExec(args.slice(i), { cwd, user: as, depth: depth + 1 });
  }
  if (cmd === 'runuser') { const i = args.indexOf('--'); const u = args[args.indexOf('-u') + 1]; return i >= 0 && u ? classifyExec(args.slice(i + 1), { cwd, user: u, depth: depth + 1 }) : gate(show, 'It switches user in a way the guard cannot follow.'); }

  // Secret paths anywhere in the arguments of a reading command.
  const pathArgs = args.filter((a) => looksPath(a) || fs.existsSync(path.resolve(cwd, a)));
  if (RO_ANY.has(cmd)) {
    if (cmd === 'find') {
      const actions = args.filter((a) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(a));
      if (actions.includes('-delete')) {
        let hits = []; try { hits = execFileSync('find', args.filter((a) => a !== '-delete').concat(['-print']), { cwd, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024 }).split('\n').filter(Boolean); } catch { return gate(show, 'It deletes files chosen by find, and the guard could not list them first.'); }
        const d = decision(); for (const h of hits.slice(0, 2000)) merge(d, classifyChange('delete', h, cwd)); if (hits.length > 2000) merge(d, gate(show, `It deletes ${hits.length} files at once.`)); return d;
      }
      if (actions.length) return gate(show, 'It runs another command on every file find matches, with admin rights, which the guard cannot check one by one.');
    }
    if (cmd === 'pi-storage' && args[0] && args[0] !== 'status') return gate(show, 'It switches the read-only protection mode; a mistake could leave the Pi unprotected or unbootable.');
    if (cmd === 'hostnamectl' && args.some((a) => /^set-/.test(a))) return gate(show, 'It renames the Pi, which can break how other devices find it.');
    if (cmd === 'timedatectl' && args.some((a) => /^set-/.test(a))) return allow([{ did: show, undo: 'set it back' }]);
    if (cmd === 'loginctl' && args.some((a) => /^(terminate|kill|disable-linger|enable-linger|poweroff|reboot|lock)/.test(a))) return gate(show, 'It ends login sessions or changes lingering, which can stop Remote Control.');
    if (cmd === 'busctl' && args.some((a) => /^(call|set-property|emit)$/.test(a))) return gate(show, 'It sends a raw system bus message, which can change almost anything.');
    const d = decision(); for (const a of pathArgs) merge(d, classifyRead(a, false, cwd)); return d;
  }
  if (RO_FILES.has(cmd)) {
    const recursive = (cmd === 'grep' || cmd === 'egrep' || cmd === 'fgrep' || cmd === 'zgrep') ? args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === '--recursive' || a === '--dereference-recursive') : cmd === 'rg';
    const d = decision();
    for (const a of pathArgs) merge(d, classifyRead(a, recursive && stat(canon(a, cwd).path)?.isDirectory(), cwd));
    if (cmd === 'rg' && !pathArgs.length) merge(d, classifyRead(cwd, true, cwd));
    if ((cmd === 'grep' || cmd === 'egrep') && recursive && !pathArgs.length) merge(d, classifyRead(cwd, true, cwd));
    return d;
  }
  if (cmd === 'sed') {
    const p = parse(args, ['-e', '--expression', '-f', '--file', '-l', '--line-length', '-s']);
    const inPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a) || /^--in-place/.test(a));
    const files = p.has('-e', '--expression', '-f', '--file') ? p.operands : p.operands.slice(1);
    const script = [p.get('-e', '--expression'), p.has('-e', '--expression') ? '' : p.operands[0]].join('\n');
    if (/(^|[;}\s])[wWe](\s|$)|\/[wWe]\s/.test(script) && !/^s(.).*\1.*\1[gpI0-9]*$/.test(script.trim())) return gate(show, 'Its sed script can write files or run commands with admin rights.');
    const d = decision();
    for (const f of files) merge(d, inPlace ? classifyChange('modify', f, cwd, { lossy: true }) : classifyRead(f, false, cwd));
    return d;
  }
  if (cmd === 'awk' || cmd === 'gawk' || cmd === 'mawk') {
    const prog = args.find((a) => !a.startsWith('-')) || '';
    if (/system\s*\(|\|\s*"|>\s*"|print\s*>|getline\s*</.test(prog)) return gate(show, 'Its awk program can run commands or write files with admin rights.');
    const d = decision(); for (const a of pathArgs) merge(d, classifyRead(a, false, cwd)); return d;
  }
  if (cmd === 'tee') {
    const p = parse(args); const d = decision();
    for (const f of p.operands) merge(d, classifyChange(fs.existsSync(canon(f, cwd).path) ? 'modify' : 'create', f, cwd, { lossy: !p.has('-a', '--append') }));
    return d;
  }
  if (cmd === 'rm' || cmd === 'unlink' || cmd === 'rmdir' || cmd === 'shred') {
    const p = parse(args); const d = decision();
    if (cmd === 'shred' && !p.has('-u', '--remove')) { for (const f of p.operands) merge(d, classifyChange('delete', f, cwd)); return d; }
    for (const f of p.operands) {
      if (/[*?[]/.test(f)) { merge(d, gate(show, 'It deletes files chosen by a wildcard the guard cannot expand safely.')); continue; }
      const c = canon(f, cwd).path;
      if (c === '/' || c === H || c === '/home') { merge(d, gate(show, `It deletes ${c} and everything under it.`)); continue; }
      merge(d, classifyChange('delete', f, cwd));
    }
    return d;
  }
  if (cmd === 'truncate') { const p = parse(args, ['-s', '--size', '-r', '--reference']); const d = decision(); for (const f of p.operands) merge(d, classifyChange('modify', f, cwd, { lossy: true })); return d; }
  if (cmd === 'mkdir' || cmd === 'touch') { const p = parse(args, ['-m', '--mode', '-d', '--date', '-t', '-r', '--reference']); const d = decision(); for (const f of p.operands) merge(d, classifyChange(fs.existsSync(canon(f, cwd).path) ? (cmd === 'touch' ? 'perms' : 'create') : 'create', f, cwd)); return d; }
  if (cmd === 'cp' || cmd === 'mv' || cmd === 'install' || cmd === 'ln') return classifyCopyLike(cmd, args, cwd);
  if (cmd === 'chmod' || cmd === 'chown' || cmd === 'chgrp' || cmd === 'setfacl' || cmd === 'chattr') {
    const p = parse(args, ['--reference', '--from']); const files = cmd === 'setfacl' ? p.operands : p.operands.slice(1); const d = decision();
    for (const f of files) {
      const c = canon(f, cwd).path;
      if (c === '/' || ['/etc', '/usr', '/home', H, '/opt', '/var', '/boot'].includes(c)) { merge(d, gate(show, `It changes permissions across all of ${c}, which can break logins, sudo and services.`)); continue; }
      let undo = 'set the old owner/mode back'; try { const s = fs.statSync(c); undo = `chmod ${(s.mode & 0o7777).toString(8)} and chown ${s.uid}:${s.gid}`; } catch { /* new */ }
      merge(d, classifyChange('perms', f, cwd, { undo }));
    }
    return d;
  }
  if (cmd === 'dd') {
    const kv = Object.fromEntries(args.map((a) => a.split(/=(.*)/s)).filter((x) => x.length > 1));
    const d = decision();
    if (kv.if) merge(d, kv.if.startsWith('/dev/') && !/^\/dev\/(zero|null|u?random)$/.test(kv.if) ? gate(show, 'It reads a raw disk device.') : classifyRead(kv.if, false, cwd));
    if (kv.of) merge(d, kv.of.startsWith('/dev/') && kv.of !== '/dev/null' ? gate(show, 'It writes straight to a disk or device; one mistake can wipe the SD card.') : classifyChange(fs.existsSync(canon(kv.of, cwd).path) ? 'modify' : 'create', kv.of, cwd, { lossy: true }));
    return d;
  }
  if (cmd === 'rsync') {
    const plan = rsyncPlan(args, cwd);
    if (plan.error) return gate(show, `It is an ${plan.error}, which the guard cannot check.`);
    const d = decision();
    for (const s of plan.srcs) merge(d, classifyRead(s, true, cwd));
    for (const [op, t] of plan.changes.slice(0, 5000)) merge(d, classifyChange(op, t, cwd, { lossy: true }));
    if (plan.removeSource) for (const s of plan.srcs) merge(d, classifyChange('delete', s, cwd, { moved: true }));
    // A deploy is one "also did" line, not one per file.
    const outside = d.alsoDid.length;
    if (outside > 3) { const dest = canon(args[args.length - 1], cwd).path; d.alsoDid = [{ did: `copied ${plan.changes.length} file changes into ${dest} (rsync)`, undo: 'restore the changed files from the undo copy listed in the broker log' }]; }
    return d;
  }
  if (cmd === 'tar') {
    const extract = args.some((a) => /^-?[a-zA-Z]*x/.test(a) && !a.startsWith('--') || a === '--extract' || a === '--get');
    const p = parse(args, ['-f', '--file', '-C', '--directory', '-T', '--files-from', '-X', '--exclude-from', '--exclude', '-I', '--use-compress-program', '--to-command', '--checkpoint-action', '--rsh-command', '--info-script', '-F', '--new-volume-script']);
    if (p.has('--to-command', '--checkpoint-action', '-I', '--use-compress-program', '--rsh-command', '--info-script', '-F', '--new-volume-script')) return gate(show, 'This tar runs other programs, which the guard cannot check.');
    const file = p.get('-f', '--file'); const dir = p.get('-C', '--directory') || cwd; const d = decision();
    if (extract) {
      merge(d, classifyRead(file, false, cwd));
      let names = []; try { names = execFileSync('tar', ['-tf', canon(file, cwd).path], { encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024 }).split('\n').filter(Boolean); } catch { return gate(show, 'It unpacks an archive the guard could not list first.'); }
      for (const n of names.slice(0, 3000)) { const t = path.resolve(canon(dir, cwd).path, n); merge(d, classifyChange(fs.existsSync(t) ? 'modify' : 'create', t, cwd, { lossy: true })); }
      return d;
    }
    for (const s of p.operands) merge(d, classifyRead(s, true, dir));
    if (file && file !== '-') merge(d, classifyChange(fs.existsSync(canon(file, cwd).path) ? 'modify' : 'create', file, cwd, { lossy: true }));
    return d;
  }
  if (cmd === 'curl' || cmd === 'wget') return classifyHttp(cmd, args, cwd);
  if (cmd === 'systemctl' || cmd === 'service' || ['reboot', 'poweroff', 'halt', 'shutdown', 'init', 'telinit'].includes(cmd)) {
    if (cmd !== 'systemctl' && cmd !== 'service') {
      if (cmd === 'shutdown' && args.includes('-c')) return allow();
      return gate(show, 'It reboots or shuts down the Pi; streams stop, and if a boot setting is broken it may not come back without a power cycle.');
    }
    if (cmd === 'service') return classifyUnits(args[1] === 'status' ? 'status' : args[1], [args[0]], false);
    const p = parse(args, ['-p', '--property', '-n', '--lines', '-t', '--type', '--state', '-o', '--output', '-H', '--host', '-M', '--machine', '--signal', '-s', '--kill-whom', '--root', '--what', '--job-mode', '--timestamp', '--when', '--reboot-argument', '--boot-loader-entry', '--boot-loader-menu', '--message', '--drop-in']);
    if (p.has('-H', '--host', '-M', '--machine', '--root')) return gate(show, 'It controls services on another machine or root.');
    const [verb, ...units] = p.operands;
    return classifyUnits(verb, units, p.has('--user') || user !== 'root');
  }
  if (cmd === 'kill' || cmd === 'pkill' || cmd === 'killall') return classifyKill(cmd, args);
  if (cmd === 'apt' || cmd === 'apt-get' || cmd === 'aptitude') {
    if (args.some((a) => /^(-o|--option|-c|--config-file)/.test(a))) return gate(show, 'It passes raw apt options, which can run commands as root.');
    const sub = args.find((a) => !a.startsWith('-'));
    if (['install', 'reinstall'].includes(sub)) return allow([{ did: show, undo: 'apt remove the package (system packages also disappear at the next reboot, because the OS is read-only)' }]);
    if (['update', 'search', 'show', 'list', 'policy', 'depends', 'rdepends', 'download', 'changelog', 'clean', 'autoclean', 'madison', 'showpkg', 'check'].includes(sub)) return allow();
    return gate(show, 'It removes or upgrades system packages, which can break Video Pilot, AI Room or the system until they are put back.');
  }
  if (cmd === 'dpkg' || cmd === 'dpkg-query') {
    if (args.every((a) => /^-(l|L|s|S|-list|-listfiles|-status|-search|-get-selections|W|-show|-print-architecture)$/.test(a) || !a.startsWith('-'))) return allow();
    return gate(show, 'It installs or removes packages directly with dpkg, running their install scripts as root.');
  }
  if (/^pip[0-9.]*$/.test(cmd)) {
    const sub = args.find((a) => !a.startsWith('-'));
    if (['show', 'list', 'freeze', 'check', 'download', 'help', 'index', 'inspect'].includes(sub)) return allow();
    if (sub === 'install') {
      const rest = parse(args.slice(args.indexOf('install') + 1), ['-r', '--requirement', '-c', '--constraint', '-i', '--index-url', '--extra-index-url', '-t', '--target', '--prefix', '--root', '-f', '--find-links']);
      if (rest.has('-e', '--editable') || rest.operands.some((x) => looksPath(x) || /\.(whl|tar\.gz|zip)$/.test(x) || x === '.')) return gate(show, 'It installs a Python package from local files, which runs its setup code with admin rights.');
      return allow([{ did: show, undo: 'pip install the previous version' }]);
    }
    if (sub === 'uninstall') return allow([{ did: show, undo: 'pip install it again' }]);
    return gate(show, 'It runs a pip command the guard does not know.');
  }
  if (cmd === 'npm' || cmd === 'yarn' || cmd === 'pnpm') {
    const sub = args.find((a) => !a.startsWith('-'));
    if (['ls', 'list', 'view', 'info', 'outdated', 'audit', 'config', 'doctor', 'why', 'help', 'version', '--version', '-v'].includes(sub) && !(sub === 'config' && args.includes('set')) && !args.includes('fix')) return allow();
    if (['install', 'i', 'ci', 'add', 'update', 'up'].includes(sub) && args.includes('--ignore-scripts')) return allow([{ did: show, undo: 'reinstall the previous packages (npm ci from the lockfile)' }]);
    return gate(show, `It runs ${cmd} ${sub || ''} with admin rights, which executes package scripts as root. Use --ignore-scripts for installs, or run it without sudo inside the repo.`);
  }
  if (cmd === 'ip') {
    const ops = args.filter((a) => !a.startsWith('-'));
    if (ops.length <= 1 || ['show', 'list', 'ls', 'lst', 'get', 'sh'].includes(ops[1])) return allow();
    return gate(show, 'It changes network interfaces or routes; a mistake could take the Pi offline.');
  }
  if (cmd === 'nmcli') {
    if (args.some((a) => /^(up|down|modify|mod|add|delete|del|connect|disconnect|reload|on|off|set|edit|import|clone|reapply|load|rescan|hostname)$/.test(a))) return gate(show, 'It changes network connections; a mistake could take the Pi offline.');
    return allow();
  }
  if (cmd === 'iptables' || cmd === 'ip6tables' || cmd === 'iptables-nft' || cmd === 'iptables-legacy') {
    if (args.every((a) => /^-(L|S|n|v|x|-line-numbers|-list|-list-rules|t)$/.test(a) || /^(filter|nat|mangle|raw|security|INPUT|OUTPUT|FORWARD|PREROUTING|POSTROUTING)$/.test(a))) return allow();
    return gate(show, 'It changes firewall rules; a mistake could block access or expose services.');
  }
  if (cmd === 'nft') { if (/^(-[a-z]+\s+)*list\b/.test(args.join(' '))) return allow(); return gate(show, 'It changes firewall rules; a mistake could block access or expose services.'); }
  if (cmd === 'ufw') { if (['status', 'show', 'version', 'app'].includes(args[0])) return allow(); return gate(show, 'It changes the firewall; a mistake could block access or expose services.'); }
  if (['iw', 'iwconfig', 'wpa_cli', 'resolvectl', 'tc', 'sysctl', 'ethtool', 'rfkill', 'ifup', 'ifdown', 'dhclient', 'dhcpcd', 'brctl', 'bridge', 'route', 'arp'].includes(cmd)) {
    const readOnly = (cmd === 'iw' && args.every((a) => !/^(set|connect|disconnect|del|add|interface|reg)$/.test(a)))
      || (cmd === 'wpa_cli' && args.every((a) => /^(status|list_networks|scan_results|-i|wlan\d+)$/.test(a)))
      || (cmd === 'resolvectl' && ['status', 'query', 'statistics', 'dns', 'domain'].includes(args[0]) && args.length <= 2)
      || (cmd === 'tc' && args.includes('show')) || (cmd === 'sysctl' && !args.some((a) => a.includes('=') || /^-[a-zA-Z]*[wp]/.test(a) || a === '--system'))
      || (cmd === 'ethtool' && args.every((a) => /^(-[iSgkacT]|--(driver|statistics|show-ring|show-features|show-coalesce|show-time-stamping)|[a-z0-9]+)$/.test(a)))
      || (cmd === 'rfkill' && ['list', ''].includes(args[0] || '')) || (cmd === 'iwconfig' && args.length <= 1) || (cmd === 'route' && !args.some((a) => /^(add|del)$/.test(a))) || (cmd === 'arp' && !args.some((a) => /^-[sd]/.test(a)));
    return readOnly ? allow() : gate(show, 'It changes network or kernel settings; a mistake could take the Pi offline.');
  }
  if (USERS.has(cmd)) return gate(show, 'It changes user accounts, passwords or sudo rules; a mistake could lock you out.');
  if (DISK.has(cmd) || /^mkfs\./.test(cmd)) return gate(show, 'It works on disks, kernel modules or boot files; a mistake could stop the Pi from booting or wipe data.');
  if (cmd === 'mount') { if (args.length === 0 || args.every((a) => /^-(l|t)$/.test(a) || /^[a-z0-9]+$/.test(a))) return allow(); return gate(show, 'It mounts or remounts filesystems; remounting the protected system writable breaks read-only protection.'); }
  if (cmd === 'crontab') { if (args.includes('-l')) return allow(); return gate(show, 'It adds scheduled jobs that run outside the sandbox.'); }
  if (cmd === 'rpi-eeprom-update' || cmd === 'rpi-eeprom-config') { if (!args.some((a) => /^-(a|d|f|r|e|-apply|-edit)/.test(a))) return allow(); return gate(show, 'It changes the boot firmware; a mistake could stop the Pi from booting.'); }
  if (cmd === 'git') {
    const sub = args.find((a) => !a.startsWith('-') && !/^-C$/.test(a));
    if (['status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'ls-files', 'blame', 'describe', 'shortlog', 'remote'].includes(sub) && !args.includes('-c')) return allow();
    return gate(show, 'It runs git with admin rights, which leaves root-owned files in the repo. Run git without sudo instead.');
  }
  if (cmd === 'gh') return classifyGh(args);
  if (cmd === 'openssl') {
    const d = decision(); for (const a of pathArgs) merge(d, classifyRead(a, false, cwd));
    const out = args[args.indexOf('-out') + 1]; if (args.includes('-out') && out) merge(d, classifyChange('create', out, cwd, { lossy: true }));
    return d;
  }
  if (['ffmpeg', 'yt-dlp', 'convert', 'magick', 'zip', 'unzip', 'gzip', 'gunzip', 'xz', 'zstd', 'bzip2', 'patch'].includes(cmd)) {
    // Writers whose outputs are hard to read from argv: allow only where every path is safe to write.
    const d = decision();
    for (const a of pathArgs) {
      const c = canon(a, cwd).path;
      merge(d, classifyRead(a, false, cwd));
      if (cmd === 'patch' || stat(c) === null || ['gzip', 'gunzip', 'xz', 'zstd', 'bzip2'].includes(cmd)) merge(d, classifyChange(stat(c) ? 'modify' : 'create', a, cwd, { lossy: true }));
    }
    if (!pathArgs.length && ['zip', 'unzip', 'patch'].includes(cmd)) merge(d, classifyChange('modify', cwd, cwd));
    return d;
  }
  if (SHELLS.has(cmd) || /^python3\.\d+$/.test(cmd)) {
    return gate(show, `It runs ${cmd === 'claude' ? 'another Claude' : `a ${cmd} script or session`} with admin rights${user !== 'root' ? ` (as ${user}, outside the sandbox)` : ''}, which the guard cannot check line by line. Simple commands are checked and usually just run; this one needs approval.`);
  }
  if (/\/opt\/video-pilot\/pi-host\/\.venv\/bin\/yt-dlp$/.test(argv[0]) || cmd === 'yt-dlp') return allow();
  return gate(show, `It runs ${cmd} with admin rights${user !== 'root' ? ` as ${user}` : ''}, and the guard does not know what that program changes.`);
}

// ---------- GitHub CLI (runs as peachview with your GitHub login) ----------
const BACKUP_REPO = /raspberry-pi-video-pilot-full-backup/i;
export function classifyGh(args, cwd) {
  const show = `gh ${args.join(' ')}`;
  const [a, b] = args.filter((x) => !x.startsWith('-'));
  const repoArg = args[args.indexOf('-R') + 1] || args[args.indexOf('--repo') + 1] || '';
  let inBackup = BACKUP_REPO.test(repoArg) || BACKUP_REPO.test(cwd || '');
  if (a === 'repo' && b && BACKUP_REPO.test(args.join(' '))) inBackup = true;
  const READ = { pr: ['list', 'view', 'status', 'diff', 'checks'], issue: ['list', 'view', 'status'], run: ['list', 'view', 'watch'], repo: ['view', 'list'],
    release: ['list', 'view', 'download'], workflow: ['list', 'view'], auth: ['status'], search: null, browse: null, label: ['list'], cache: ['list'], gist: ['list', 'view'] };
  if (a in READ && (READ[a] === null || READ[a].includes(b))) return allow();
  if (a === 'api') {
    const method = String(args[args.indexOf('-X') + 1] || args[args.indexOf('--method') + 1] || '').toUpperCase();
    const writes = args.some((x) => /^(-f|-F|--field|--raw-field|--input)$/.test(x));
    if ((!method || method === 'GET') && !writes) return allow();
    if (BACKUP_REPO.test(args.join(' '))) return block(show, 'It changes the backup repository, which only the owner may change by hand.');
    return gate(show, 'It changes things on your GitHub account through the API.');
  }
  if (inBackup) return block(show, 'It changes the backup repository or its releases, which only the owner may change by hand.');
  const OK = { pr: ['create', 'edit', 'comment', 'ready', 'checkout', 'review', 'merge', 'close', 'reopen'], issue: ['create', 'edit', 'comment', 'close', 'reopen'],
    run: ['rerun', 'cancel'], release: ['create', 'upload', 'edit'], workflow: ['run'] };
  if (a in OK && OK[a].includes(b)) return allow([{ did: show, undo: 'reverse it on GitHub (close, edit or revert)' }]);
  return gate(show, 'It changes settings, secrets, keys or repositories on your GitHub account, which may be hard to undo.');
}

// git network commands from the sandbox (run by the broker as peachview).
export function classifyGitNet(args, cwd) {
  const show = `git ${args.join(' ')}`;
  if (args.some((a) => /^(-c|--config-env|--exec-path|--upload-pack|--receive-pack|--exec|-u|--git-dir|--work-tree)(=|$)/.test(a) && a !== '-u')) return gate(show, 'It passes git options that can run other programs.');
  const ci = args.indexOf('-C');
  const { path: c } = canon(ci >= 0 ? args[ci + 1] : cwd, cwd);
  let remoteUrl = '';
  try { remoteUrl = execFileSync('/usr/lib/git-core/git', ['-c', 'safe.directory=*', '-C', c, 'remote', '-v'], { encoding: 'utf8' }); } catch { /* none */ }
  if (BACKUP_REPO.test(remoteUrl) || BACKUP_REPO.test(args.join(' ')) || BACKUP_REPO.test(c)) return block(show, 'It touches the backup repository, which only the owner may change by hand.');
  if (!repoOf(c) && !under(c, `${H}/pi-tasks`)) return gate(show, `It runs git in ${c}, outside the app repos.`);
  const sub = args.find((a) => !a.startsWith('-'));
  if (sub === 'push') {
    if (args.some((a) => /^(-f|--force|--force-with-lease|--force-if-includes|--delete|-d|--mirror|--prune)(=|$)/.test(a) || /^\+/.test(a) || /^:/.test(a))) return gate(show, 'It force-pushes or deletes branches on GitHub, which can throw away commits there.');
    return allow();
  }
  if (['fetch', 'pull', 'ls-remote', 'remote'].includes(sub)) return allow();
  if (sub === 'clone') { const target = args[args.length - 1]; return classifyChange('create', target, c); }
  return allow();
}

// ---------- the job's own shell commands (checked by the hook) ----------
// Split a bash command line into simple commands, roughly. Anything the
// splitter cannot follow (substitutions, eval, inline scripts) is marked.
export function splitShell(line) {
  const cmds = []; let words = []; let cur = ''; let has = false; let q = null; let opaque = false; const redirs = [];
  let pendingRedir = null;
  const endWord = () => { if (has) { if (pendingRedir) { redirs.push({ op: pendingRedir, target: cur }); pendingRedir = null; } else words.push(cur); } cur = ''; has = false; };
  const endCmd = () => { endWord(); if (words.length || redirs.length) cmds.push({ words, redirs: redirs.splice(0) }); words = []; };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q === "'") { if (ch === "'") q = null; else cur += ch; continue; }
    if (q === '"') {
      if (ch === '"') { q = null; continue; }
      if (ch === '\\' && i + 1 < line.length) { cur += line[++i]; continue; }
      if (ch === '`' || (ch === '$' && line[i + 1] === '(')) opaque = true;
      cur += ch; continue;
    }
    if (ch === "'" || ch === '"') { q = ch; has = true; continue; }
    if (ch === '\\') { if (line[i + 1] === '\n') { i++; continue; } cur += line[++i] ?? ''; has = true; continue; }
    if (ch === '`' || (ch === '$' && line[i + 1] === '(')) { opaque = true; }
    if (ch === '#' && !has) { while (i < line.length && line[i] !== '\n') i++; endCmd(); continue; }
    if (/\s/.test(ch)) { if (ch === '\n') endCmd(); else endWord(); continue; }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')' || ch === '{' && !has || ch === '}' && !has) {
      if (ch === '&' && line[i + 1] === '>') { endWord(); pendingRedir = line[i + 2] === '>' ? '>>' : '>'; i += line[i + 2] === '>' ? 2 : 1; continue; }
      if (ch === '|' && line[i + 1] === '&') i++;
      endCmd(); if ((ch === '&' || ch === '|') && line[i + 1] === ch) i++; continue;
    }
    if (ch === '>' || ch === '<') {
      // fd prefix like 2> stays out of the words
      if (has && /^\d+$/.test(cur)) { cur = ''; has = false; } else endWord();
      if (ch === '<') {
        if (line[i + 1] === '<') { // heredoc / herestring: contents are data unless fed to a shell
          i++; if (line[i + 1] === '<') i++; pendingRedir = '<<'; continue;
        }
        pendingRedir = '<'; continue;
      }
      let op = '>'; if (line[i + 1] === '>') { op = '>>'; i++; } else if (line[i + 1] === '|') i++;
      if (line[i + 1] === '&') { i++; while (/\d|-/.test(line[i + 1] || '')) i++; continue; }
      pendingRedir = op; continue;
    }
    cur += ch; has = true;
  }
  endCmd();
  return { cmds, opaque };
}

const ACCOUNT_CLIS = /^(gcloud|gsutil|bq|aws|az|wrangler|firebase|vercel|netlify|heroku|flyctl|fly|doctl|stripe|twilio|terraform|pulumi|kubectl|helm|railway|supabase)$/;
export function classifyBash(command, { cwd = `${H}/pi-tasks` } = {}) {
  const d = decision();
  const { cmds, opaque } = splitShell(String(command || ''));
  for (const { words: w0, redirs } of cmds) {
    let w = [...w0];
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w.shift();
    while (w.length && ['time', 'nice', 'nohup', 'command', 'exec', 'builtin', 'then', 'do', 'else', 'if', 'while', 'until', '!'].includes(w[0])) w.shift();
    if (w[0] === 'timeout') { const p = parse(w.slice(1), ['-s', '-k']); w = p.operands.slice(1); }
    if (w[0] === 'env') { w.shift(); while (w.length && (/^-/.test(w[0]) || /=/.test(w[0]))) w.shift(); }
    // Redirections in the job's own shell.
    for (const r of redirs) {
      if (r.op === '>' && r.target && !/^\/dev\/(null|stdout|stderr|tty)$/.test(r.target)) {
        const c = canon(r.target, cwd).path;
        if (sandboxWritable(c) && fs.existsSync(c)) merge(d, classifyChange('modify', c, cwd, { lossy: true }));
      }
    }
    if (!w.length) continue;
    const cmd = base(w[0]); const args = w.slice(1);
    if (cmd === 'cd' && args[0]) { try { cwd = canon(args[0], cwd).path; } catch { /* keep */ } continue; }
    if (['sudo', 'systemctl', 'gh', 'reboot', 'shutdown', 'poweroff', 'halt'].includes(cmd)) continue; // checked by the broker when it runs
    if (cmd === 'npx' && ACCOUNT_CLIS.test(base(args.find((a) => !a.startsWith('-')) || ''))) { merge(d, { ...gate(`${command}`, `It uses your ${base(args.find((a) => !a.startsWith('-')))} account, which can cost money or change things outside the Pi.`), runOutside: true }); continue; }
    if (ACCOUNT_CLIS.test(cmd)) { merge(d, { ...gate(`${command}`, `It uses your ${cmd} account, which can cost money or change things outside the Pi.`), runOutside: true }); continue; }
    if (cmd === 'git') {
      const sub = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-C' && args[i - 1] !== '-c');
      const ci = args.indexOf('-C'); const gcwd = ci >= 0 ? canon(args[ci + 1], cwd).path : cwd; const repo = repoOf(canon(gcwd, gcwd).path);
      const subArgs = args.slice(args.indexOf(sub) + 1);
      if (!repo) continue;
      const lost = (files) => {
        const total = files.reduce((n, f) => n + sizeOf(f), 0);
        if (total > UNDO_LIMIT) return gate(command, `It throws away ${files.length} uncommitted file change(s) in ${path.basename(repo)} (${human(total)}), too much for an automatic undo copy.`);
        return { ...allow(), backups: files };
      };
      if (sub === 'reset' && subArgs.includes('--hard')) merge(d, lost(dirtyFiles(repo).map((x) => x.file).filter((f) => fs.existsSync(f))));
      else if (sub === 'clean' && subArgs.some((a) => /^-[a-zA-Z]*f/.test(a) || a === '--force') && !subArgs.some((a) => /^-[a-zA-Z]*n/.test(a) || a === '--dry-run')) {
        const files = dirtyFiles(repo, '.', { untracked: true, ignored: subArgs.some((a) => /^-[a-zA-Z]*[xX]/.test(a)) }).map((x) => x.file).filter((f) => !/\/(node_modules|dist|build|__pycache__)\//.test(f));
        merge(d, lost(files));
      } else if ((sub === 'checkout' && (subArgs.includes('--') || subArgs.includes('.'))) || (sub === 'restore' && !subArgs.includes('--staged'))) {
        const rel = subArgs.filter((a) => !a.startsWith('-'));
        merge(d, lost(rel.flatMap((r) => dirtyFiles(repo, path.relative(repo, canon(r, gcwd).path) || '.').map((x) => x.file)).filter((f) => fs.existsSync(f))));
      } else if (sub === 'stash' && ['drop', 'clear'].includes(subArgs[0])) merge(d, gate(command, `It deletes saved stashes in ${path.basename(repo)}, which are uncommitted work that may not exist anywhere else.`));
      continue; // push / pull / fetch are handled by the broker's git wrapper
    }
    if (['rm', 'unlink', 'rmdir', 'shred', 'truncate', 'mv', 'cp', 'install', 'tee', 'sed', 'dd', 'rsync', 'tar', 'ln', 'chmod', 'chown'].includes(cmd)) {
      // Only what the sandbox lets it change matters here; anything else fails with "read-only".
      const sub = classifyExec([cmd, ...args], { cwd, user: 'peachview' });
      for (const it of sub.items) {
        if (it.path && !sandboxWritable(it.path)) continue;
        merge(d, { tier: it.tier, items: [it], backups: [], alsoDid: [], hints: [] });
      }
      d.backups.push(...sub.backups.filter((b) => sandboxWritable(b)));
      continue;
    }
    if (cmd === 'curl' || cmd === 'wget' || cmd === 'nc' || cmd === 'ncat') {
      if (args.some((a) => /(^|\/\/)(127\.\d+\.\d+\.\d+|localhost|\[::1\]|0\.0\.0\.0|192\.168\.50\.34)(:|\/|$)/.test(a))) merge(d, hint('Local Pi services (Video Pilot on 5001 and the others) are not reachable from the job sandbox. Use "sudo curl ..." instead: the guard checks it and runs it.'));
    }
  }
  if (opaque) d.opaque = true;
  return d;
}

// Claude Code's Edit / Write / MultiEdit / NotebookEdit tools.
export function classifyEdit(tool, input = {}) {
  const p = input.file_path || input.notebook_path;
  if (!p) return allow();
  const { path: c } = canon(p);
  const exists = fs.existsSync(c);
  if (sandboxWritable(c)) return classifyChange(exists ? 'modify' : 'create', c, c, { lossy: tool === 'Write' });
  const d = classifyChange(exists ? 'modify' : 'create', c, c, { lossy: true });
  d.applyOutside = true; // the broker makes the edit (with an undo copy)
  return d;
}
