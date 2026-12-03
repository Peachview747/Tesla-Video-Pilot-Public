// Root-only helper for "sudo pi-mcp ...": talks to the broker's admin socket.
import net from 'node:net';
const [op, ...rest] = process.argv.slice(2);
const req = { op };
if (op === 'decide') { req.id = Number(rest[0]); req.decision = rest[1]; req.seen = rest[2] === undefined ? undefined : Number(rest[2]); }
if (op === 'set-code') req.code = rest[0];
const s = net.connect('/run/pi-mcp/admin.sock');
s.on('error', (e) => { console.error(`The Pi guard (pi-mcp-broker) is not running: ${e.code}`); process.exit(1); });
s.on('connect', () => s.end(`${JSON.stringify(req)}\n`));
let buf = ''; s.on('data', (c) => { buf += c; });
s.on('close', () => {
  let r; try { r = JSON.parse(buf.split('\n')[0]); } catch { console.error('No answer from the Pi guard.'); process.exit(1); }
  const clock = (ms) => (ms ? new Date(ms).toLocaleString() : '');
  if (op === 'list') {
    const pend = r.list.filter((a) => a.status === 'pending');
    if (!pend.length) console.log('No approvals are waiting.');
    for (const a of pend) {
      console.log(`\n#${a.id}  task ${a.task}  waiting, expires ${clock(a.expiresAt)}`);
      for (const i of a.items) { console.log(`  Risk: ${i.consequence}`); if (i.jobSays) console.log(`  Job says: ${i.jobSays}`); console.log(i.display.split('\n').map((l) => `    ${l}`).join('\n')); }
    }
    const recent = r.list.filter((a) => a.status !== 'pending').slice(-8);
    if (recent.length) { console.log('\nRecent:'); for (const a of recent) console.log(`  #${a.id} task ${a.task} ${a.status}${a.decidedBy ? ` (${a.decidedBy})` : ''}: ${a.items[0]?.display.split('\n')[0].slice(0, 90)}`); }
    return;
  }
  if (op === 'code-status') { console.log(`Approval code: ${r.set ? 'set' : 'NOT SET'}${r.locked ? ', LOCKED (sudo pi-mcp unlock-approvals)' : ''}`); return; }
  if (r.ok) console.log(op === 'decide' ? `Approval #${req.id} ${req.decision === 'approve' ? 'approved; the task resumes by itself within a few seconds' : 'denied'}.` : 'Done.');
  else { console.error(r.error || 'Failed.'); process.exit(1); }
});
