import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import xalNode from "xal-node";
import { XboxRemote, cleanSettings, DEFAULT_SETTINGS, deviceInfo } from "../src/xbox.mjs";
import { createVideoPilotServer } from "../src/server.mjs";

const SECRET = "SECRET-REFRESH-TOKEN-123";
const GS = "SECRET-GS-TOKEN-456";

// A fake Microsoft: Msal built on the real xal-node TokenStore (so file handling is the real thing).
function fakeMsal({ pollOutcome = "ok", host = "https://eus.gssv-play-prod.xboxlive.com" } = {}) {
  const calls = { stream: 0, device: 0 };
  class Msal {
    constructor(store) { this.store = store; }
    async doDeviceCodeAuth() { calls.device++; return { user_code: "ABCD1234", device_code: "DEVICE-SECRET", verification_uri: "https://www.microsoft.com/link", expires_in: 900, interval: 5, message: "x" }; }
    async doPollForDeviceCodeAuth(code) {
      assert.equal(code, "DEVICE-SECRET");
      await new Promise(resolve => setTimeout(resolve, 20));
      if (pollOutcome !== "ok") throw new Error("authorization_declined refresh_token leaked");
      this.store.removeAll();
      this.store._userToken = { data: { refresh_token: SECRET, expires_in: 3600, access_token: "a" }, isValid: () => true };
      this.store.save();
    }
    async getStreamingTokens() {
      calls.stream++;
      await new Promise(resolve => setTimeout(resolve, 10));
      return { xHomeToken: { data: { gsToken: GS, market: "US", durationInSeconds: 3600, offeringSettings: { regions: [{ isDefault: true, baseUri: host }] } } } };
    }
    async getWebToken() { return { data: { Token: "web", DisplayClaims: { xui: [{ uhs: "uhs" }] } } }; }
  }
  return { Msal, calls };
}
function fakeFetch(state = {}) {
  const log = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url), body = init.body && typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : init.body;
    log.push({ method: init.method || "GET", path: u.pathname, host: u.host, auth: init.headers?.Authorization, body });
    const json = (status, data) => ({ status, ok: status < 300, json: async () => data });
    if (u.host === "login.live.com") return json(200, { access_token: "transfer-token" });
    if (u.pathname === "/v6/servers/home") return json(200, { results: state.consoles || [{ serverId: "F400ABCD", deviceName: "Living room", powerState: "On", consoleType: "XboxSeriesX" }] });
    if (u.pathname === "/v5/sessions/home/play") return json(200, { sessionId: "sess-1234-abcd", sessionPath: "/v5/sessions/home/sess-1234-abcd", state: "Provisioning" });
    if (u.pathname.endsWith("/state")) return json(200, { state: state.sessionState || "Provisioned" });
    if (u.pathname.endsWith("/sdp") && (init.method || "GET") === "GET") return state.sdpTries-- > 0 ? json(204, {}) : json(200, { exchangeResponse: JSON.stringify({ sdp: "answer" }) });
    if (u.pathname.endsWith("/ice") && (init.method || "GET") === "GET") return json(200, { exchangeResponse: "[]" });
    return json(200, {});
  };
  fn.log = log;
  return fn;
}
async function signedInRemote(extra = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "vp-xbox-"));
  const msal = fakeMsal(extra.msal);
  const fetch = fakeFetch(extra.fetchState);
  const WebApi = class { constructor(c) { WebApi.config = c; this.providers = { smartglass: { powerOn: async id => { WebApi.woke = id; } } }; } };
  const xbox = await new XboxRemote({ dataDir, deps: { Msal: msal.Msal, TokenStore: xalNode.TokenStore, fetch, WebApi } }).load();
  await xbox.loginStart();
  for (let i = 0; i < 50 && !xbox.signedIn(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  return { xbox, dataDir, msal, fetch, WebApi };
}

test("settings are validated and persisted in the data dir", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "vp-xbox-"));
  const xbox = await new XboxRemote({ dataDir }).load();
  assert.deepEqual(xbox.settings, DEFAULT_SETTINGS);
  await xbox.saveSettings({ resolution: 720, maxBitrateKbps: 8000, jitterBufferMs: 40 });
  assert.deepEqual((await new XboxRemote({ dataDir }).load()).settings, { resolution: 720, maxBitrateKbps: 8000, jitterBufferMs: 40 });
  assert.equal(JSON.parse(await readFile(path.join(dataDir, "xbox-settings.json"), "utf8")).resolution, 720);
  assert.throws(() => cleanSettings({ resolution: 480 }), /720 or 1080/);
  assert.throws(() => cleanSettings({ maxBitrateKbps: 1 }), /Bitrate/);
  assert.throws(() => cleanSettings({ jitterBufferMs: 9999 }), /Jitter/);
  assert.equal(JSON.parse(deviceInfo(1080)).dev.os.name, "windows");
  assert.equal(JSON.parse(deviceInfo(720)).dev.os.name, "android");
});

