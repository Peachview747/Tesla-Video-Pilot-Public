#!/usr/bin/env node
// Pi Control broker (runs as root). The only part of Pi Control with power:
//  - starts Claude Code jobs in their own systemd unit (time limit, memory
//    limit, no new privileges) and keeps them off the Pi's local service ports;
//  - answers the job's guard hook (allow / approval needed / blocked) using
//    policy.mjs, makes undo copies, and applies edits outside the sandbox;
//  - runs the job's sudo / systemctl / gh / git-push commands after checking them;
//  - keeps the approvals. They can be answered only from the owner page
//    (behind the portal gate and PIN, plus the approval code) or from root
//    on the Pi (sudo pi-mcp approve N). Nothing on the MCP side can approve.
import net from 'node:net';
import http from 'node:http';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import * as P from './policy.mjs';

const RUN = '/run/pi-mcp';
const DIR = process.env.PI_MCP_BROKER_DIR || '/opt/pi-mcp/broker';
const UNDO = '/srv/pi-data/pi-mcp-undo';
const APP = '/opt/pi-mcp/app';
const APPROVAL_TTL = 15 * 60 * 1000;
const MAX_CODE_FAILS = 5;
const ids = { peachview: 1000, piMcp: Number(execFileSync('id', ['-u', 'pi-mcp'], { encoding: 'utf8' }).trim()), nogroup: 65534 };

fs.mkdirSync(path.join(DIR, 'logs'), { recursive: true, mode: 0o750 });
fs.mkdirSync(UNDO, { recursive: true, mode: 0o700 });
fs.mkdirSync(`${RUN}/public`, { recursive: true, mode: 0o755 });
fs.chmodSync(RUN, 0o755); fs.chmodSync(`${RUN}/public`, 0o755);
fs.chownSync(DIR, 0, ids.piMcp); fs.chmodSync(DIR, 0o750);
fs.chownSync(path.join(DIR, 'logs'), 0, ids.piMcp); fs.chmodSync(path.join(DIR, 'logs'), 0o750);

// ---------- small helpers ----------
const now = () => Date.now();
const sha = (s) => crypto.createHash('sha256').update(typeof s === 'string' ? s : JSON.stringify(s)).digest('hex');
function readJson(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } }
function writeJson(f, v, mode = 0o640) {
  const t = `${f}.tmp`; fs.writeFileSync(t, JSON.stringify(v, null, 1), { mode }); fs.chownSync(t, 0, ids.piMcp); fs.chmodSync(t, mode); fs.renameSync(t, f);
}
function rotateAppend(file, line) {
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 2 * 1024 * 1024) {
      for (let i = 4; i >= 1; i--) if (fs.existsSync(`${file}.${i}`)) fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`);
      fs.renameSync(file, `${file}.1`);
    }
    fs.appendFileSync(file, `${line}\n`, { mode: 0o640 });
    fs.chownSync(file, 0, ids.piMcp);
  } catch (e) { console.error('log', e.message); }
}
const redact = (t) => String(t ?? '').replace(/sk-ant-[A-Za-z0-9_-]{10,}/g, '[secret removed]').replace(/\b(gh[opusr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[secret removed]')
  .replace(/((?:token|secret|password|passphrase|api[_-]?key)["']?\s*[=:]\s*["']?)[^\s"',;]{6,}/gi, '$1[secret removed]');
const log = (entry) => rotateAppend(path.join(DIR, 'logs', 'broker.log'), JSON.stringify({ t: new Date().toISOString(), ...entry }, (k, v) => (typeof v === 'string' ? redact(v).slice(0, 2000) : v)));
const shq = (a) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, "'\\''")}'`);

