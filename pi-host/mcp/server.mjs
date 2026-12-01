#!/usr/bin/env node
// Pi Control connector: a remote MCP server (Streamable HTTP, JSON replies)
// with its own small OAuth 2.1 authorization server, so the owner's Claude
// app (claude.ai / phone / voice) can check this Pi and hand jobs to Claude
// Code. Listens on 127.0.0.1 only; Caddy forwards the public paths.
// No dependencies beyond Node itself. Secrets never go to logs or replies.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import net from 'node:net';

const PORT = Number(process.env.PI_MCP_PORT || 5030);
const PUBLIC = (process.env.PI_MCP_PUBLIC_URL || 'https://videopilot.duckdns.org').replace(/\/+$/, '');
const RESOURCE = `${PUBLIC}/mcp`;
const STATE = process.env.PI_MCP_STATE || '/opt/pi-mcp/state';
const VERSION = '1.0.0';
// Claude's hosted apps use exactly this callback (claude.com kept as a spare).
const REDIRECTS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
// Anthropic's published outbound ranges (platform.claude.com/docs/en/api/ip-addresses).
// Only these may call /mcp, /oauth/token and /oauth/register. Empty = no IP lock.
const IP_ALLOW = (process.env.PI_MCP_IP_ALLOW ?? '160.79.104.0/21,153.61.208.0/20')
  .split(',').map((s) => s.trim()).filter(Boolean);
const ACCESS_TTL = 3600;
const REFRESH_TTL = 90 * 86400;
const CODE_TTL = 120;
const PENDING_TTL = 600;
const MAX_FAILS = 5;
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const P = {
  config: path.join(STATE, 'config.json'),
  oauth: path.join(STATE, 'oauth.json'),
  jobs: path.join(STATE, 'jobs.json'),
  logs: path.join(STATE, 'logs'),
};
fs.mkdirSync(P.logs, { recursive: true, mode: 0o700 });

