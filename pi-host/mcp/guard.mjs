#!/usr/bin/env node
// PreToolUse guardrail for Claude Code jobs started through Pi Control.
// Second line of defense after the allowlist in job-settings.json: refuses
// anything that touches SSH, firewall/router/Caddy/portal sign-in, this
// connector, users and passwords, read-only mode, backups or secrets.
// Exit code 2 blocks the call and shows Claude the reason.
import fs from 'node:fs';

const RULES = [
  // [reason, regex tested against the command or path]
  ['find with -exec or -delete', /\bfind\b[^|;&]*\s-(exec|execdir|delete|ok|okdir|fprint)\b/i],
  ['disk or filesystem tools', /\b(mkfs|fdisk|parted|wipefs|sfdisk)\b|\bdd\s+[^|;&]*of=/i],
  ['SSH settings', /\/etc\/ssh|\bsshd\b|authorized_keys|\.ssh\//i],
  ['firewall or network settings', /\b(iptables|ip6tables|nft|ufw|firewall-cmd|nmcli|netplan)\b|NetworkManager|\/etc\/network|\bip\s+(link|addr|address|route|rule)\s+(add|del|delete|set|change|replace|flush)\b/i],
  ['the public web front (Caddy, DuckDNS, certificates)', /\/opt\/pi-public|Caddyfile|duckdns|privkey|fullchain|pi-public-(caddy|ddns|renew)/i],
  ['portal sign-in (PIN and trusted browsers)', /pin-lock\.json|device-gate\.json|\/api\/gate\b|PinLock/i],
  ['this Pi Control connector', /pi-mcp|pi-tasks\/\.run|\/opt\/pi-mcp/i],
  ['sudo rules', /sudoers|\bvisudo\b/i],
  ['user accounts and passwords', /\b(passwd|chpasswd|useradd|usermod|userdel|groupadd|groupmod|groupdel|gpasswd|adduser|deluser|chage)\b|\/etc\/shadow|\/etc\/gshadow/i],
  ['read-only protection', /pi-storage\s+(maintenance|protect)|overlayroot|\/boot\/firmware|cmdline\.txt|remount|\/media\/root-r[ow]/i],
  ['backups', /raspberry-pi-video-pilot-full-backup|pi-backup|\.config\/pi-backup|gh\s+release\s+delete|\/srv\/pi-data\/[^ ]*backup/i],
  ['secrets', /\.credentials\.json|\.claude\.json|\/opt\/pi-control\/key|\/etc\/video-pilot\.env|\/etc\/ai-room|nanit\.json|youtube-cookies|\.sms-pass|\.sms\.conf|\bid_(rsa|ed25519|ecdsa)\b|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|\/proc\/[^ ]*\/environ|(^|[;&|]\s*)(env|printenv|set)(\s*$|\s*[|;&])|\bdeclare\s+-p\b|\bexport\s+-p\b/i],
  ['Claude Code settings', /\.claude\/settings|\.claude\/hooks|managed-settings/i],
  ['starting another Claude', /(^|[;&|(]\s*|\bsudo\s+|\bexec\s+)(\S*\/)?claude(\s|$)/],
  ['power and boot', /\b(reboot|poweroff|shutdown|halt)\b|systemctl\s+(--user\s+)?(reboot|poweroff|halt|kexec|suspend|hibernate)/i],
  ['scheduled jobs and system units', /\bcrontab\b|\/etc\/cron|\/etc\/systemd|\.config\/systemd|systemctl\s+(--user\s+)?(edit|mask|disable|enable|daemon-reload|set-property|link|revert)\b/i],
  ['uploading files with curl or wget', /\bcurl\b[^|;&]*(\s-d\s*@|--data(-binary|-raw|-urlencode)?[ =]@|\s-T\s|--upload-file|\s-F\s*\S*@)|\bwget\b[^|;&]*--post-file/i],
];

let input = '';
try { input = fs.readFileSync(0, 'utf8'); } catch { process.exit(0); }
let data;
try { data = JSON.parse(input); } catch { process.exit(0); }
const tool = data.tool_name || '';
const ti = data.tool_input || {};
const subjects = [];
if (tool === 'Bash') subjects.push(String(ti.command || ''));
for (const k of ['file_path', 'path', 'notebook_path']) if (ti[k]) subjects.push(String(ti[k]));
if (tool === 'Glob' || tool === 'Grep') subjects.push(String(ti.pattern || ''), String(ti.glob || ''));

// Looking is fine for some areas (status, logs, reading non-secret files);
// changing them is not. Read-only means one simple command, no pipes,
// redirects, chaining or substitutions.
const cmd = String(ti.command || '');
const readOnlyBash = tool === 'Bash' && !/[>|;&`$()]/.test(cmd)
  && /^\s*(sudo\s+)?(cat|head|tail|ls|stat|grep|wc|journalctl|systemctl\s+(--user\s+)?(status|show|is-active|is-enabled|is-failed|list-timers|list-units|cat)|git\s+(-C\s+\S+\s+)?(status|log|diff|show))\b/.test(cmd);
const readTool = tool === 'Read' || tool === 'Glob' || tool === 'Grep';
const READ_OK = new Set(['the public web front (Caddy, DuckDNS, certificates)', 'read-only protection', 'backups', 'this Pi Control connector', 'SSH settings']);
const SECRET_PATH = /duckdns\.env|privkey|certs\/|passphrase|\/opt\/pi-mcp\/(secrets|state)|pi-tasks\/\.run|authorized_keys|\.ssh\/|ssh_host_|\.config\/pi-backup/i;

// Recursive or forced rm on anything outside /tmp or the job notes folder.
function dangerousRm(command) {
  for (const seg of command.split(/[;&|\n]+/)) {
    const w = seg.trim().split(/\s+/).filter(Boolean);
    while (w.length && /^(sudo|nice|nohup|command|exec|time|-\S+)$/.test(w[0])) w.shift();
    if (!w.length || !/(^|\/)rm$/.test(w[0])) continue;
    const flags = w.slice(1).filter((x) => x.startsWith('-'));
    const targets = w.slice(1).filter((x) => !x.startsWith('-'));
    if (!flags.some((f) => /^-[a-zA-Z]*[rRf]/.test(f) || /^--(recursive|force|no-preserve-root)$/.test(f))) continue;
    if (targets.some((x) => !/^(\/tmp\/|~\/pi-tasks\/notes\/|\/home\/peachview\/pi-tasks\/notes\/)[^.]/.test(x))
      && targets.some((x) => /^(\/|~|\$HOME|\.\.|\*)/.test(x) || x === '.')) return true;
  }
  return false;
}
if (tool === 'Bash' && dangerousRm(String(ti.command || ''))) {
  RULES.unshift(['deleting system files', /[\s\S]/]);
}

for (const s of subjects) {
  for (const [reason, re] of RULES) {
    if (!re.test(s)) continue;
    if ((readOnlyBash || readTool) && READ_OK.has(reason) && !SECRET_PATH.test(s)) continue;
    const msg = `BLOCKED by the Pi guardrail: this touches ${reason}, which jobs started from the Claude app may not do. Do not try another way around it. Stop and tell the owner exactly what you wanted to do and why, so they can approve it and do it themselves.`;
    try {
      const job = process.env.PI_MCP_JOB;
      if (/^\d+$/.test(job || '')) fs.appendFileSync(`/home/peachview/pi-tasks/.run/${job}.blocked`, `${tool} (${reason}): ${s.replace(/\s+/g, ' ').slice(0, 160)}\n`);
    } catch { /* logging is best effort */ }
    process.stderr.write(msg);
    process.exit(2);
  }
}
process.exit(0);