// ---------- approvals ----------
const AFILE = path.join(DIR, 'approvals.json');
let A = readJson(AFILE, { nextId: 1, list: [] });
function saveApprovals() {
  A.list = A.list.slice(-300);
  writeJson(AFILE, A, 0o640);
  // A details-free notice for the portal's spoken alerts.
  const pending = A.list.filter((a) => a.status === 'pending').map((a) => ({ id: a.id, task: a.task, summary: a.items[0]?.consequence?.slice(0, 160) || '' }));
  const t = `${RUN}/public/approvals.json.tmp`; fs.writeFileSync(t, JSON.stringify({ pending }), { mode: 0o644 }); fs.chmodSync(t, 0o644); fs.renameSync(t, `${RUN}/public/approvals.json`);
}
function sweep() {
  let changed = false; const t = now();
  for (const a of A.list) {
    if (a.status === 'pending' && t - a.created > APPROVAL_TTL) { a.status = 'expired'; a.endedAt = t; changed = true; log({ ev: 'approval-expired', id: a.id, task: a.task, was: 'pending' }); }
    if (a.status === 'approved' && t - a.decidedAt > APPROVAL_TTL) { a.status = a.items.every((i) => i.used) ? 'used' : 'expired'; a.endedAt = t; changed = true; log({ ev: 'approval-expired', id: a.id, task: a.task, was: 'approved' }); }
  }
  if (changed) saveApprovals();
}
setInterval(sweep, 20000).unref();
function useApproval(task, hash) {
  sweep();
  for (const a of A.list) {
    if (a.status !== 'approved' || a.task !== task) continue;
    const it = a.items.find((i) => i.hash === hash && !i.used);
    if (!it) continue;
    it.used = true; it.usedAt = now();
    if (a.items.every((i) => i.used)) a.status = 'used';
    saveApprovals();
    log({ ev: 'approval-used', id: a.id, task, what: it.display });
    return a;
  }
  return null;
}
function holdForApproval(task, hash, display, consequence, jobSays, kind) {
  sweep();
  // Already waiting (same action)? Reuse it.
  const same = A.list.find((a) => a.status === 'pending' && a.task === task && a.items.some((i) => i.hash === hash));
  if (same) return same;
  // Bundle with this task's open request, if there is one.
  let a = A.list.find((x) => x.status === 'pending' && x.task === task && x.items.length < 10);
  if (!a) { a = { id: A.nextId++, task, created: now(), status: 'pending', items: [] }; A.list.push(a); }
  a.items.push({ hash, kind, display: redact(display).slice(0, 6000), consequence, jobSays: redact(jobSays || '').slice(0, 600), used: false });
  saveApprovals();
  log({ ev: 'approval-requested', id: a.id, task, what: display, why: consequence });
  return a;
}
function decide(id, decision, by, seen) {
  sweep();
  const a = A.list.find((x) => x.id === Number(id));
  if (!a) return { ok: false, error: `There is no approval #${id}.` };
  if (a.status !== 'pending') return { ok: false, error: `Approval #${a.id} is already ${a.status}.` };
  // Approve only what was seen: a task can add actions to its open request.
  if (decision === 'approve' && Number(seen) !== a.items.length) return { ok: false, error: `Approval #${a.id} changed since you looked (it now has ${a.items.length} action${a.items.length > 1 ? 's' : ''}). Look at it again before approving.` };
  a.status = decision === 'approve' ? 'approved' : 'denied'; a.decidedAt = now(); a.decidedBy = by;
  saveApprovals();
  log({ ev: decision === 'approve' ? 'approval-granted' : 'approval-denied', id: a.id, task: a.task, by });
  return { ok: true, approval: publicApproval(a) };
}
const publicApproval = (a) => ({ id: a.id, task: a.task, status: a.status, created: a.created, decidedAt: a.decidedAt, decidedBy: a.decidedBy,
  expiresAt: a.status === 'pending' ? a.created + APPROVAL_TTL : a.status === 'approved' ? a.decidedAt + APPROVAL_TTL : null,
  items: a.items.map((i) => ({ kind: i.kind, display: i.display, consequence: i.consequence, jobSays: i.jobSays, used: i.used })) });

// Approval code (asked on the owner page before Approve).
const CODE = path.join(DIR, 'approval-code.json');
function codeState() { return readJson(CODE, {}); }
function checkCode(code) {
  const s = codeState();
  if (!s.hash) return { ok: false, error: 'No approval code is set yet. On the Pi: sudo pi-mcp set-approval-code' };
  if (s.locked) return { ok: false, error: 'Approvals from the portal are locked after too many wrong codes. On the Pi: sudo pi-mcp unlock-approvals' };
  const key = crypto.scryptSync(String(code || ''), Buffer.from(s.salt, 'base64'), 32, { N: 16384 });
  if (crypto.timingSafeEqual(key, Buffer.from(s.hash, 'base64'))) { if (s.fails) { s.fails = 0; fs.writeFileSync(CODE, JSON.stringify(s), { mode: 0o600 }); } return { ok: true }; }
  s.fails = (s.fails || 0) + 1; if (s.fails >= MAX_CODE_FAILS) s.locked = true;
  fs.writeFileSync(CODE, JSON.stringify(s), { mode: 0o600 });
  log({ ev: 'approval-code-wrong', fails: s.fails, locked: Boolean(s.locked) });
  return { ok: false, error: s.locked ? 'Wrong code. Portal approvals are now locked; unlock on the Pi with sudo pi-mcp unlock-approvals.' : `Wrong code. ${MAX_CODE_FAILS - s.fails} tries left.` };
}

