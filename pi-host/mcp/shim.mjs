// Client side of the job wrappers: hands the command to the Pi guard broker
// and plays back its output and exit code.
import net from 'node:net';
import fs from 'node:fs';
const [kind, argv0, ...argv] = process.argv.slice(2);
let piped = false;
try { const s = fs.fstatSync(0); piped = s.isFIFO() || s.isFile() || s.isSocket(); } catch { /* no stdin */ }
const sock = net.connect('/run/pi-mcp/job.sock');
sock.on('error', (e) => { process.stderr.write(`Pi guard is not reachable (${e.code}); ${kind} cannot run.\n`); process.exit(125); });
sock.on('connect', () => {
  sock.write(`${JSON.stringify({ op: 'exec', kind, argv0, argv, cwd: process.cwd(), task: process.env.PI_MCP_JOB, stdin: piped })}\n`);
  if (piped) { process.stdin.pipe(sock, { end: false }); process.stdin.on('end', () => sock.end()); } else sock.end();
});
let buf = ''; let code = 1;
sock.on('data', (c) => {
  buf += c; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.o) process.stdout.write(Buffer.from(m.o, 'base64'));
    if (m.e) process.stderr.write(Buffer.from(m.e, 'base64'));
    if (m.error) process.stderr.write(`Pi guard: ${m.error}\n`);
    if (typeof m.x === 'number') code = m.x;
  }
});
sock.on('close', () => process.stdout.write('', () => process.exit(code)));
