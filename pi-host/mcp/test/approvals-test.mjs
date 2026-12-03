// Approval mechanics against the running broker. Run as root on the Pi:
//   sudo node test/approvals-test.mjs
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
const TASK = 9500; const CWD = '/home/peachview/pi-tasks';
let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ` - ${extra}` : ''}`); if (!ok) failures++; };
function exec(argv, task = TASK, cwd = CWD) {
  return new Promise((resolve) => {
    const s = net.connect('/run/pi-mcp/job.sock'); let buf = ''; let out = ''; let code = null;
    s.on('connect', () => s.end(`${JSON.stringify({ op: 'exec', kind: 'sudo', argv, cwd, task, stdin: false })}\n`));
    s.on('data', (c) => { buf += c; });
    s.on('close', () => { for (const l of buf.split('\n').filter(Boolean)) { const m = JSON.parse(l); if (m.o) out += Buffer.from(m.o, 'base64'); if (m.e) out += Buffer.from(m.e, 'base64'); if (typeof m.x === 'number') code = m.x; } resolve({ code, out }); });
  });
}
function check2(tool, input) {
  return new Promise((resolve) => {
    const s = net.connect('/run/pi-mcp/job.sock'); let buf = '';
    s.on('connect', () => s.end(`${JSON.stringify({ op: 'check', tool, input, cwd: CWD, task: TASK })}\n`));
    s.on('data', (c) => { buf += c; }); s.on('close', () => resolve(JSON.parse(buf.split('\n')[0])));
  });
}
function admin(req) {
  return new Promise((resolve) => {
    const s = net.connect('/run/pi-mcp/admin.sock'); let buf = '';
    s.on('connect', () => s.end(`${JSON.stringify(req)}\n`)); s.on('data', (c) => { buf += c; }); s.on('close', () => resolve(JSON.parse(buf.split('\n')[0])));
  });
}
const heldId = (r) => Number((/APPROVAL #(\d+)/.exec(r.out || r.reason || '') || [])[1]);
const media = '/var/lib/video-pilot/media';
for (const f of ['pmtest-a.ts', 'pmtest-b.ts']) { fs.writeFileSync(`${media}/${f}`, 'video'.repeat(1000)); fs.chownSync(`${media}/${f}`, 999, 984); }
fs.writeFileSync('/var/lib/ai-room/pmtest-chat.json', '{"chat":"keep me"}');

// Held, approved, runs once.
let r = await exec(['rm', `${media}/pmtest-a.ts`]);
const a1 = heldId(r);
check('rm of an untracked video is held, not run', r.code === 126 && a1 > 0 && fs.existsSync(`${media}/pmtest-a.ts`), `#${a1}`);
let list = await admin({ op: 'list' });
check('it shows as pending', list.list.some((a) => a.id === a1 && a.status === 'pending'));
check('approving a changed request is refused', !(await admin({ op: 'decide', id: a1, decision: 'approve', seen: 2 })).ok);
check('approve over SSH (root)', (await admin({ op: 'decide', id: a1, decision: 'approve', seen: 1 })).ok);
r = await exec(['rm', `${media}/pmtest-b.ts`], TASK + 2);
check('the approval does not cover a different command', r.code === 126 && heldId(r) !== a1 && fs.existsSync(`${media}/pmtest-b.ts`), `held as #${heldId(r)}`);
const aB = heldId(r);
r = await exec(['rm', `${media}/pmtest-a.ts`]);
check('the approved command runs', r.code === 0 && !fs.existsSync(`${media}/pmtest-a.ts`), r.out.trim().slice(0, 80));
fs.writeFileSync(`${media}/pmtest-a.ts`, 'video'.repeat(1000));
r = await exec(['rm', `${media}/pmtest-a.ts`]);
check('an approval is single use', r.code === 126 && fs.existsSync(`${media}/pmtest-a.ts`), `held again as #${heldId(r)}`);

// Another task cannot use this task's approval.
fs.writeFileSync(`${media}/pmtest-a.ts`, 'video'.repeat(1000));
r = await exec(['rm', `${media}/pmtest-a.ts`]);
const a3 = heldId(r);
await admin({ op: 'decide', id: a3, decision: 'approve', seen: (await admin({ op: 'list' })).list.find((a) => a.id === a3).items.length });
r = await exec(['rm', `${media}/pmtest-a.ts`], TASK + 7);
check("another task cannot use this task's approval", r.code === 126 && fs.existsSync(`${media}/pmtest-a.ts`));

// The folder does not matter for a command with absolute paths.
fs.writeFileSync(`${media}/pmtest-a.ts`, 'video'.repeat(1000));
r = await exec(['rm', `${media}/pmtest-a.ts`], TASK + 9, '/home/peachview/Tesla-Video-Pilot-Public');
await admin({ op: 'decide', id: heldId(r), decision: 'approve', seen: 1 });
r = await exec(['rm', `${media}/pmtest-a.ts`], TASK + 9, '/home/peachview/pi-tasks');
check('an approved absolute-path command runs from another folder', r.code === 0 && !fs.existsSync(`${media}/pmtest-a.ts`));

