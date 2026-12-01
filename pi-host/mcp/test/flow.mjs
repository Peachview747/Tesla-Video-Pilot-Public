#!/usr/bin/env node
// End-to-end check of the Pi Control connector, acting like Claude's
// connector client: discovery, registration, consent, PKCE token exchange,
// MCP calls, refresh, and the ways it must refuse.
// Usage: PI_MCP_TEST_PASS=... node flow.mjs <base-url> [--tools] [--run "<request>"]
import crypto from 'node:crypto';

const BASE = (process.argv[2] || 'http://127.0.0.1:5030').replace(/\/$/, '');
const PASS = process.env.PI_MCP_TEST_PASS || '';
const HOST_HEADER = process.env.PI_MCP_TEST_FWD ? { 'X-Forwarded-For': process.env.PI_MCP_TEST_FWD } : {};
const args = process.argv.slice(3);
const CB = 'https://claude.ai/api/mcp/auth_callback';
let failures = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` - ${extra}` : ''}`); if (!cond) failures++; };
const b64u = (b) => Buffer.from(b).toString('base64url');

async function req(path, opts = {}) {
  const r = await fetch(BASE + path, { redirect: 'manual', ...opts, headers: { ...HOST_HEADER, ...(opts.headers || {}) } });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, headers: r.headers, text, json };
}
const rpc = (token, method, params, id = 1) => req('/mcp', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
});

// 1. Refusals without a token.
let r = await rpc(null, 'tools/list');
check('no token -> 401', r.status === 401);
const wa = r.headers.get('www-authenticate') || '';
check('401 points to resource metadata', /resource_metadata="https:\/\/[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/.test(wa), wa);
r = await rpc('pmc_at_madeup', 'tools/list');
check('made-up token -> 401', r.status === 401);
r = await req('/mcp', { method: 'GET' });
check('GET /mcp without token is refused', r.status === 401 || r.status === 405, String(r.status));

// 2. Discovery.
r = await req('/.well-known/oauth-protected-resource/mcp');
check('protected resource metadata', r.status === 200 && r.json?.resource?.endsWith('/mcp'), r.json?.resource);
r = await req('/.well-known/oauth-authorization-server');
const as = r.json || {};
check('authorization server metadata', r.status === 200 && as.code_challenge_methods_supported?.includes('S256'));

// 3. Registration.
r = await req('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'evil', redirect_uris: ['https://evil.example/cb'] }) });
check('registration with a foreign callback is refused', r.status === 400, String(r.status));
r = await req('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude (test)', redirect_uris: [CB], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] }) });
check('registration with Claude callback', r.status === 201 && r.json?.client_id, String(r.status));
const clientId = r.json?.client_id;

// 4. Consent page.
const verifier = b64u(crypto.randomBytes(48));
const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
const state = b64u(crypto.randomBytes(8));
const qs = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: CB, code_challenge: challenge, code_challenge_method: 'S256', state, resource: `${as.issuer}/mcp`, scope: 'pi' });
r = await req(`/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(qs), redirect_uri: 'https://evil.example/cb' })}`);
check('consent with a foreign callback is refused (no redirect)', r.status === 400 && !r.headers.get('location'));
r = await req(`/oauth/authorize?${qs}`);
const reqId = /name="request" value="([^"]+)"/.exec(r.text)?.[1];
check('consent page shown', r.status === 200 && reqId, String(r.status));
const post = (pass, action = 'allow') => req('/oauth/authorize', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ request: reqId, passphrase: pass, action }).toString() });
r = await post('wrong passphrase 123');
check('wrong passphrase refused', r.status === 401 && !r.headers.get('location'), String(r.status));
r = await post(PASS);
const loc = r.headers.get('location') || '';
const code = new URL(loc || 'http://x').searchParams.get('code');
check('right passphrase -> redirect to Claude with code and state', r.status === 302 && loc.startsWith(CB) && code && new URL(loc).searchParams.get('state') === state);

// 5. Token exchange.
const form = (o) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
r = await req('/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: clientId, code_verifier: b64u(crypto.randomBytes(48)), resource: `${as.issuer}/mcp` }));
check('wrong PKCE verifier refused', r.status === 400);
r = await req('/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: CB, client_id: clientId, code_verifier: verifier, resource: `${as.issuer}/mcp` }));
check('code is single use (burned by the failed try)', r.status === 400);
// New consent for a clean code.
r = await req(`/oauth/authorize?${qs}`);
const reqId2 = /name="request" value="([^"]+)"/.exec(r.text)?.[1];
r = await req('/oauth/authorize', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ request: reqId2, passphrase: PASS, action: 'allow' }).toString() });
const code2 = new URL(r.headers.get('location') || 'http://x').searchParams.get('code');
r = await req('/oauth/token', form({ grant_type: 'authorization_code', code: code2, redirect_uri: CB, client_id: clientId, code_verifier: verifier, resource: `${as.issuer}/mcp` }));
check('token exchange', r.status === 200 && r.json?.access_token && r.json?.refresh_token, String(r.status));
let { access_token: at, refresh_token: rt } = r.json || {};

// 6. MCP.
r = await rpc(at, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'flow-test', version: '1' } });
check('initialize', r.status === 200 && r.json?.result?.serverInfo?.name === 'pi-control', r.json?.result?.protocolVersion);
r = await req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${at}` }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
check('notification -> 202', r.status === 202);
r = await rpc(at, 'tools/list');
const names = (r.json?.result?.tools || []).map((t) => t.name);
check('tools/list', names.length === 5, names.join(','));
let t0 = Date.now();
r = await rpc(at, 'tools/call', { name: 'pi_status', arguments: {} });
const statusText = r.json?.result?.content?.[0]?.text || '';
check('pi_status', r.status === 200 && /CPU/.test(statusText), `${Date.now() - t0} ms`);
console.log(`      > ${statusText}`);

