#!/usr/bin/env node
// Helpers for the pi-mcp admin command (runs as the pi-mcp user).
import crypto from 'node:crypto';
import fs from 'node:fs';
const STATE = process.env.PI_MCP_STATE || '/opt/pi-mcp/state';
const cfgFile = `${STATE}/config.json`; const oauthFile = `${STATE}/oauth.json`;
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const write = (f, v) => { const t = `${f}.tmp`; fs.writeFileSync(t, JSON.stringify(v, null, 1), { mode: 0o600 }); fs.renameSync(t, f); };
const cmd = process.argv[2];
if (cmd === 'set-passphrase') {
  const pass = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  if (pass.length < 12) { console.error('Use at least 12 characters.'); process.exit(1); }
  const salt = crypto.randomBytes(16); const N = 32768;
  const hash = crypto.scryptSync(pass, salt, 64, { N, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  write(cfgFile, { ...read(cfgFile, {}), passphrase: { salt: salt.toString('base64'), hash: hash.toString('base64'), N }, failures: 0, locked: false, passphraseSetAt: new Date().toISOString() });
  console.log('Passphrase saved (only a salted hash is stored). Sign-in is unlocked.');
} else if (cmd === 'unlock') {
  write(cfgFile, { ...read(cfgFile, {}), failures: 0, locked: false });
  console.log('Sign-in unlocked; wrong-try counter reset.');
} else if (cmd === 'revoke-all') {
  write(oauthFile, { clients: {}, tokens: {} });
  console.log('All Claude connections and tokens deleted.');
} else if (cmd === 'set-timeout') {
  const m = Number(process.argv[3]);
  if (!(m >= 1 && m <= 60)) { console.error('Use 1 to 60 minutes.'); process.exit(1); }
  write(cfgFile, { ...read(cfgFile, {}), jobTimeoutMin: m });
  console.log(`Tasks may now run up to ${m} minutes (from the next task on).`);
} else if (cmd === 'summary') {
  const c = read(cfgFile, {}); const o = read(oauthFile, { clients: {}, tokens: {} });
  const t = Date.now() / 1000; const live = Object.values(o.tokens || {}).filter((x) => x.exp > t);
  console.log(`Task time limit: ${c.jobTimeoutMin || 20} minutes`);
  console.log(`Owner passphrase: ${c.passphrase ? `set ${c.passphraseSetAt || ''}` : 'NOT SET'}`);
  console.log(`Sign-in: ${c.locked ? `LOCKED since ${c.lockedAt}` : `open (${c.failures || 0} wrong tries)`}`);
  console.log(`Connected apps: ${new Set(live.filter((x) => x.type === 'refresh').map((x) => x.client)).size}, live access tokens: ${live.filter((x) => x.type === 'access').length}`);
  const j = read(`${STATE}/jobs.json`, { jobs: [] }).jobs.slice(-1)[0];
  if (j) console.log(`Last task: #${j.id} ${j.status} ${new Date(j.startedAt).toLocaleString()}`);
} else { console.error('unknown command'); process.exit(2); }