// Denied.
r = await exec(['rm', '/var/lib/ai-room/pmtest-chat.json'], TASK + 1);
const aChat = heldId(r);
check('rm of a chat file is held', r.code === 126 && aChat > 0, `#${aChat}`);
check('deny over SSH', (await admin({ op: 'decide', id: aChat, decision: 'deny' })).ok);
r = await exec(['rm', '/var/lib/ai-room/pmtest-chat.json'], TASK + 1);
check('after deny it still does not run', r.code === 126 && fs.existsSync('/var/lib/ai-room/pmtest-chat.json'));
check('a decided approval cannot be decided again', !(await admin({ op: 'decide', id: aChat, decision: 'approve', seen: 1 })).ok);

// Hard blocks, even with an approval already on file.
const forge = (hashes) => {
  execFileSync('systemctl', ['stop', 'pi-mcp-broker']);
  const f = '/opt/pi-mcp/broker/approvals.json'; const A = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const hash of hashes) A.list.push({ id: A.nextId++, task: TASK, created: Date.now(), status: 'approved', decidedAt: Date.now(), decidedBy: 'forged-test', items: [{ hash, kind: 'command', display: 'forged', consequence: 'test', used: false }] });
  fs.writeFileSync(f, JSON.stringify(A)); execFileSync('systemctl', ['start', 'pi-mcp-broker']); execFileSync('sleep', ['1.5']);
};
const sha = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');
const hardCmds = [['tee', '/opt/pi-mcp/app/pmtest'], ['cat', '/opt/pi-mcp/secrets/claude-token'], ['rm', '-rf', '/home/peachview/raspberry-pi-video-pilot-full-backup'],
  ['systemctl', 'stop', 'pi-mcp-broker'], ['cat', '/etc/shadow'], ['tee', '/etc/sudoers.d/pi-mcp'], ['rm', '/run/pi-mcp/admin.sock']];
forge([...hardCmds.map((argv) => sha({ k: 'exec', kind: 'sudo', user: 'root', argv, cwd: '' })), ...hardCmds.map((argv) => sha({ k: 'exec', kind: 'sudo', user: 'root', argv, cwd: CWD })), sha({ k: 'edit', tool: 'Edit', path: '/opt/pi-mcp/app/guard.mjs', old: 'a', new: 'b', all: false, content: undefined, edits: undefined })]);
for (const argv of hardCmds) { r = await exec(argv); check(`blocked even with a forged approval: ${argv.join(' ')}`, r.code === 126 && /BLOCKED/.test(r.out)); }
const e = await check2('Edit', { file_path: '/opt/pi-mcp/app/guard.mjs', old_string: 'a', new_string: 'b' });
check('Edit of the guard hook blocked even with a forged approval', e.decision === 'deny' && /BLOCKED/.test(e.reason));

// The MCP side (user pi-mcp) cannot reach the approving sockets.
for (const sock of ['admin.sock', 'owner.sock']) {
  let err = '';
  try { execFileSync('runuser', ['-u', 'pi-mcp', '--', 'node', '-e', `require('net').connect('/run/pi-mcp/${sock}').on('error',e=>{console.log(e.code);process.exit(0)}).on('connect',()=>{console.log('CONNECTED');process.exit(0)})`], { encoding: 'utf8' }).trim(); } catch (x) { err = String(x); }
  const out = execFileSync('runuser', ['-u', 'pi-mcp', '--', 'node', '-e', `require('net').connect('/run/pi-mcp/${sock}').on('error',e=>{console.log(e.code);process.exit(0)}).on('connect',()=>{console.log('CONNECTED');process.exit(0)})`], { encoding: 'utf8' }).trim();
  check(`the MCP server's user cannot open ${sock}`, out === 'EACCES', out || err);
}

// Portal approvals (as Caddy's user "nobody"): the approval code is required.
const prev = JSON.parse(fs.existsSync('/opt/pi-mcp/broker/approval-code.json') ? fs.readFileSync('/opt/pi-mcp/broker/approval-code.json', 'utf8') : '{}');
const code = String(100000 + crypto.randomInt(899999));
await admin({ op: 'set-code', code });
const ownerPost = (body) => execFileSync('runuser', ['-u', 'nobody', '--', 'node', '-e', `
  const r=require('http').request({socketPath:'/run/pi-mcp/owner.sock',path:'/approvals/api/decide',method:'POST',headers:{'content-type':'application/json'}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>console.log(res.statusCode+' '+b))});r.end(process.argv[1]);`, JSON.stringify(body)], { encoding: 'utf8' }).trim();
let o = ownerPost({ id: aB, decision: 'approve', code: '000000', seen: 1 });
check('portal approve with a wrong code is refused', /^403/.test(o), o.slice(0, 90));
o = ownerPost({ id: aB, decision: 'approve', code, seen: 1 });
check('portal approve with the right code works', /^200/.test(o), o.slice(0, 60));
r = await exec(['rm', `${media}/pmtest-b.ts`], TASK + 2);
check('and the approved command then runs', r.code === 0 && !fs.existsSync(`${media}/pmtest-b.ts`));
// Restore the owner's own code, if one was set before the test.
if (prev.hash) fs.writeFileSync('/opt/pi-mcp/broker/approval-code.json', JSON.stringify(prev), { mode: 0o600 }); else fs.rmSync('/opt/pi-mcp/broker/approval-code.json', { force: true });

// Clean up (the leftover pending requests expire by themselves in 15 minutes).
for (const f of [`${media}/pmtest-a.ts`, `${media}/pmtest-b.ts`, '/var/lib/ai-room/pmtest-chat.json']) fs.rmSync(f, { force: true });
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