// ---------- small helpers ----------
const now = () => Math.floor(Date.now() / 1000);
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('base64url');
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  fs.writeSync(fd, JSON.stringify(data, null, 1));
  fs.fsyncSync(fd); fs.closeSync(fd);
  fs.renameSync(tmp, file);
}
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Rotating JSON-lines log: 2 MB per file, 5 old files kept.
function log(file, entry) {
  const f = path.join(P.logs, file);
  try {
    if (fs.existsSync(f) && fs.statSync(f).size > 2 * 1024 * 1024) {
      for (let i = 4; i >= 1; i--) if (fs.existsSync(`${f}.${i}`)) fs.renameSync(`${f}.${i}`, `${f}.${i + 1}`);
      fs.renameSync(f, `${f}.1`);
    }
    fs.appendFileSync(f, `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
  } catch (e) { console.error('log failed', e.message); }
}

// Strip anything that looks like a credential before it leaves the Pi.
function redact(text) {
  return String(text ?? '')
    .replace(/sk-ant-[A-Za-z0-9_-]{10,}/g, '[secret removed]')
    .replace(/\b(gh[opusr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[secret removed]')
    .replace(/\bpmc_(at|rt)_[A-Za-z0-9_-]+/g, '[secret removed]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi, '$1[secret removed]')
    .replace(/((?:token|secret|password|passphrase|api[_-]?key|private[_-]?key)["']?\s*[=:]\s*["']?)[^\s"',;]{6,}/gi, '$1[secret removed]');
}

// ---------- client IP, allowlist, rate limits ----------
function clientIp(req) {
  let ip = req.socket.remoteAddress || '';
  ip = ip.replace(/^::ffff:/, '');
  // Only Caddy (on this machine) is trusted to say who the real client is.
  if ((ip === '127.0.0.1' || ip === '::1') && req.headers['x-forwarded-for']) {
    const parts = String(req.headers['x-forwarded-for']).split(',');
    ip = parts[parts.length - 1].trim().replace(/^::ffff:/, '');
    return { ip, local: false };
  }
  return { ip, local: ip === '127.0.0.1' || ip === '::1' };
}
function ipv4ToInt(ip) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (!m) return null;
  const n = m.slice(1).map(Number);
  if (n.some((x) => x > 255)) return null;
  return ((n[0] << 24) >>> 0) + (n[1] << 16) + (n[2] << 8) + n[3];
}
function inCidr(ip, cidr) {
  const [base, bitsS] = cidr.split('/');
  const a = ipv4ToInt(ip); const b = ipv4ToInt(base); const bits = Number(bitsS ?? 32);
  if (a == null || b == null) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}
const ipAllowed = (c) => c.local || IP_ALLOW.length === 0 || IP_ALLOW.some((r) => inCidr(c.ip, r));

const buckets = new Map();
function rateOk(key, perMinute) {
  const t = Date.now();
  let b = buckets.get(key);
  if (!b) { b = { tokens: perMinute, at: t }; buckets.set(key, b); }
  b.tokens = Math.min(perMinute, b.tokens + ((t - b.at) / 60000) * perMinute);
  b.at = t;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}
setInterval(() => { const cut = Date.now() - 600000; for (const [k, b] of buckets) if (b.at < cut) buckets.delete(k); }, 300000).unref();

// ---------- OAuth state ----------
let oauth = readJson(P.oauth, { clients: {}, tokens: {} });
oauth.clients ||= {}; oauth.tokens ||= {};
const codes = new Map();   // hash(code) -> grant info (memory only, 2 minutes)
const pending = new Map(); // consent page id -> request (memory only, 10 minutes)
function saveOauth() {
  const t = now();
  for (const [h, tok] of Object.entries(oauth.tokens)) if (tok.exp < t) delete oauth.tokens[h];
  // Drop clients that never got a token within a day, and cap the list.
  const used = new Set(Object.values(oauth.tokens).map((x) => x.client));
  for (const [id, c] of Object.entries(oauth.clients)) {
    if (!used.has(id) && t - (c.lastUsed || c.created) > 86400) delete oauth.clients[id];
  }
  writeJson(P.oauth, oauth);
}
const config = () => readJson(P.config, {});
function saveConfig(patch) { writeJson(P.config, { ...config(), ...patch }); }

function issueTokens(client, grant) {
  const access = `pmc_at_${rand()}`;
  const refresh = `pmc_rt_${rand()}`;
  const t = now();
  oauth.tokens[sha(access)] = { type: 'access', client, grant, exp: t + ACCESS_TTL, resource: RESOURCE };
  oauth.tokens[sha(refresh)] = { type: 'refresh', client, grant, exp: t + REFRESH_TTL, resource: RESOURCE };
  if (oauth.clients[client]) oauth.clients[client].lastUsed = t;
  saveOauth();
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: 'pi' };
}
function checkBearer(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  if (!m) return { ok: false, why: 'missing' };
  const tok = oauth.tokens[sha(m[1])];
  if (!tok || tok.type !== 'access') return { ok: false, why: 'invalid' };
  if (tok.exp < now()) return { ok: false, why: 'expired' };
  if (tok.resource !== RESOURCE) return { ok: false, why: 'wrong-audience' };
  if (!oauth.clients[tok.client]) return { ok: false, why: 'client-gone' };
  return { ok: true, client: tok.client };
}
function resourceOk(r) {
  if (!r) return true;
  const v = String(r).replace(/\/+$/, '');
  return v === RESOURCE || v === PUBLIC;
}

// ---------- HTTP plumbing ----------
function send(res, status, body, headers = {}) {
  const isObj = body !== null && typeof body === 'object';
  const data = isObj ? JSON.stringify(body) : String(body ?? '');
  res.writeHead(status, {
    'Content-Type': isObj ? 'application/json' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(data);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function parseForm(body, type) {
  if (/application\/json/i.test(type || '')) { try { return JSON.parse(body || '{}'); } catch { return {}; } }
  return Object.fromEntries(new URLSearchParams(body));
}
const oauthErr = (res, status, error, desc) => send(res, status, { error, error_description: desc });

const prmUrl = `${PUBLIC}/.well-known/oauth-protected-resource/mcp`;
const protectedResource = {
  resource: RESOURCE,
  authorization_servers: [PUBLIC],
  scopes_supported: ['pi'],
  bearer_methods_supported: ['header'],
  resource_name: 'Pi Control',
};
const asMetadata = {
  issuer: PUBLIC,
  authorization_endpoint: `${PUBLIC}/oauth/authorize`,
  token_endpoint: `${PUBLIC}/oauth/token`,
  registration_endpoint: `${PUBLIC}/oauth/register`,
  revocation_endpoint: `${PUBLIC}/oauth/revoke`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
  revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
  scopes_supported: ['pi'],
};

// ---------- OAuth endpoints ----------
async function register(req, res) {
  let meta;
  try { meta = JSON.parse(await readBody(req, 16384) || '{}'); } catch { return oauthErr(res, 400, 'invalid_client_metadata', 'Body must be JSON.'); }
  const uris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris : [];
  if (!uris.length || !uris.every((u) => REDIRECTS.includes(u))) {
    return oauthErr(res, 400, 'invalid_redirect_uri', 'Only Claude\'s own callback address is accepted.');
  }
  if (Object.keys(oauth.clients).length >= 50) saveOauth();
  if (Object.keys(oauth.clients).length >= 50) return oauthErr(res, 400, 'invalid_client_metadata', 'Too many registered clients.');
  const method = ['client_secret_post', 'client_secret_basic'].includes(meta.token_endpoint_auth_method) ? meta.token_endpoint_auth_method : 'none';
  const id = `pmc_client_${rand(16)}`;
  const t = now();
  const out = {
    client_id: id, client_id_issued_at: t,
    client_name: String(meta.client_name || 'Claude').slice(0, 80),
    redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    token_endpoint_auth_method: method,
  };
  const rec = { name: out.client_name, redirect_uris: uris, method, created: t };
  if (method !== 'none') {
    const secret = rand();
    rec.secretHash = sha(secret);
    out.client_secret = secret; out.client_secret_expires_at = 0;
  }
  oauth.clients[id] = rec;
  saveOauth();
  return send(res, 201, out);
}

function page(res, status, title, inner) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#f6f4ef;--card:#fff;--ink:#1d1d1f;--mute:#6b6b70;--line:#d9d6cf;--go:#1f6f43;--warn:#a1301e}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--card:#1f1f23;--ink:#f2f2f3;--mute:#a0a0a8;--line:#34343a;--go:#3aa56a;--warn:#ff7a62}}
body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.45 system-ui,-apple-system,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px;box-sizing:border-box}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:24px;max-width:420px;width:100%}
h1{font-size:21px;margin:0 0 8px}p{margin:8px 0;color:var(--mute)}b{color:var(--ink)}
input{width:100%;box-sizing:border-box;font:inherit;padding:12px;border-radius:10px;border:1px solid var(--line);background:transparent;color:inherit;margin:12px 0}
.row{display:flex;gap:10px}button{flex:1;font:inherit;font-weight:600;padding:12px;border-radius:10px;border:1px solid var(--line);background:transparent;color:inherit}
button.go{background:var(--go);border-color:var(--go);color:#fff}.err{color:var(--warn)}
</style></head><body><div class="card">${inner}</div></body></html>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://claude.ai https://claude.com; frame-ancestors 'none'; base-uri 'none'",
  });
  res.end(html);
}
function redirectWith(res, uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, v);
  res.writeHead(302, { Location: u.toString(), 'Cache-Control': 'no-store' });
  res.end();
}
function consentForm(id, req, msg) {
  const c = oauth.clients[req.client];
  return `<h1>Let Claude control your Pi?</h1>
<p><b>${escapeHtml(c?.name || 'Claude')}</b> is asking to use Pi Control: check the Pi's health and start Claude Code jobs on it.</p>
<p>After you allow it, the answer goes back to <b>${escapeHtml(new URL(req.redirect).host)}</b>.</p>
${msg ? `<p class="err">${escapeHtml(msg)}</p>` : ''}
<form method="post" action="/oauth/authorize">
<input type="hidden" name="request" value="${escapeHtml(id)}">
<input type="password" name="passphrase" placeholder="Owner passphrase" autocomplete="current-password" autofocus>
<div class="row"><button type="submit" name="action" value="deny">Deny</button><button class="go" type="submit" name="action" value="allow">Allow</button></div>
</form>`;
}

async function authorizeGet(req, res, url) {
  const q = Object.fromEntries(url.searchParams);
  const client = oauth.clients[q.client_id];
  if (!client) return page(res, 400, 'Pi Control', '<h1>Unknown app</h1><p>This sign-in link is not from a registered app. Start again from Claude.</p>');
  if (!q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) {
    return page(res, 400, 'Pi Control', '<h1>Wrong return address</h1><p>This sign-in link does not match the app. Start again from Claude.</p>');
  }
  if (q.response_type !== 'code') return redirectWith(res, q.redirect_uri, { error: 'unsupported_response_type', state: q.state });
  if (!q.code_challenge || q.code_challenge_method !== 'S256') {
    return redirectWith(res, q.redirect_uri, { error: 'invalid_request', error_description: 'PKCE S256 required', state: q.state });
  }
  if (!resourceOk(q.resource)) return redirectWith(res, q.redirect_uri, { error: 'invalid_target', state: q.state });
  const cfg = config();
  if (!cfg.passphrase) return page(res, 503, 'Pi Control', '<h1>Not set up yet</h1><p>Set the owner passphrase on the Pi first: <b>sudo pi-mcp set-passphrase</b></p>');
  if (cfg.locked) return page(res, 423, 'Pi Control', '<h1>Sign-in locked</h1><p>Too many wrong passphrases. Unlock it on the Pi: <b>sudo pi-mcp unlock</b></p>');
  for (const [k, v] of pending) if (v.exp < now()) pending.delete(k);
  if (pending.size > 100) return page(res, 429, 'Pi Control', '<h1>Too many open sign-ins</h1><p>Try again in a few minutes.</p>');
  const id = rand(24);
  pending.set(id, {
    client: q.client_id, redirect: q.redirect_uri, state: q.state, challenge: q.code_challenge,
    resource: q.resource || RESOURCE, exp: now() + PENDING_TTL,
  });
  return page(res, 200, 'Pi Control', consentForm(id, pending.get(id)));
}

function scryptCheck(pass, rec) {
  return new Promise((resolve) => {
    crypto.scrypt(String(pass), Buffer.from(rec.salt, 'base64'), 64, { N: rec.N, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }, (err, key) => {
      resolve(!err && crypto.timingSafeEqual(key, Buffer.from(rec.hash, 'base64')));
    });
  });
}

async function authorizePost(req, res, ctx) {
  const f = parseForm(await readBody(req, 8192), req.headers['content-type']);
  const reqInfo = pending.get(f.request);
  if (!reqInfo || reqInfo.exp < now()) { pending.delete(f.request); return page(res, 400, 'Pi Control', '<h1>This sign-in expired</h1><p>Start again from Claude.</p>'); }
  if (f.action === 'deny') {
    pending.delete(f.request);
    ctx.auth = 'consent-denied';
    return redirectWith(res, reqInfo.redirect, { error: 'access_denied', state: reqInfo.state, iss: PUBLIC });
  }
  const cfg = config();
  if (cfg.locked || !cfg.passphrase) { ctx.auth = 'locked'; return page(res, 423, 'Pi Control', '<h1>Sign-in locked</h1><p>Unlock it on the Pi: <b>sudo pi-mcp unlock</b></p>'); }
  const good = await scryptCheck(f.passphrase || '', cfg.passphrase);
  if (!good) {
    const fails = (cfg.failures || 0) + 1;
    const locked = fails >= MAX_FAILS;
    saveConfig({ failures: fails, locked, lockedAt: locked ? new Date().toISOString() : undefined });
    ctx.auth = locked ? 'passphrase-wrong-now-locked' : 'passphrase-wrong';
    if (locked) { pending.clear(); return page(res, 423, 'Pi Control', '<h1>Sign-in locked</h1><p>Too many wrong passphrases. Unlock it on the Pi: <b>sudo pi-mcp unlock</b></p>'); }
    return page(res, 401, 'Pi Control', consentForm(f.request, reqInfo, `Wrong passphrase. ${MAX_FAILS - fails} tries left before sign-in locks.`));
  }
  saveConfig({ failures: 0 });
  pending.delete(f.request);
  const code = rand();
  codes.set(sha(code), { ...reqInfo, exp: now() + CODE_TTL, grant: rand(12) });
  ctx.auth = 'consent-granted';
  return redirectWith(res, reqInfo.redirect, { code, state: reqInfo.state, iss: PUBLIC });
}

function clientAuth(req, f) {
  let id = f.client_id; let secret = f.client_secret;
  const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
  if (basic) {
    const [u, p] = Buffer.from(basic[1], 'base64').toString().split(':');
    id = decodeURIComponent(u || ''); secret = decodeURIComponent(p || '');
  }
  const c = oauth.clients[id];
  if (!c) return null;
  if (c.secretHash && !(secret && safeEq(sha(secret), c.secretHash))) return null;
  return id;
}

async function token(req, res, ctx) {
  const f = parseForm(await readBody(req, 16384), req.headers['content-type']);
  const client = clientAuth(req, f);
  if (!client) { ctx.auth = 'client-auth-failed'; return oauthErr(res, 401, 'invalid_client', 'Unknown client or wrong secret.'); }
  if (f.grant_type === 'authorization_code') {
    const h = sha(f.code || '');
    const g = codes.get(h);
    codes.delete(h); // single use
    if (!g || g.exp < now() || g.client !== client) { ctx.auth = 'bad-code'; return oauthErr(res, 400, 'invalid_grant', 'Code is invalid or expired.'); }
    if (f.redirect_uri && f.redirect_uri !== g.redirect) { ctx.auth = 'bad-redirect'; return oauthErr(res, 400, 'invalid_grant', 'redirect_uri mismatch.'); }
    const v = String(f.code_verifier || '');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(v) || !safeEq(sha(v), g.challenge)) { ctx.auth = 'bad-pkce'; return oauthErr(res, 400, 'invalid_grant', 'PKCE check failed.'); }
    if (!resourceOk(f.resource)) { ctx.auth = 'bad-resource'; return oauthErr(res, 400, 'invalid_target', 'Unknown resource.'); }
    ctx.auth = 'token-issued';
    return send(res, 200, issueTokens(client, g.grant));
  }
  if (f.grant_type === 'refresh_token') {
    const h = sha(f.refresh_token || '');
    const t = oauth.tokens[h];
    if (!t || t.type !== 'refresh' || t.exp < now() || t.client !== client) { ctx.auth = 'bad-refresh'; return oauthErr(res, 400, 'invalid_grant', 'Refresh token is invalid or expired.'); }
    if (!resourceOk(f.resource)) { ctx.auth = 'bad-resource'; return oauthErr(res, 400, 'invalid_target', 'Unknown resource.'); }
    delete oauth.tokens[h]; // rotate
    ctx.auth = 'token-refreshed';
    return send(res, 200, issueTokens(client, t.grant));
  }
  return oauthErr(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
}

async function revoke(req, res, ctx) {
  const f = parseForm(await readBody(req, 8192), req.headers['content-type']);
  const client = clientAuth(req, f);
  const t = oauth.tokens[sha(f.token || '')];
  if (client && t && t.client === client) {
    for (const [h, x] of Object.entries(oauth.tokens)) if (x.grant === t.grant) delete oauth.tokens[h];
    saveOauth();
    ctx.auth = 'revoked';
  }
  return send(res, 200, {});
}

// ---------- system status (no Claude involved) ----------
function run(cmd, args, timeout = 1500) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, encoding: 'utf8' }, (err, stdout) => resolve({ ok: !err, out: (stdout || '').trim(), code: err?.code }));
  });
}
const readFile = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
function fmtDur(sec) {
  sec = Math.round(sec);
  const d = Math.floor(sec / 86400); const h = Math.floor((sec % 86400) / 3600); const m = Math.floor((sec % 3600) / 60); const s = sec % 60;
  if (d) return `${d} day${d > 1 ? 's' : ''} ${h} hour${h !== 1 ? 's' : ''}`;
  if (h) return `${h} hour${h > 1 ? 's' : ''} ${m} min`;
  if (m) return `${m} min ${s} s`;
  return `${s} s`;
}
const fmtTime = (ms) => new Date(ms).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' });
function diskUse(p) {
  try { const s = fs.statfsSync(p); const used = 1 - s.bavail / s.blocks; return Math.round(used * 100); } catch { return null; }
}
async function httpUp(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1200), redirect: 'manual' });
    return r.status < 500;
  } catch { return false; }
}

async function piStatus() {
  const [thr, sys, user, vp] = await Promise.all([
    run('vcgencmd', ['get_throttled']),
    run('systemctl', ['is-active', 'video-pilot.service', 'ai-room.service']),
    brokerCall({ op: 'user-status' }, 3000),
    httpUp(5001),
  ]);
  const temp = Number(readFile('/sys/class/thermal/thermal_zone0/temp')) / 1000;
  const load = readFile('/proc/loadavg').split(' ').slice(0, 3).map(Number);
  const mem = Object.fromEntries(readFile('/proc/meminfo').split('\n').map((l) => { const m = /^(\w+):\s+(\d+)/.exec(l); return m ? [m[1], Number(m[2])] : null; }).filter(Boolean));
  const memUsed = (mem.MemTotal - mem.MemAvailable) / 1048576; const memTotal = mem.MemTotal / 1048576;
  const uptime = Number(readFile('/proc/uptime').split(' ')[0]);
  const dataDisk = diskUse('/srv/pi-data'); const osDisk = diskUse('/media/root-ro'); const ramRoot = diskUse('/');
  const readOnly = /^\S+ \/ overlay /m.test(readFile('/proc/mounts'));
  const [vpState, airState] = sys.out.split('\n');
  let u = {};
  try { u = JSON.parse(user.out); } catch { /* helper missing */ }
  const ap = await brokerCall({ op: 'approvals' }, 2000);
  const pendingApprovals = (ap.list || []).filter((a) => a.status === 'pending').length;

  const problems = []; const notes = [];
  // Throttling bits from vcgencmd get_throttled.
  const tv = parseInt((/0x[0-9a-f]+/i.exec(thr.out) || ['0x0'])[0], 16);
  const nowFlags = []; const pastFlags = [];
  if (tv & 0x1) nowFlags.push('under-voltage'); if (tv & 0x2) nowFlags.push('frequency capped');
  if (tv & 0x4) nowFlags.push('throttled'); if (tv & 0x8) nowFlags.push('soft temperature limit');
  if (tv & 0x10000) pastFlags.push('under-voltage'); if (tv & 0x20000) pastFlags.push('frequency capping');
  if (tv & 0x40000) pastFlags.push('throttling'); if (tv & 0x80000) pastFlags.push('soft temperature limit');
  if (!thr.ok) notes.push('Could not read the throttle state.');
  if (nowFlags.length) problems.push(`Right now: ${nowFlags.join(', ')}.`);
  if (temp >= 75) problems.push(`CPU is hot at ${temp.toFixed(0)}°C.`);
  if (dataDisk >= 90) problems.push(`Data disk is ${dataDisk}% full.`);
  if (osDisk >= 90) problems.push(`OS card is ${osDisk}% full.`);
  if (ramRoot >= 80) problems.push(`The in-memory system layer is ${ramRoot}% full (cleared on reboot).`);
  if (memUsed / memTotal > 0.9) problems.push('Memory is over 90% used.');
  if (!readOnly) problems.push('Read-only protection is OFF.');

  const svc = [];
  const ok = (name, good, detail) => { svc.push(`${name} ${good ? 'OK' : 'DOWN'}${detail ? ` (${detail})` : ''}`); if (!good) problems.push(`${name} is not healthy${detail ? ` (${detail})` : ''}.`); };
  ok('Video Pilot', vpState === 'active' && vp, vpState !== 'active' ? vpState : (vp ? '' : 'not answering'));
  ok('AI Room', airState === 'active', airState !== 'active' ? airState : '');
  ok('Caddy', u.caddy === 'active', u.caddy && u.caddy !== 'active' ? u.caddy : (u.caddy ? '' : 'unknown'));
  // Backup: daily timer plus the last run.
  let backupGood = u.backupTimer === 'active';
  let backupDetail = '';
  if (u.lastBackupAt) {
    const age = Date.now() / 1000 - u.lastBackupAt;
    backupDetail = `last ran ${fmtTime(u.lastBackupAt * 1000)}`;
    if (u.lastBackupResult && u.lastBackupResult !== 'success') { backupGood = false; backupDetail += `, result ${u.lastBackupResult}`; }
    if (age > 36 * 3600) { backupGood = false; backupDetail += ', over 36 hours ago'; }
  } else { backupDetail = 'no record of a run'; }
  if (u.backupTimer && u.backupTimer !== 'active') backupDetail = `timer ${u.backupTimer}; ${backupDetail}`;
  ok('Backup', backupGood, backupDetail);
  if (u.claudeRc && u.claudeRc !== 'active') notes.push(`Claude Remote Control is ${u.claudeRc}.`);
  if (u.tokenSetAt) {
    const left = Math.floor((u.tokenSetAt + 365 * 86400 - Date.now() / 1000) / 86400);
    if (left < 30) problems.push(`The Claude Code job token expires in about ${left} days; renew it with sudo pi-mcp set-claude-token.`);
  } else notes.push('No Claude Code job token is set, so run_task will not work yet.');

  const head = problems.length ? `Pi needs attention: ${problems.join(' ')}` : 'Pi is healthy.';
  const vitals = `CPU ${temp.toFixed(0)}°C, load ${load[0].toFixed(2)} on ${os.cpus().length} cores, memory ${memUsed.toFixed(1)} of ${memTotal.toFixed(1)} GB used, data disk ${dataDisk}% full, OS card ${osDisk}% full. Up ${fmtDur(uptime)}.`;
  const throttle = nowFlags.length ? '' : (pastFlags.length ? `No throttling right now, but since boot there was ${pastFlags.join(', ')}.` : 'No throttling or under-voltage since boot.');
  if (ap.error) problems.push(`The Pi Control guard (broker) is not answering: ${ap.error}.`);
  if (pendingApprovals) notes.push(`${pendingApprovals} approval request${pendingApprovals > 1 ? 's are' : ' is'} waiting for the owner.`);
  const head2 = problems.length ? `Pi needs attention: ${problems.join(' ')}` : 'Pi is healthy.';
  return [head2, vitals, throttle, `${svc.join(', ')}.`, readOnly ? 'Read-only protection is on.' : '', ...notes].filter(Boolean).join(' ');
}

// ---------- Claude Code jobs (started and sandboxed by the root broker) ----------
const BROKER = '/run/pi-mcp/server.sock';
function brokerCall(req, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const s = net.connect(BROKER); let buf = '';
    const t = setTimeout(() => { s.destroy(); resolve({ error: 'the Pi guard did not answer' }); }, timeoutMs);
    s.on('error', (e) => { clearTimeout(t); resolve({ error: `the Pi guard is not running (${e.code})` }); });
    s.on('connect', () => s.write(`${JSON.stringify(req)}\n`));
    s.on('data', (c) => { buf += c; });
    s.on('close', () => { clearTimeout(t); try { resolve(JSON.parse(buf.split('\n')[0])); } catch { resolve({ error: 'unreadable answer from the Pi guard' }); } });
  });
}
const jobMinutes = () => Math.min(Math.max(Number(config().jobTimeoutMin) || 20, 1), 60);
let jobsDb = readJson(P.jobs, { nextId: 1, jobs: [] });
let current = null; // { id, sock }
const queue = [];   // tasks waiting to be resumed after an approval
// Anything still "running" from before a restart was stopped with the service.
for (const j of jobsDb.jobs) if (j.status === 'running') { j.status = 'failed'; j.result = 'Interrupted: the connector restarted while this task was running.'; j.endedAt = j.endedAt || Date.now(); }
const saveJobs = () => { jobsDb.jobs = jobsDb.jobs.slice(-100); writeJson(P.jobs, jobsDb); };
saveJobs();

const findJob = (id) => {
  const n = Number(String(id ?? '').replace(/[^0-9]/g, ''));
  return jobsDb.jobs.find((j) => j.id === n);
};
const statusWord = { running: 'still running', done: 'done', failed: 'failed', timed_out: 'timed out', cancelled: 'cancelled',
  waiting_approval: 'waiting for your approval', approval_denied: 'stopped because you denied the approval', approval_expired: 'stopped because the approval expired' };
const oneLine = (s, n = 140) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const elapsedOf = (j) => (j.runMs || 0) + (j.status === 'running' && j.segStart ? Date.now() - j.segStart : 0);

function startJob(request, freshFlag) {
  if (current) {
    const j = findJob(current.id);
    return `Task ${j.id} is still running (${fmtDur(elapsedOf(j) / 1000)} so far), so I did not start a new one. Its request: "${oneLine(j.request, 100)}". Check it with get_task_result, or cancel it first.`;
  }
  const fresh = Boolean(freshFlag) || /\bfresh\b/i.test(request);
  const prev = fresh ? null : [...jobsDb.jobs].reverse().find((j) => j.sessionId);
  const job = {
    id: jobsDb.nextId++, request: String(request).slice(0, 4000), status: 'running', startedAt: Date.now(), runMs: 0, segments: 0,
    fresh, resumedFrom: prev ? prev.id : null, sessionId: prev ? prev.sessionId : crypto.randomUUID(),
  };
  jobsDb.jobs.push(job);
  runSegment(job, job.request, Boolean(prev));
  return `Started task ${job.id}${prev ? `, continuing the Claude Code session from task ${prev.id}` : ' in a fresh Claude Code session'}. It runs in the background for up to ${jobMinutes()} minutes. Ask for get_task_result with task ${job.id} in about a minute.`;
}

function runSegment(job, prompt, resume) {
  job.status = 'running'; job.segments = (job.segments || 0) + 1; job.segStart = Date.now(); job.approval = null;
  saveJobs();
  const s = net.connect(BROKER); let buf = '';
  current = { id: job.id, sock: s };
  s.on('error', () => {});
  s.on('connect', () => s.write(`${JSON.stringify({ op: 'start', task: job.id, segment: job.segments, mode: resume ? 'resume' : 'new', sessionId: job.sessionId, minutes: jobMinutes(), prompt })}\n`));
  s.on('data', (c) => { buf += c; });
  s.on('close', () => { let r; try { r = JSON.parse(buf.trim().split('\n').pop()); } catch { r = { error: 'the Pi guard stopped answering' }; } finishSegment(job, r).catch((e) => console.error(e)); });
  log('jobs.log', { event: 'start', job: job.id, segment: job.segments, resume, chars: prompt.length });
}

async function finishSegment(job, r) {
  current = null;
  job.runMs = (job.runMs || 0) + (Date.now() - job.segStart); job.segStart = null; job.endedAt = Date.now();
  if (r.error && !r.done) {
    job.status = 'failed'; job.result = `The task could not run: ${r.error}.`;
  } else {
    const out = String(r.stdout || '');
    let c = null;
    try { c = JSON.parse(out.trim()); } catch {
      const m = out.trim().split('\n').reverse().find((l) => l.startsWith('{'));
      try { c = m ? JSON.parse(m) : null; } catch { c = null; }
    }
    if (Array.isArray(c)) c = c.reverse().find((x) => x.type === 'result') || null;
    if (c?.session_id) job.sessionId = c.session_id;
    if (typeof c?.total_cost_usd === 'number') job.costUsd = Math.round(c.total_cost_usd * 1000) / 1000;
    if (r.cancelled) job.status = 'cancelled';
    else if (r.timedOut) job.status = 'timed_out';
    else if (c && c.is_error === false) job.status = 'done';
    else job.status = 'failed';
    let text = c?.result || (Array.isArray(c?.errors) ? c.errors.join(' ') : '') || '';
    if (c?.api_error_status === 401) text = 'Claude Code could not sign in: the job token on the Pi was rejected (expired, revoked, or pasted incompletely). The owner needs to run claude setup-token and then sudo pi-mcp set-claude-token.';
    if (!text && r.code === 3) text = 'No Claude Code job token is set on the Pi. The owner needs to run: sudo pi-mcp set-claude-token';
    if (job.status === 'timed_out') text = `The task hit the ${jobMinutes()} minute limit and was stopped. ${text ? `Its last words: ${oneLine(text, 300)}` : 'Ask for a follow-up to continue where it stopped.'}`;
    if (!text && job.status === 'cancelled') text = 'The task was cancelled.';
    if (!text) text = `Claude Code ended without an answer (exit ${r.code}). ${oneLine(r.stderr, 300)}`;
    if (c?.subtype === 'error_max_turns') text = `Claude Code hit its step limit. ${text}`;
    job.result = redact(text).slice(0, 6000);
  }
  // Anything held for approval during this run?
  if (job.status === 'done' || job.status === 'failed') {
    const a = await brokerCall({ op: 'approvals' });
    const pend = (a.list || []).filter((x) => x.task === job.id && x.status === 'pending');
    if (pend.length) { job.status = 'waiting_approval'; job.approval = pend[pend.length - 1].id; }
  }
  saveJobs();
  log('jobs.log', { event: 'end', job: job.id, segment: job.segments, status: job.status, exit: r.code, secs: Math.round((r.elapsed || 0) / 1000), cost: job.costUsd, approval: job.approval });
  drainQueue();
}

function drainQueue() {
  if (current || !queue.length) return;
  const { job, prompt } = queue.shift();
  if (job.status !== 'waiting_approval' && job.status !== 'queued') return drainQueue();
  runSegment(job, prompt, true);
}

// Watch for the owner's answer to a waiting task's approval.
async function watchApprovals() {
  const waiting = jobsDb.jobs.filter((j) => j.status === 'waiting_approval' && j.approval);
  if (!waiting.length) return;
  const r = await brokerCall({ op: 'approvals' });
  if (!r.list) return;
  for (const j of waiting) {
    const a = r.list.find((x) => x.id === j.approval);
    if (!a || a.status === 'pending') continue;
    if (a.status === 'approved') {
      const items = a.items.map((i) => `- ${i.display.split('\n')[0]}`).join('\n');
      j.status = 'queued'; j.result = `${j.result || ''} (Approval #${a.id} was granted; resuming.)`;
      queue.push({ job: j, prompt: `The owner APPROVED approval #${a.id}. Run exactly the approved action(s) again now, unchanged (same command text, same folder):\n${items}\nThen carry on and finish the original task: "${oneLine(j.request, 600)}". End with a short spoken-style summary of everything you did in this task.` });
      log('jobs.log', { event: 'approval-granted', job: j.id, approval: a.id });
    } else {
      j.status = a.status === 'denied' ? 'approval_denied' : 'approval_expired';
      j.result = `${j.result || ''} The owner ${a.status === 'denied' ? 'denied' : 'did not answer'} approval #${a.id}, so that was not done.`.trim();
      log('jobs.log', { event: `approval-${a.status}`, job: j.id, approval: a.id });
    }
  }
  saveJobs();
  drainQueue();
}
setInterval(() => watchApprovals().catch(() => {}), 4000).unref();

const fmtClock = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
async function approvalLines(task) {
  const r = await brokerCall({ op: 'approvals' });
  return (r.list || []).filter((a) => a.task === task && a.status === 'pending').map((a) =>
    `Waiting for your approval #${a.id} (expires at ${fmtClock(a.expiresAt)}): ${a.items.map((i) => `${oneLine(i.display.split('\n')[0], 120)}. ${i.consequence}`).join(' Also: ')} Approve or deny it on the portal's Approvals page, or on the Pi with sudo pi-mcp approve ${a.id}.`);
}
async function alsoDidLine(task) {
  const r = await brokerCall({ op: 'alsodid', task });
  const list = (r.list || []).slice(-8);
  return list.length ? `Also did outside the app repos: ${list.map((x) => `${oneLine(x.did, 120)} (undo: ${oneLine(x.undo, 120)})`).join('; ')}.` : '';
}
async function describeJob(j) {
  const secs = elapsedOf(j) / 1000;
  if (j.status === 'running') return `Task ${j.id} is still running, ${fmtDur(secs)} so far${j.segments > 1 ? ' (resumed after an approval)' : ''}. Check again in about a minute.`;
  if (j.status === 'queued') return `Task ${j.id} was approved and is waiting to resume (another task is running).`;
  let s = `Task ${j.id} ${statusWord[j.status] || j.status} after ${fmtDur(secs)} of work. ${j.result || ''}`;
  if (j.status === 'waiting_approval') s += ` ${(await approvalLines(j.id)).join(' ')}`;
  const also = await alsoDidLine(j.id);
  if (also) s += ` ${also}`;
  return s;
}
async function getResult(id, wait) {
  const j = findJob(id);
  if (!j) return { text: `I could not find a task with ID ${id}.`, err: true };
  const until = Date.now() + Math.min(Math.max(Number(wait) || 0, 0), 90) * 1000;
  while ((j.status === 'running' || j.status === 'queued') && Date.now() < until) await new Promise((r) => setTimeout(r, 1000));
  return { text: await describeJob(j) };
}
function listRecent() {
  const list = jobsDb.jobs.slice(-10).reverse();
  if (!list.length) return 'The Pi has not run any tasks yet.';
  return list.map((j) => `Task ${j.id}, ${fmtTime(j.startedAt)}, ${statusWord[j.status] || j.status}${j.status === 'waiting_approval' ? ` (approval #${j.approval})` : ''}: "${oneLine(j.request, 80)}" → ${j.status === 'running' ? 'in progress' : oneLine(j.result, 140)}`).join('\n');
}
async function listPending() {
  const r = await brokerCall({ op: 'approvals' });
  if (r.error) return { text: `I could not read the approvals: ${r.error}.`, err: true };
  const pend = (r.list || []).filter((a) => a.status === 'pending');
  if (!pend.length) return { text: 'No approvals are waiting.' };
  return { text: pend.map((a) => `Approval #${a.id} for task ${a.task}, expires at ${fmtClock(a.expiresAt)}. ${a.items.map((i) => `It wants to: ${oneLine(i.display, 300)}. Risk: ${i.consequence}${i.jobSays ? ` The job says: ${oneLine(i.jobSays, 200)}` : ''}`).join(' And: ')}`).join('\n') + '\nOnly the owner can answer these, on the portal Approvals page or with sudo pi-mcp approve or deny on the Pi.' };
}
async function cancelJob(id) {
  const j = findJob(id);
  if (!j) return { text: `I could not find a task with ID ${id}.`, err: true };
  if (j.status === 'waiting_approval' || j.status === 'queued') {
    j.status = 'cancelled'; j.result = `${j.result || ''} Cancelled while waiting for approval.`.trim(); saveJobs();
    const q = queue.findIndex((x) => x.job === j); if (q >= 0) queue.splice(q, 1);
    return { text: `Task ${j.id} is cancelled. Its approval request stays on the list until it expires; answering it now has no effect.` };
  }
  if (j.status !== 'running' || !current || current.id !== j.id) return { text: `Task ${j.id} is not running (it is ${statusWord[j.status] || j.status}).` };
  await brokerCall({ op: 'cancel', task: j.id }, 45000);
  log('jobs.log', { event: 'cancel', job: j.id });
  return { text: `Stopping task ${j.id}. It should show as cancelled within a few seconds.` };
}

// ---------- MCP ----------
const TOOLS = [
  {
    name: 'pi_status',
    title: 'Pi status',
    description: "Live health of the owner's Raspberry Pi: CPU temperature, load, memory, disk, uptime, throttling or under-voltage, read-only protection, and whether Video Pilot, AI Room, Caddy (the web front) and the daily backup are healthy. Fast (about 1 second). Use it for any quick 'how is the Pi' question.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'run_task',
    title: 'Run a task on the Pi',
    description: "Hand a bigger job to Claude Code on the Pi, such as 'figure out why Video Pilot is stuttering' or 'restart AI Room and check it came back'. Returns a task ID at once; the job runs in the background (up to 20 minutes by default), so check it later with get_task_result. By default it continues the previous Claude Code session, so follow-ups like 'now fix what you found' work; set fresh to true (or say 'fresh') for a clean start. One task at a time. Most work just runs. Actions that could cause real damage (lockout, data loss, boot, security, paid accounts) are held for the owner's approval: the task then shows 'waiting for your approval #N' and resumes by itself once the owner approves. A few things are never allowed (this connector, the approval system, backups, reading secrets).",
    inputSchema: {
      type: 'object',
      properties: {
        request: { type: 'string', description: 'What Claude Code should do, in plain English.' },
        fresh: { type: 'boolean', description: 'Start a new Claude Code session instead of continuing the last one. Default false.' },
      },
      required: ['request'], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'get_task_result',
    title: 'Get a task result',
    description: "Status of a task from run_task: running, done, failed, timed out, cancelled or waiting for the owner's approval, with elapsed time, Claude Code's final answer in plain language, any approval it is waiting for, and an 'also did' list of changes it made outside the app repos (with how to undo them). Optionally waits up to wait_seconds (max 90) for a running task to finish.",
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'The task ID, for example "12".' },
        wait_seconds: { type: 'number', description: 'Wait this long for it to finish before answering (0-90). Default 0.' },
      },
      required: ['job_id'], additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_recent_tasks',
    title: 'Recent tasks',
    description: "The last 10 tasks the Pi ran, newest first: ID, request, status, start time and a one-line result. Use it for 'what did the Pi last do?'.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_pending_approvals',
    title: 'Pending approvals',
    description: "Actions that Pi tasks want to take but that are held for the owner's approval: number, task, the exact command or change, the risk, and when it expires. Read-only: approvals can only be answered by the owner (portal Approvals page or on the Pi), never through this connector.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'cancel_task',
    title: 'Cancel a task',
    description: 'Stop a running task by its ID.',
    inputSchema: { type: 'object', properties: { job_id: { type: 'string', description: 'The task ID.' } }, required: ['job_id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

async function callTool(name, a = {}) {
  switch (name) {
    case 'pi_status': return { text: await piStatus() };
    case 'run_task': {
      const reqText = String(a.request || '').trim();
      if (!reqText) return { text: 'Please say what the task should do.', err: true };
      return { text: startJob(reqText, a.fresh) };
    }
    case 'get_task_result': return getResult(a.job_id, a.wait_seconds);
    case 'list_recent_tasks': return { text: listRecent() };
    case 'list_pending_approvals': return listPending();
    case 'cancel_task': return cancelJob(a.job_id);
    default: return null;
  }
}

async function handleRpc(msg, ctx) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return msg && 'id' in msg && !('result' in msg || 'error' in msg) ? { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32600, message: 'Invalid request' } } : null;
  }
  const isNote = !('id' in msg);
  const reply = (result) => (isNote ? null : { jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => (isNote ? null : { jsonrpc: '2.0', id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'initialize': {
      const want = msg.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'pi-control', title: 'Pi Control', version: VERSION },
        instructions: "Controls the owner's Raspberry Pi at home. pi_status answers quick health questions in about a second. For anything bigger use run_task (returns a task ID at once), then get_task_result to fetch the answer; follow-ups continue the same Claude Code session unless fresh is set. Risky actions are held for the owner's approval (list_pending_approvals shows them); you cannot approve them, only tell the owner. Replies are short plain text meant to be read aloud.",
      });
    }
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = msg.params?.name;
      ctx.tool = name;
      const r = await callTool(name, msg.params?.arguments || {});
      if (!r) return fail(-32602, `Unknown tool: ${name}`);
      return reply({ content: [{ type: 'text', text: redact(r.text) }], isError: Boolean(r.err) });
    }
    case 'resources/list': return reply({ resources: [] });
    case 'prompts/list': return reply({ prompts: [] });
    default:
      if (msg.method.startsWith('notifications/')) return null;
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

async function mcp(req, res, ctx) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Use POST' }, { Allow: 'POST' });
  const origin = req.headers.origin;
  if (origin && !/^https:\/\/(claude\.ai|claude\.com)$/.test(origin) && origin !== PUBLIC) { ctx.auth = 'bad-origin'; return send(res, 403, { error: 'Origin not allowed' }); }
  let body;
  try { body = JSON.parse(await readBody(req, 262144)); } catch (e) {
    if (e.status) throw e;
    return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  const headers = { 'MCP-Protocol-Version': String(req.headers['mcp-protocol-version'] || PROTOCOLS[0]) };
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleRpc(m, ctx)))).filter(Boolean);
    return out.length ? send(res, 200, out, headers) : send(res, 202, '', headers);
  }
  const out = await handleRpc(body, ctx);
  return out ? send(res, 200, out, headers) : send(res, 202, '', headers);
}