test("device-code sign-in: code shown while pending, tokens saved 0600, nothing secret in status", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "vp-xbox-"));
  const msal = fakeMsal();
  const xbox = await new XboxRemote({ dataDir, deps: { Msal: msal.Msal, TokenStore: xalNode.TokenStore, fetch: fakeFetch() } }).load();
  assert.equal(xbox.status().signedIn, false);
  const pending = await xbox.loginStart();
  assert.equal(pending.login.state, "pending");
  assert.equal(pending.login.userCode, "ABCD1234");
  assert.match(pending.login.verificationUri, /microsoft\.com\/link/);
  assert.equal((await xbox.loginStart()).login.userCode, "ABCD1234", "a second press reuses the pending code");
  assert.equal(msal.calls.device, 1);
  for (let i = 0; i < 50 && !xbox.signedIn(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  const done = xbox.status();
  assert.equal(done.signedIn, true);
  assert.equal(done.login.state, "done");
  assert.equal(done.login.userCode, undefined);
  const text = JSON.stringify(done);
  assert.ok(!text.includes(SECRET) && !text.includes("DEVICE-SECRET"));
  const file = path.join(dataDir, "xbox-tokens.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  // A restart keeps the sign-in.
  const again = await new XboxRemote({ dataDir, deps: { Msal: msal.Msal, TokenStore: xalNode.TokenStore, fetch: fakeFetch() } }).load();
  assert.equal(again.signedIn(), true);
  await again.signOut();
  assert.equal(again.signedIn(), false);
  await assert.rejects(() => stat(file));
});

test("a failed sign-in shows a safe message, never the raw error", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "vp-xbox-"));
  const xbox = await new XboxRemote({ dataDir, deps: { Msal: fakeMsal({ pollOutcome: "fail" }).Msal, TokenStore: xalNode.TokenStore, fetch: fakeFetch() } }).load();
  await xbox.loginStart();
  await new Promise(resolve => setTimeout(resolve, 80));
  const status = xbox.status();
  assert.equal(status.login.state, "failed");
  assert.ok(!JSON.stringify(status).includes("leaked"));
  assert.equal(status.signedIn, false);
});

test("short-lived tokens are refreshed once at a time and cached; bad hosts are refused", async () => {
  const { xbox, msal } = await signedInRemote();
  await Promise.all([xbox.tokens(), xbox.tokens(), xbox.tokens()]);
  assert.equal(msal.calls.stream, 1);
  const bad = await signedInRemote({ msal: { host: "https://evil.example.com" } });
  await assert.rejects(() => bad.xbox.tokens(), error => error.status === 401 && !/evil/.test(error.message));
  const out = await new XboxRemote({ dataDir: await mkdtemp(path.join(os.tmpdir(), "vp-xbox-")), deps: { Msal: fakeMsal().Msal, TokenStore: xalNode.TokenStore } }).load();
  await assert.rejects(() => out.consoles(), error => error.status === 401);
});

test("consoles list with power state; wake only for your own consoles", async () => {
  const { xbox, fetch, WebApi } = await signedInRemote({ fetchState: { consoles: [{ serverId: "F400ABCD", deviceName: "Living room", powerState: "ConnectedStandby", consoleType: "XboxSeriesX" }] } });
  assert.deepEqual(await xbox.consoles(), [{ id: "F400ABCD", name: "Living room", powerState: "ConnectedStandby", type: "XboxSeriesX" }]);
  assert.equal(fetch.log.at(-1).auth, `Bearer ${GS}`);
  assert.equal(fetch.log.at(-1).host, "eus.gssv-play-prod.xboxlive.com");
  await assert.rejects(() => xbox.wake("../x"), error => error.status === 400);
  await assert.rejects(() => xbox.wake("OTHER123"), error => error.status === 404);
  assert.deepEqual(await xbox.wake("F400ABCD"), { sent: true });
  assert.equal(WebApi.woke, "F400ABCD");
  assert.equal(WebApi.config.uhs, "uhs");
});

