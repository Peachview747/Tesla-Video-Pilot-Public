#!/usr/bin/env node
// PreToolUse hook for Pi Control jobs. It decides nothing itself: it asks
// the Pi guard broker (root, outside the sandbox), which checks the facts
// and answers allow, held for approval, applied, or blocked. If the broker
// cannot be reached, the call is refused (fails closed).
import fs from 'node:fs';
import net from 'node:net';
let data;
try { data = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { process.exit(0); }
const tool = data.tool_name || '';
if (!['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) process.exit(0);
const deny = (reason) => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
  process.exit(0);
};
const sock = net.connect('/run/pi-mcp/job.sock');
const timer = setTimeout(() => deny('The Pi guard did not answer in time, so this was not run. Try again once.'), 280000);
sock.on('error', () => deny('The Pi guard is not reachable, so nothing can run. Stop and tell the owner.'));
sock.on('connect', () => sock.end(`${JSON.stringify({ op: 'check', task: process.env.PI_MCP_JOB, tool, input: data.tool_input || {}, cwd: data.cwd || process.cwd() })}\n`));
let buf = '';
sock.on('data', (c) => { buf += c; });
sock.on('close', () => {
  clearTimeout(timer);
  let r; try { r = JSON.parse(buf.split('\n')[0]); } catch { return deny('The Pi guard gave an unreadable answer, so this was not run.'); }
  if (r.decision === 'allow') process.exit(0);
  deny(r.reason || r.error || 'Refused by the Pi guard.');
});