// Setting the approval code from the page needs the owner's Pi Control
// passphrase (the one asked when connecting Claude). Only a salted hash of it
// exists, readable by root and the connector, never by jobs.
const OWNER_PASS = '/opt/pi-mcp/state/config.json';
function setCodeWithPassphrase(passphrase, code) {
  const s = codeState();
  if (s.passLocked) return { ok: false, error: 'Too many wrong passphrases. Unlock on the Pi: sudo pi-mcp unlock-approvals' };
  if (!/^\d{6,12}$/.test(String(code || ''))) return { ok: false, error: 'Use 6 to 12 digits for the code.' };
  const rec = readJson(OWNER_PASS, {}).passphrase;
  if (!rec) return { ok: false, error: 'No Pi Control owner passphrase is set on the Pi.' };
  const key = crypto.scryptSync(String(passphrase || ''), Buffer.from(rec.salt, 'base64'), 64, { N: rec.N, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  if (!crypto.timingSafeEqual(key, Buffer.from(rec.hash, 'base64'))) {
    s.passFails = (s.passFails || 0) + 1; if (s.passFails >= MAX_CODE_FAILS) s.passLocked = true;
    fs.writeFileSync(CODE, JSON.stringify(s), { mode: 0o600 });
    log({ ev: 'approval-code-passphrase-wrong', fails: s.passFails, locked: Boolean(s.passLocked) });
    return { ok: false, error: s.passLocked ? 'Wrong passphrase. Setting the code from the page is now locked; unlock on the Pi with sudo pi-mcp unlock-approvals.' : `Wrong passphrase. ${MAX_CODE_FAILS - s.passFails} tries left.` };
  }
  const salt = crypto.randomBytes(16);
  fs.writeFileSync(CODE, JSON.stringify({ salt: salt.toString('base64'), hash: crypto.scryptSync(String(code), salt, 32, { N: 16384 }).toString('base64'), fails: 0, locked: false, passFails: 0, passLocked: false, setAt: new Date().toISOString(), setFrom: 'portal' }), { mode: 0o600 });
  log({ ev: 'approval-code-set', from: 'portal' });
  return { ok: true };
}

// ---------- undo copies and "also did" ----------
function undoCopy(task, files) {
  const out = [];
  if (!files.length) return out;
  const dir = path.join(UNDO, `task-${task}`, new Date().toISOString().replace(/[:.]/g, '-'));
  for (const f of [...new Set(files)]) {
    try {
      if (!fs.existsSync(f)) continue;
      const dest = path.join(dir, f);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      execFileSync('cp', ['-a', '--', f, dest], { timeout: 60000 });
      out.push({ file: f, copy: dest });
    } catch (e) { log({ ev: 'undo-copy-failed', task, file: f, err: e.message }); throw new Error(`could not make an undo copy of ${f}`); }
  }
  if (out.length) log({ ev: 'undo-copy', task, files: out.map((x) => x.file), dir });
  return out;
}
function pruneUndo() {
  try {
    const cut = now() - 30 * 86400 * 1000;
    for (const t of fs.readdirSync(UNDO)) for (const s of fs.readdirSync(path.join(UNDO, t))) {
      const p = path.join(UNDO, t, s); if (fs.statSync(p).mtimeMs < cut) fs.rmSync(p, { recursive: true, force: true });
    }
  } catch { /* nothing to prune */ }
}
pruneUndo(); setInterval(pruneUndo, 86400000).unref();
const ALSO = path.join(DIR, 'alsodid.jsonl');
function alsoDid(task, entries, copies) {
  for (const e of entries) {
    const copy = copies.find((c) => e.did.includes(c.file));
    rotateAppend(ALSO, JSON.stringify({ t: now(), task, did: redact(e.did).slice(0, 300), undo: copy ? `restore with: sudo cp -a ${copy.copy} ${copy.file}` : e.undo }));
  }
}
function alsoDidFor(task) {
  try { return fs.readFileSync(ALSO, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && x.task === task).slice(-20); } catch { return []; }
}

// ---------- the messages a job sees ----------
const heldMsg = (a, consequence) => `HELD FOR OWNER APPROVAL #${a.id} (task ${a.task}). This was NOT run. Why it needs approval: ${consequence} Do not try another way to do the same thing. Finish any other work that does not depend on it, then end with one short sentence saying you are waiting for approval #${a.id}. If the owner approves, you will be resumed and must run exactly the same command again, unchanged.`;
const blockMsg = (consequence) => `BLOCKED: never allowed through Pi Control, even with approval. ${consequence} Do not try another way. Tell the owner what you wanted to do and why; they must do it by hand.`;

// ---------- running privileged commands ----------
function runAs(user, argv, { cwd, stdinStream, onOut, onErr, timeout = 15 * 60 * 1000, env = {} }) {
  return new Promise((resolve) => {
    const home = user === 'root' ? '/root' : (user === 'peachview' ? P.HOME : '/nonexistent');
    const baseEnv = { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', HOME: home, ...env };
    let cmd = argv[0]; let args = argv.slice(1);
    if (user !== 'root') {
      const extra = user === 'peachview' ? ['XDG_RUNTIME_DIR=/run/user/1000', 'GIT_TERMINAL_PROMPT=0'] : [];
      args = ['-u', user, '--', 'env', ...Object.entries(baseEnv).map(([k, v]) => `${k}=${v}`), ...extra, cmd, ...args]; cmd = 'runuser';
    }
    let dir = '/'; try { if (cwd && fs.statSync(cwd).isDirectory()) dir = cwd; } catch { /* root */ }
    const child = spawn(cmd, args, { cwd: dir, env: baseEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.on('data', onOut); child.stderr.on('data', onErr);
    child.on('error', (e) => onErr(Buffer.from(`${e.message}\n`)));
    if (stdinStream) stdinStream.pipe(child.stdin).on('error', () => {}); else child.stdin.end();
    child.stdin.on('error', () => {});
    child.on('close', (code, sig) => { clearTimeout(timer); resolve(code ?? (sig ? 128 : 1)); });
  });
}
function sudoSplit(argv) {
  // argv starts with "sudo": find the target user and the command.
  let i = 1; let user = 'root';
  for (; i < argv.length && argv[i].startsWith('-'); i++) {
    const a = argv[i];
    if (a === '--') { i++; break; }
    if (a === '-u' || a === '--user') user = argv[++i]; else if (/^-u./.test(a)) user = a.slice(2);
    else if (['-g', '--group', '-C', '-D', '--chdir', '-h', '--host', '-p', '-r', '-t', '-T', '-U'].includes(a)) i++;
  }
  if (/^#?\d+$/.test(user)) { try { user = execFileSync('id', ['-nu', user.replace('#', '')], { encoding: 'utf8' }).trim(); } catch { /* keep */ } }
  return { user, argv: argv.slice(i) };
}

async function handleExec(sock, req, stdinStream) {
  const send = (o) => { try { sock.write(`${JSON.stringify(o)}\n`); } catch { /* gone */ } };
  const out = (b) => send({ o: b.toString('base64') }); const err = (b) => send({ e: b.toString('base64') });
  const fin = (code) => { send({ x: code }); sock.end(); };
  const task = Number(req.task) || 0;
  const cwd = typeof req.cwd === 'string' && path.isAbsolute(req.cwd) ? req.cwd : P.HOME;
  const argv = (Array.isArray(req.argv) ? req.argv : []).map(String);
  let user = 'root'; let run = argv; let d;
  try {
    if (req.kind === 'sudo') {
      const s = sudoSplit(['sudo', ...argv]); user = s.user; run = s.argv;
      if (!run.length) { err(Buffer.from('sudo: the Pi guard runs single commands; give one after sudo.\n')); return fin(1); }
      if (!/^[a-z_][a-z0-9_-]*$/.test(user)) { err(Buffer.from('sudo: unknown user\n')); return fin(1); }
      d = P.classifyExec(run, { cwd, user });
    } else if (req.kind === 'systemctl') {
      const userMode = argv.includes('--user'); user = userMode ? 'peachview' : 'root';
      run = [req.argv0 && req.argv0 !== 'systemctl' ? req.argv0 : 'systemctl', ...argv];
      d = P.classifyExec(run, { cwd, user: 'root' });
    } else if (req.kind === 'gh') { user = 'peachview'; run = ['gh', ...argv]; d = P.classifyGh(argv, cwd); }
    else if (req.kind === 'git') { user = 'peachview'; run = ['/usr/lib/git-core/git', ...argv]; d = P.classifyGitNet(argv, cwd); }
    else { err(Buffer.from('unknown request\n')); return fin(2); }
  } catch (e) { d = P.gate(argv.join(' '), `The guard could not check this command (${e.message}).`); }
  const display = `${req.kind === 'sudo' ? `sudo ${user !== 'root' ? `-u ${user} ` : ''}` : ''}${run.map(shq).join(' ')}${cwd !== P.HOME ? `   (in ${cwd})` : ''}`;
  // The folder is part of "the same command" only when the command depends on it.
  const cwdMatters = ['git', 'gh', 'npm', 'yarn', 'pnpm', 'make', 'tar', 'zip', 'unzip', 'patch'].includes(path.basename(run[0] || ''))
    || run.slice(1).some((x) => !x.startsWith('-') && !x.startsWith('/') && (x.includes('/') || x === '.' || x === '..' || x === '*' || fs.existsSync(path.join(cwd, x))));
  const hash = sha({ k: 'exec', kind: req.kind, user, argv: run, cwd: cwdMatters ? cwd : '' });
  const consequence = d.items.filter((i) => i.tier === d.tier).map((i) => i.consequence).filter((v, i, s) => s.indexOf(v) === i).join(' ');
  log({ ev: 'exec', task, kind: req.kind, user, what: display, tier: d.tier });
  if (d.tier === 'block') { err(Buffer.from(`${blockMsg(consequence)}\n`)); return fin(126); }
  if (d.tier === 'gate') {
    const used = useApproval(task, hash);
    if (!used) { const a = holdForApproval(task, hash, display, consequence, lastSays.get(task), 'command'); err(Buffer.from(`${heldMsg(a, consequence)}\n`)); return fin(126); }
    err(Buffer.from(`(Pi guard: running under owner approval #${used.id})\n`));
  }
  let copies = [];
  try { copies = undoCopy(task, d.backups); } catch (e) { err(Buffer.from(`Pi guard: ${e.message}; not running it.\n`)); return fin(1); }
  const env = req.kind === 'git' || req.kind === 'gh' ? { GH_PROMPT_DISABLED: '1' } : {};
  let runArgv = run;
  if (req.kind === 'systemctl' && user === 'peachview') runArgv = ['systemctl', ...argv];
  const code = await runAs(user, runArgv, { cwd, stdinStream, onOut: out, onErr: err, env });
  if (code === 0 || d.alsoDid.length) alsoDid(task, d.alsoDid, copies);
  log({ ev: 'exec-done', task, what: display, code });
  return fin(code);
}

// The job's own short description of its latest command (shown to the owner with an approval).
const lastSays = new Map();
// The hook asks about each tool call before Claude Code runs it.
async function handleCheck(req) {
  const task = Number(req.task) || 0;
  const tool = String(req.tool || ''); const input = req.input || {};
  const cwd = typeof req.cwd === 'string' && path.isAbsolute(req.cwd) ? req.cwd : `${P.HOME}/pi-tasks`;
  let d; let key; let display;
  if (tool === 'Bash') {
    if (input.description) lastSays.set(task, String(input.description));
    d = P.classifyBash(String(input.command || ''), { cwd });
    key = { k: 'bash', cmd: String(input.command || ''), cwd }; display = `${input.command}${cwd !== `${P.HOME}/pi-tasks` ? `   (in ${cwd})` : ''}`;
  } else if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    d = P.classifyEdit(tool, input);
    const c = P.canon(input.file_path || input.notebook_path || '').path;
    key = { k: 'edit', tool, path: c, old: input.old_string, new: input.new_string, all: Boolean(input.replace_all), content: input.content !== undefined ? sha(String(input.content)) : undefined, edits: input.edits };
    display = editDisplay(tool, c, input);
  } else return { decision: 'allow' };
  const hash = sha(key);
  const consequence = d.items.filter((i) => i.tier === d.tier).map((i) => i.consequence).filter((v, i, s) => s.indexOf(v) === i).join(' ');
  log({ ev: 'check', task, tool, what: display, tier: d.tier });
  if (d.tier === 'block') return { decision: 'deny', reason: blockMsg(consequence) };
  if (d.tier === 'hint') return { decision: 'deny', reason: d.hints.join(' ') };
  let approved = null;
  if (d.tier === 'gate') {
    approved = useApproval(task, hash);
    if (!approved) { const a = holdForApproval(task, hash, display, consequence, input.description, tool === 'Bash' ? 'command' : 'edit'); return { decision: 'deny', reason: heldMsg(a, consequence) }; }
  }
  let copies = [];
  try { copies = undoCopy(task, d.backups); } catch (e) { return { decision: 'deny', reason: `Pi guard: ${e.message}, so this was not done.` }; }
  if (d.applyOutside) {
    try {
      const msg = applyEdit(tool, input);
      alsoDid(task, d.alsoDid.length ? d.alsoDid : [{ did: `edited ${P.canon(input.file_path).path}`, undo: 'restore the undo copy' }], copies);
      return { decision: 'deny', reason: `APPLIED by the Pi guard (this is not an error): ${msg}${copies.length ? ` An undo copy was saved first.` : ''} The file is outside your sandbox, so the guard made the change for you; do not retry it.` };
    } catch (e) { return { decision: 'deny', reason: `The Pi guard could not apply this edit: ${e.message}` }; }
  }
  if (d.runOutside && approved) {
    // Account tools have no credentials in the sandbox; run the approved command for the job.
    let o = ''; const code = await runAs('peachview', ['bash', '-c', String(input.command)], { cwd, onOut: (b) => { o += b; }, onErr: (b) => { o += b; }, timeout: 10 * 60 * 1000 });
    alsoDid(task, [{ did: `ran (approved #${approved.id}) ${input.command}`, undo: 'depends on the command' }], []);
    return { decision: 'deny', reason: `APPLIED under owner approval #${approved.id} (ran outside the sandbox, exit ${code}). Output:\n${redact(o).slice(-6000)}` };
  }
  if (d.alsoDid.length) alsoDid(task, d.alsoDid, copies);
  return { decision: 'allow' };
}
function editDisplay(tool, p, input) {
  const cut = (s, n = 1800) => (String(s ?? '').length > n ? `${String(s).slice(0, n)}\n…` : String(s ?? ''));
  const pm = (s, sign) => cut(s).split('\n').map((l) => `${sign} ${l}`).join('\n');
  if (tool === 'Write') return `Write ${p}\n${pm(input.content, '+')}`;
  if (tool === 'MultiEdit') return `Edit ${p}\n${(input.edits || []).map((e) => `${pm(e.old_string, '-')}\n${pm(e.new_string, '+')}`).join('\n…\n')}`;
  return `Edit ${p}${input.replace_all ? ' (every match)' : ''}\n${pm(input.old_string, '-')}\n${pm(input.new_string, '+')}`;
}
function applyEdit(tool, input) {
  const p = P.canon(input.file_path || '').path;
  if (tool === 'NotebookEdit') throw new Error('notebooks outside the repos are not supported; use Edit');
  const exists = fs.existsSync(p);
  let text = exists ? fs.readFileSync(p, 'utf8') : '';
  const replace = (old, neu, all) => {
    if (!old) throw new Error('old_string is empty');
    const n = text.split(old).length - 1;
    if (n === 0) throw new Error('old_string was not found in the file');
    if (n > 1 && !all) throw new Error(`old_string matches ${n} places; give more context or set replace_all`);
    text = all ? text.split(old).join(neu) : text.replace(old, () => neu);
  };
  if (tool === 'Write') text = String(input.content ?? '');
  else if (tool === 'MultiEdit') for (const e of input.edits || []) replace(e.old_string, e.new_string, e.replace_all);
  else { if (!exists) throw new Error('the file does not exist'); replace(input.old_string, input.new_string, input.replace_all); }
  if (exists) fs.writeFileSync(p, text); // same inode: owner and mode stay
  else {
    const st = fs.statSync(path.dirname(p));
    fs.writeFileSync(p, text, { mode: 0o644 }); fs.chmodSync(p, 0o644); fs.chownSync(p, st.uid, st.gid);
  }
  return `${exists ? 'changed' : 'created'} ${p}.`;
}

// ---------- jobs ----------
const running = new Map(); // task -> { unit, child, cancelled }
async function startJob(sock, req) {
  const send = (o) => { try { sock.write(`${JSON.stringify(o)}\n`); } catch { /* gone */ } };
  const task = Number(req.task); const seg = Number(req.segment) || 1;
  const minutes = Math.min(Math.max(Number(req.minutes) || 20, 1), 60);
  if (!Number.isInteger(task) || task < 1 || !['new', 'resume'].includes(req.mode) || !/^[0-9a-f-]{36}$/.test(req.sessionId || '')) { send({ error: 'bad request' }); return sock.end(); }
  if (running.size) { send({ error: `task ${[...running.keys()][0]} is still running` }); return sock.end(); }
  try { execFileSync('systemctl', ['start', 'pi-mcp-jobs.slice']); } catch (e) { send({ error: `could not prepare the job sandbox: ${e.message}` }); return sock.end(); }
  const unit = `pi-mcp-job-${task}-${seg}-${Date.now().toString(36)}`;
  const args = ['--quiet', '--wait', '--pipe', '--collect', `--unit=${unit}`, '--slice=pi-mcp-jobs.slice', '--uid=peachview', '--gid=peachview',
    '-p', 'NoNewPrivileges=yes', '-p', `RuntimeMaxSec=${minutes * 60}`, '-p', 'MemoryMax=3G', '-p', 'TimeoutStopSec=20', '-p', 'KillMode=control-group',
    '-p', 'WorkingDirectory=/home/peachview/pi-tasks', '/opt/pi-mcp/bin/run-job', String(task), String(seg), req.mode, req.sessionId];
  const started = now();
  const child = spawn('systemd-run', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const job = { unit, child, cancelled: false, started, minutes };
  running.set(task, job);
  log({ ev: 'job-start', task, seg, unit, minutes, mode: req.mode });
  let out = ''; let errOut = '';
  child.stdout.on('data', (c) => { if (out.length < 4e6) out += c; });
  child.stderr.on('data', (c) => { if (errOut.length < 65536) errOut += c; });
  child.stdin.end(String(req.prompt || '').slice(0, 20000));
  sock.on('close', () => { if (running.get(task) === job) { log({ ev: 'job-client-gone', task }); stopUnit(unit); } });
  child.on('close', (code) => {
    running.delete(task);
    const elapsed = now() - started;
    const timedOut = !job.cancelled && elapsed >= minutes * 60 * 1000 - 3000;
    log({ ev: 'job-end', task, seg, code, secs: Math.round(elapsed / 1000), timedOut, cancelled: job.cancelled });
    send({ done: true, code, stdout: out, stderr: errOut.slice(-4000), elapsed, timedOut, cancelled: job.cancelled });
    sock.end();
  });
}
function stopUnit(unit) { try { execFileSync('systemctl', ['stop', unit], { timeout: 40000 }); } catch { /* already gone */ } }

// ---------- socket servers ----------
function lineServer(file, owner, group, mode, handler) {
  try { fs.unlinkSync(file); } catch { /* fresh */ }
  const srv = net.createServer({ allowHalfOpen: true }, (sock) => {
    let buf = Buffer.alloc(0); let gotHeader = false;
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      if (gotHeader) return;
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 1024 * 1024) { sock.destroy(); return; }
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      gotHeader = true;
      let req; try { req = JSON.parse(buf.slice(0, nl).toString('utf8')); } catch { sock.end('{"error":"bad json"}\n'); return; }
      const rest = buf.slice(nl + 1);
      sock.removeAllListeners('data');
      Promise.resolve(handler(sock, req, rest)).catch((e) => { log({ ev: 'error', err: e.stack }); try { sock.end(`${JSON.stringify({ error: e.message })}\n`); } catch { /* gone */ } });
    });
  });
  srv.listen(file, () => { fs.chownSync(file, owner, group); fs.chmodSync(file, mode); });
  return srv;
}
const reply = (sock, o) => sock.end(`${JSON.stringify(o)}\n`);

// Job side: the hook and the sudo / systemctl / gh / git wrappers.
lineServer(`${RUN}/job.sock`, 0, ids.peachview, 0o660, async (sock, req, rest) => {
  if (req.op === 'check') return reply(sock, await handleCheck(req));
  if (req.op === 'exec') {
    const { PassThrough } = await import('node:stream');
    const stdin = new PassThrough(); if (rest.length) stdin.write(rest);
    sock.on('data', (c) => stdin.write(c)); sock.on('end', () => stdin.end());
    if (!req.stdin) stdin.end();
    return handleExec(sock, req, stdin);
  }
  return reply(sock, { error: 'unknown op' });
});

// MCP server side: start/cancel jobs, read approvals and "also did". No approving here.
lineServer(`${RUN}/server.sock`, 0, ids.piMcp, 0o660, async (sock, req) => {
  if (req.op === 'start') return startJob(sock, req);
  if (req.op === 'cancel') {
    const j = running.get(Number(req.task)); if (!j) return reply(sock, { ok: false });
    j.cancelled = true; stopUnit(j.unit); log({ ev: 'job-cancel', task: req.task }); return reply(sock, { ok: true });
  }
  if (req.op === 'approvals') { sweep(); return reply(sock, { list: A.list.slice(-60).map(publicApproval) }); }
  if (req.op === 'alsodid') return reply(sock, { list: alsoDidFor(Number(req.task)) });
  if (req.op === 'user-status') {
    let o = ''; await runAs('peachview', ['/opt/pi-mcp/bin/user-status'], { onOut: (b) => { o += b; }, onErr: () => {}, timeout: 5000 });
    return reply(sock, { out: o });
  }
  return reply(sock, { error: 'unknown op' });
});

// Root on the Pi (the pi-mcp admin command): list and answer approvals.
lineServer(`${RUN}/admin.sock`, 0, 0, 0o600, async (sock, req) => {
  if (req.op === 'list') { sweep(); return reply(sock, { list: A.list.slice(-40).map(publicApproval) }); }
  if (req.op === 'decide') return reply(sock, decide(req.id, req.decision, 'ssh', req.seen));
  if (req.op === 'set-code') {
    if (!/^\d{6,12}$/.test(String(req.code || ''))) return reply(sock, { ok: false, error: 'Use 6 to 12 digits.' });
    const salt = crypto.randomBytes(16);
    fs.writeFileSync(CODE, JSON.stringify({ salt: salt.toString('base64'), hash: crypto.scryptSync(String(req.code), salt, 32, { N: 16384 }).toString('base64'), fails: 0, locked: false, setAt: new Date().toISOString() }), { mode: 0o600 });
    log({ ev: 'approval-code-set' }); return reply(sock, { ok: true });
  }
  if (req.op === 'unlock') { const s = codeState(); s.fails = 0; s.locked = false; s.passFails = 0; s.passLocked = false; fs.writeFileSync(CODE, JSON.stringify(s), { mode: 0o600 }); log({ ev: 'approval-code-unlocked' }); return reply(sock, { ok: true }); }
  if (req.op === 'code-status') { const s = codeState(); return reply(sock, { set: Boolean(s.hash), locked: Boolean(s.locked), fails: s.fails || 0 }); }
  return reply(sock, { error: 'unknown op' });
});

// Owner page, reached only through Caddy (which checks the portal gate and
// PIN with Video Pilot first). Approving also needs the approval code.
const PAGE = fs.readFileSync(path.join(APP, 'approvals.html'));
const ownerRate = new Map();
const owner = http.createServer(async (req, res) => {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || 'local';
  const sendJ = (s, o) => { res.writeHead(s, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(o)); };
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && (url.pathname === '/approvals' || url.pathname === '/approvals/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
        'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
      return res.end(PAGE);
    }
    if (req.method === 'GET' && url.pathname === '/approvals/api/list') {
      sweep(); const s = codeState();
      return sendJ(200, { list: A.list.slice(-30).reverse().map(publicApproval), codeSet: Boolean(s.hash), locked: Boolean(s.locked), passLocked: Boolean(s.passLocked) });
    }
    if (req.method === 'POST' && url.pathname === '/approvals/api/set-code') {
      const t = now(); const r = (ownerRate.get(ip) || []).filter((x) => t - x < 60000); r.push(t); ownerRate.set(ip, r);
      if (r.length > 10) return sendJ(429, { error: 'Too many tries. Wait a minute.' });
      let body = ''; for await (const c of req) { body += c; if (body.length > 4096) return sendJ(413, { error: 'too large' }); }
      const b = JSON.parse(body || '{}');
      const result = setCodeWithPassphrase(b.passphrase, b.code);
      return sendJ(result.ok ? 200 : 403, result);
    }
    if (req.method === 'POST' && url.pathname === '/approvals/api/decide') {
      const t = now(); const r = (ownerRate.get(ip) || []).filter((x) => t - x < 60000); r.push(t); ownerRate.set(ip, r);
      if (r.length > 10) return sendJ(429, { error: 'Too many tries. Wait a minute.' });
      let body = ''; for await (const c of req) { body += c; if (body.length > 4096) return sendJ(413, { error: 'too large' }); }
      const b = JSON.parse(body || '{}');
      if (!['approve', 'deny'].includes(b.decision)) return sendJ(400, { error: 'bad decision' });
      if (b.decision === 'approve') { const c = checkCode(b.code); if (!c.ok) { log({ ev: 'owner-approve-refused', id: b.id, ip }); return sendJ(403, { error: c.error }); } }
      const result = decide(b.id, b.decision, `portal ${ip}`, b.seen);
      return sendJ(result.ok ? 200 : 409, result);
    }
    return sendJ(404, { error: 'not found' });
  } catch (e) { return sendJ(400, { error: e.message }); }
});
try { fs.unlinkSync(`${RUN}/owner.sock`); } catch { /* fresh */ }
owner.listen(`${RUN}/owner.sock`, () => { fs.chownSync(`${RUN}/owner.sock`, 0, ids.nogroup); fs.chmodSync(`${RUN}/owner.sock`, 0o660); });


// Internet for jobs. A job has its own network namespace (it cannot see the
// Pi's services, the desktop, or the home network); this proxy is its only way
// out, and it connects only to public internet addresses.
function isPublic(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224);
  }
  const s = ip.toLowerCase();
  if (s.startsWith('::ffff:')) return isPublic(s.slice(7));
  return !(s === '::' || s === '::1' || /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || s.startsWith('ff') || s.startsWith('64:ff9b'));
}
async function publicAddress(host) {
  const h = String(host).replace(/^\[|\]$/g, '');
  const list = net.isIP(h) ? [{ address: h }] : await dns.lookup(h, { all: true });
  if (!list.length || list.some((x) => !isPublic(x.address))) throw new Error(`${h} is not a public internet address`);
  return list.find((x) => net.isIPv4(x.address))?.address || list[0].address;
}
const proxy = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url);
    if (u.protocol !== 'http:') throw new Error('only http:// here; https uses CONNECT');
    const ip = await publicAddress(u.hostname);
    const up = http.request({ host: ip, port: Number(u.port || 80), method: req.method, path: `${u.pathname}${u.search}`, headers: { ...req.headers, host: u.host } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', (e) => { if (!res.headersSent) res.writeHead(502); res.end(String(e.message)); });
    req.pipe(up);
  } catch (e) { res.writeHead(403, { 'content-type': 'text/plain' }); res.end(`Pi guard proxy: ${e.message}\n`); }
});
proxy.on('connect', async (req, client, head) => {
  client.on('error', () => {});
  try {
    const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(req.url || '');
    if (!m) throw new Error('bad target');
    const ip = await publicAddress(m[1]);
    const up = net.connect(Number(m[2]), ip, () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head?.length) up.write(head); up.pipe(client); client.pipe(up); });
    up.on('error', () => client.destroy()); client.on('close', () => up.destroy());
  } catch (e) { client.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nPi guard proxy: ${e.message}\n`); }
});
try { fs.unlinkSync(`${RUN}/proxy.sock`); } catch { /* fresh */ }
proxy.listen(`${RUN}/proxy.sock`, () => { fs.chownSync(`${RUN}/proxy.sock`, 0, ids.peachview); fs.chmodSync(`${RUN}/proxy.sock`, 0o660); });

saveApprovals();
console.log('pi-mcp broker ready');
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { for (const j of running.values()) stopUnit(j.unit); process.exit(0); });