// ---------- router ----------
const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const c = clientIp(req);
  const url = new URL(req.url, PUBLIC);
  const p = url.pathname;
  const ctx = { auth: '-', tool: undefined };
  res.on('finish', () => {
    log('access.log', { ip: c.ip, m: req.method, path: p, status: res.statusCode, auth: ctx.auth, tool: ctx.tool, ms: Date.now() - started, ua: oneLine(req.headers['user-agent'] || '', 80) });
  });
  try {
    // Global ceiling, then per-area limits.
    if (!rateOk('global', 600)) { ctx.auth = 'rate-limited'; return send(res, 429, { error: 'Too many requests' }, { 'Retry-After': '30' }); }
    if (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp') {
      if (!rateOk(`meta:${c.ip}`, 60)) { ctx.auth = 'rate-limited'; return send(res, 429, { error: 'Too many requests' }); }
      return send(res, 200, protectedResource);
    }
    if (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/oauth-authorization-server/mcp') {
      if (!rateOk(`meta:${c.ip}`, 60)) { ctx.auth = 'rate-limited'; return send(res, 429, { error: 'Too many requests' }); }
      return send(res, 200, asMetadata);
    }
    if (p === '/oauth/authorize') {
      if (!rateOk(`authz:${c.ip}`, req.method === 'POST' ? 10 : 30)) { ctx.auth = 'rate-limited'; return send(res, 429, 'Too many tries. Wait a minute.'); }
      if (req.method === 'GET') return await authorizeGet(req, res, url);
      if (req.method === 'POST') return await authorizePost(req, res, ctx);
      return send(res, 405, 'Method not allowed');
    }
    if (p === '/oauth/token' || p === '/oauth/register' || p === '/oauth/revoke' || p === '/mcp') {
      if (!ipAllowed(c)) { ctx.auth = 'ip-blocked'; return send(res, 403, { error: 'Forbidden' }); }
      if (p === '/mcp') {
        if (!rateOk(`mcp:${c.ip}`, 120)) { ctx.auth = 'rate-limited'; return send(res, 429, { error: 'Too many requests' }, { 'Retry-After': '20' }); }
        const b = checkBearer(req);
        if (!b.ok) {
          ctx.auth = `bearer-${b.why}`;
          const extra = b.why === 'missing' ? '' : ', error="invalid_token"';
          return send(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': `Bearer resource_metadata="${prmUrl}"${extra}` });
        }
        ctx.auth = 'ok';
        return await mcp(req, res, ctx);
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'Use POST' }, { Allow: 'POST' });
      if (!rateOk(`oauth:${c.ip}`, 30)) { ctx.auth = 'rate-limited'; return send(res, 429, { error: 'Too many requests' }); }
      if (p === '/oauth/register') { ctx.auth = 'register'; return await register(req, res); }
      if (p === '/oauth/token') return await token(req, res, ctx);
      return await revoke(req, res, ctx);
    }
    return send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.status === 413 ? 'Too large' : 'Server error' });
    if (!e.status) console.error(e);
  }
});
server.requestTimeout = 300000;
server.headersTimeout = 20000;
server.listen(PORT, '127.0.0.1', () => {
  console.log(`pi-control MCP on 127.0.0.1:${PORT} for ${RESOURCE}; IP lock ${IP_ALLOW.length ? IP_ALLOW.join(',') : 'off'}`);
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(); setTimeout(() => process.exit(0), 500).unref(); });