// 7. Refresh and rotation.
r = await req('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: rt, client_id: clientId }));
check('refresh', r.status === 200 && r.json?.access_token);
const rt2 = r.json?.refresh_token; at = r.json?.access_token;
r = await req('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: rt, client_id: clientId }));
check('old refresh token no longer works', r.status === 400);
r = await rpc(at, 'ping');
check('new access token works', r.status === 200);

if (args.includes('--tools')) {
  r = await rpc(at, 'tools/call', { name: 'list_recent_tasks', arguments: {} });
  console.log(`      list_recent_tasks > ${r.json?.result?.content?.[0]?.text}`);
}
const runIdx = args.indexOf('--run');
if (runIdx >= 0) {
  const fresh = args.includes('--fresh');
  r = await rpc(at, 'tools/call', { name: 'run_task', arguments: { request: args[runIdx + 1], fresh } });
  const txt = r.json?.result?.content?.[0]?.text || '';
  console.log(`      run_task > ${txt}`);
  const id = /task (\d+)/i.exec(txt)?.[1];
  t0 = Date.now();
  let res = '';
  while (Date.now() - t0 < 700000) {
    r = await rpc(at, 'tools/call', { name: 'get_task_result', arguments: { job_id: id, wait_seconds: 60 } });
    // Keep the access token fresh like Claude would.
    res = r.json?.result?.content?.[0]?.text || '';
    if (!/still running/.test(res)) break;
    console.log(`      ... ${res}`);
  }
  console.log(`      get_task_result > ${res}`);
}
if (args.includes('--busy-cancel')) {
  r = await rpc(at, 'tools/call', { name: 'run_task', arguments: { request: 'Run sleep 120 and then say done.' } });
  const first = r.json?.result?.content?.[0]?.text || '';
  const id = /task (\d+)/i.exec(first)?.[1];
  console.log(`      run_task > ${first}`);
  await new Promise((s) => setTimeout(s, 8000));
  r = await rpc(at, 'tools/call', { name: 'run_task', arguments: { request: 'Second task while busy.' } });
  const busy = r.json?.result?.content?.[0]?.text || '';
  check('second run_task while busy is refused with the running ID', new RegExp(`Task ${id} is still running`).test(busy), busy);
  r = await rpc(at, 'tools/call', { name: 'cancel_task', arguments: { job_id: id } });
  console.log(`      cancel_task > ${r.json?.result?.content?.[0]?.text}`);
  r = await rpc(at, 'tools/call', { name: 'get_task_result', arguments: { job_id: id, wait_seconds: 30 } });
  const res = r.json?.result?.content?.[0]?.text || '';
  check('cancelled task shows as cancelled', /cancelled/.test(res), res);
  r = await rpc(at, 'tools/call', { name: 'list_recent_tasks', arguments: {} });
  console.log(`      list_recent_tasks >\n${r.json?.result?.content?.[0]?.text}`);
}
r = await req('/oauth/revoke', form({ token: rt2, client_id: clientId }));
r = await rpc(at, 'ping');
check('after revoke, access token is dead', r.status === 401);
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