test("session set-up: play, state (with console sign-in), SDP and ICE exchange, keepalive, stop", async () => {
  const { xbox, fetch } = await signedInRemote({ fetchState: { sdpTries: 1, sessionState: "ReadyToConnect" } });
  await xbox.saveSettings({ resolution: 720 });
  const started = await xbox.startSession("F400ABCD");
  assert.equal(started.session.id, "sess-1234-abcd");
  const play = fetch.log.find(call => call.path === "/v5/sessions/home/play");
  assert.equal(play.body.serverId, "F400ABCD");
  assert.equal(play.body.titleId, "");
  assert.equal((await xbox.sessionState()).state, "ReadyToConnect");
  const connect = fetch.log.find(call => call.path === "/v5/sessions/home/sess-1234-abcd/connect");
  assert.equal(connect.body.userToken, "transfer-token");
  const transfer = fetch.log.find(call => call.host === "login.live.com");
  assert.ok(String(transfer.body).includes("PURPOSE_XBOX_CLOUD_CONSOLE_TRANSFER_TOKEN"));
  const answer = await xbox.sdp("v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n");
  assert.equal(JSON.parse(answer.exchangeResponse).sdp, "answer");
  const sdpPost = fetch.log.find(call => call.path.endsWith("/sdp") && call.method === "POST");
  assert.equal(sdpPost.body.configuration.input.maxVersion, 9);
  assert.equal((await xbox.ice(["{\"candidate\":\"x\"}"])).exchangeResponse, "[]");
  assert.deepEqual(fetch.log.find(call => call.path.endsWith("/ice") && call.method === "POST").body, { candidates: ["{\"candidate\":\"x\"}"] });
  await xbox.keepalive();
  assert.deepEqual(await xbox.stopSession(), { stopped: true });
  assert.equal(fetch.log.at(-1).method, "DELETE");
  assert.equal(xbox.status().session, null);
  await assert.rejects(() => xbox.keepalive(), error => error.status === 409);
  await assert.rejects(() => xbox.sdp("short"), error => error.status === 400);
  xbox.stop();
});

test("a console that is off cannot start a session; unknown consoles are refused", async () => {
  const { xbox } = await signedInRemote({ fetchState: { consoles: [{ serverId: "F400ABCD", deviceName: "Xbox", powerState: "Off" }] } });
  await assert.rejects(() => xbox.startSession("F400ABCD"), error => error.status === 409 && /off/i.test(error.message));
  await assert.rejects(() => xbox.startSession("NOPE1234"), error => error.status === 404);
});

test("Xbox routes sit behind the PIN lock and answer sensibly", async t => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const { xbox } = await signedInRemote();
  let unlocked = false;
  const lock = { allows: () => unlocked, status: () => ({}) };
  const host = createVideoPilotServer({ library: {}, webRoot: path.join(root, "ios/Web"), port: 0, xbox, pinLock: lock });
  await host.start(); t.after(() => { xbox.stop(); return host.stop(); });
  const origin = `http://127.0.0.1:${host.server.address().port}`;
  const relay = { "x-video-pilot-relay": "1" };
  const posts = ["login", "signout", "wake", "session", "session/sdp", "session/ice", "session/keepalive", "session/stop", "settings"];
  const gets = ["status", "consoles", "session/state", "settings"];
  for (const name of gets) assert.equal((await fetch(`${origin}/api/xbox/${name}`, { headers: relay })).status, 401, `GET ${name} locked`);
  for (const name of posts) assert.equal((await fetch(`${origin}/api/xbox/${name}`, { method: "POST", headers: relay, body: "{}" })).status, 401, `POST ${name} locked`);
  assert.equal((await fetch(`${origin}/api/xbox/status`)).status, 200, "the Pi itself is not locked");
  unlocked = true;
  const status = await (await fetch(`${origin}/api/xbox/status`, { headers: relay })).json();
  assert.equal(status.signedIn, true);
  assert.ok(!JSON.stringify(status).includes(SECRET));
  assert.equal((await fetch(`${origin}/api/xbox/consoles`, { headers: relay })).status, 200);
  assert.equal((await fetch(`${origin}/api/xbox/status`, { method: "POST", headers: relay, body: "{}" })).status, 405);
  assert.equal((await fetch(`${origin}/api/xbox/login`, { headers: relay })).status, 405);
  assert.equal((await fetch(`${origin}/api/xbox/settings`, { method: "POST", headers: relay, body: JSON.stringify({ resolution: 480 }) })).status, 400);
  assert.equal((await fetch(`${origin}/api/xbox/wake`, { method: "POST", headers: relay, body: JSON.stringify({ id: "x/../y" }) })).status, 400);
  for (const file of ["/xbox/", "/xbox/xbox.js", "/xbox/xbox.css", "/xbox/player.js", "/xbox/LICENSE.greenlight"])
    assert.equal((await fetch(origin + file)).status, 200, file);
  const playerJs = await (await fetch(origin + "/xbox/player.js")).text();
  assert.match(playerJs, /XboxPlayerLib/);
});
