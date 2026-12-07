// Play Xbox: Xbox Remote Play (xHome) from the car's browser.
// The Pi only does Microsoft sign-in and the session set-up calls (console
// list, start session, SDP offer/answer, ICE). The video and audio go straight
// from the Xbox to the browser over WebRTC and never touch the Pi, so nothing
// here ever decodes or encodes video. See docs/XBOX_REMOTE_PLAY.md.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import xalNode from "xal-node";
import xboxWebApi from "xbox-webapi";

export const RESOLUTIONS = [720, 1080];
export const DEFAULT_SETTINGS = { resolution: 1080, maxBitrateKbps: 15000, jitterBufferMs: null };
const LIMITS = { maxBitrateKbps: [2000, 40000], jitterBufferMs: [0, 500] };

export function cleanSettings(input = {}, base = DEFAULT_SETTINGS) {
  const out = { ...base };
  if (input.resolution !== undefined) {
    if (!RESOLUTIONS.includes(Number(input.resolution))) throw Object.assign(new Error("Resolution must be 720 or 1080."), { status: 400 });
    out.resolution = Number(input.resolution);
  }
  if (input.maxBitrateKbps !== undefined) {
    const n = Number(input.maxBitrateKbps), [lo, hi] = LIMITS.maxBitrateKbps;
    if (!Number.isFinite(n) || n < lo || n > hi) throw Object.assign(new Error(`Bitrate cap must be ${lo}-${hi} kbps.`), { status: 400 });
    out.maxBitrateKbps = Math.round(n);
  }
  if (input.jitterBufferMs !== undefined) { // null = browser default
    if (input.jitterBufferMs === null) out.jitterBufferMs = null;
    else {
      const n = Number(input.jitterBufferMs), [lo, hi] = LIMITS.jitterBufferMs;
      if (!Number.isFinite(n) || n < lo || n > hi) throw Object.assign(new Error(`Jitter buffer must be ${lo}-${hi} ms.`), { status: 400 });
      out.jitterBufferMs = Math.round(n);
    }
  }
  return out;
}


const GSSV_HOST = /^[a-z0-9.-]+\.xboxlive\.com$/;
const SESSION_ID = /^[A-Za-z0-9-]{8,80}$/;
const CONSOLE_ID = /^[A-Za-z0-9-]{4,80}$/;
const TRANSFER_SCOPE = "service::http://Passport.NET/purpose::PURPOSE_XBOX_CLOUD_CONSOLE_TRANSFER_TOKEN";
const CLIENT_ID = "1f907974-e22b-4810-a9de-d9647380c97e"; // same public client id xal-node uses
const SESSION_IDLE_MS = 90_000;   // the page pings every 30 s; silence this long ends the session
const POLL_MS = 750, POLL_LIMIT_MS = 30_000;
const fail = (status, message) => Object.assign(new Error(message), { status });
// Errors from Microsoft can carry request text; only ever surface a short safe message.
const safeMessage = (error, fallback) => {
  const text = String(error?.message || fallback || "Failed");
  return /token|secret|bearer|refresh/i.test(text) ? fallback : text.slice(0, 160);
};

export function deviceInfo(resolution) {
  return JSON.stringify({
    appInfo: { env: { clientAppId: "www.xbox.com", clientAppType: "browser", clientAppVersion: "21.1.98", clientSdkVersion: "8.5.3", httpEnvironment: "prod", sdkInstallId: "" } },
    dev: { hw: { make: "Microsoft", model: "unknown", sdktype: "web" },
      os: { name: resolution === 1080 ? "windows" : "android", ver: "22631.2715", platform: "desktop" },
      displayInfo: { dimensions: { widthInPixels: 1920, heightInPixels: 1080 }, pixelDensity: { dpiX: 2, dpiY: 2 } },
      browser: { browserName: "chrome", browserVersion: "119.0" } },
  });
}

// Microsoft tokens file: the refresh token is a long-lived secret, so it is
// written 0600, atomically, in the data dir (never logged or sent to the browser).
export function makeTokenStore(TokenStore, file) {
  return new class extends TokenStore {
    constructor() { super(); this._filepath = file; }
    hasTokens() { return Boolean(this._userToken?.data?.refresh_token); }
    save() {
      const data = JSON.stringify({ userToken: this._userToken?.data, sisuToken: this._sisuToken?.data, jwtKeys: this._jwtKeys });
      writeFileSync(`${file}.tmp`, data, { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    }
    removeAll() { this._userToken = undefined; this._sisuToken = undefined; this._jwtKeys = undefined; try { unlinkSync(file); } catch {} }
  }();
}

export class XboxRemote {
  // Files live in the writable data dir (/var/lib/video-pilot), never the read-only OS:
  //   xbox-settings.json (no secrets), xbox-tokens.json (0600; Microsoft refresh token).
  constructor({ dataDir, deps = {} }) {
    this.settingsFile = path.join(dataDir, "xbox-settings.json");
    this.tokensFile = path.join(dataDir, "xbox-tokens.json");
    this.settings = { ...DEFAULT_SETTINGS };
    this.Msal = deps.Msal || xalNode.Msal;
    this.TokenStore = deps.TokenStore || xalNode.TokenStore;
    this.WebApi = deps.WebApi || xboxWebApi.default;
    this.fetch = deps.fetch || globalThis.fetch;
    this.now = deps.now || Date.now;
    this.store = null; this.msal = null;
    this.login = null;            // { userCode, verificationUri, expiresAt, state: pending|done|failed|expired, error }
    this.cache = null;            // derived short-lived tokens, memory only
    this.session = null;          // { id, consoleId, resolution, connected, lastSeen }
    this.lock = Promise.resolve();
    this.watchdog = null;
  }
  async load() {
    try { this.settings = cleanSettings(JSON.parse(await readFile(this.settingsFile, "utf8"))); } catch {}
    await mkdir(path.dirname(this.tokensFile), { recursive: true });
    this.#openStore();
    return this;
  }
  #openStore() {
    this.store = makeTokenStore(this.TokenStore, this.tokensFile);
    try { this.store.load(this.tokensFile, true); } catch { /* unreadable file = signed out */ }
    this.msal = new this.Msal(this.store);
    this.cache = null;
  }
  async saveSettings(input) {
    this.settings = cleanSettings(input, this.settings);
    await mkdir(path.dirname(this.settingsFile), { recursive: true });
    const tmp = `${this.settingsFile}.tmp`;
    await writeFile(tmp, JSON.stringify(this.settings), { mode: 0o600 });
    await rename(tmp, this.settingsFile);
    return this.status();
  }
  signedIn() { return Boolean(this.store?.hasTokens()); }
  status() {
    const login = this.login && this.login.state === "pending" && this.login.expiresAt <= this.now() ? { ...this.login, state: "expired" } : this.login;
    return {
      phase: 2, signedIn: this.signedIn(), settings: this.settings,
      login: login && { state: login.state, userCode: login.state === "pending" ? login.userCode : undefined,
        verificationUri: login.state === "pending" ? login.verificationUri : undefined,
        expiresIn: login.state === "pending" ? Math.max(0, Math.round((login.expiresAt - this.now()) / 1000)) : undefined, error: login.error },
      session: this.session && { id: this.session.id, consoleId: this.session.consoleId, connected: this.session.connected },
    };
  }

  // ---- 1. Microsoft sign-in (device code): the user types the code on their phone once ----
  async loginStart() {
    if (this.login?.state === "pending" && this.login.expiresAt > this.now()) return this.status();
    let data;
    try { data = await this.msal.doDeviceCodeAuth(); }
    catch (error) { throw fail(502, "Could not reach Microsoft to start sign-in."); }
    const attempt = this.login = { state: "pending", userCode: data.user_code, verificationUri: data.verification_uri,
      expiresAt: this.now() + (Number(data.expires_in) || 900) * 1000 };
    // The poll runs in the background; the page just asks /status. The device code stays in memory here.
    this.msal.doPollForDeviceCodeAuth(data.device_code, (Number(data.expires_in) || 900) * 1000).then(() => {
      if (this.login !== attempt) return;
      attempt.state = "done"; this.cache = null;
      this.#openStore();
    }, error => {
      if (this.login !== attempt) return;
      attempt.state = "failed"; attempt.error = safeMessage(error, "Sign-in failed or timed out.");
    });
    return this.status();
  }
  async signOut() {
    await this.stopSession().catch(() => {});
    this.login = null;
    this.store?.removeAll();
    await rm(this.tokensFile, { force: true });
    this.#openStore();
    return this.status();
  }

  // ---- Short-lived tokens: refreshed on demand, one refresh at a time (refresh tokens rotate) ----
  #serial(task) {
    const run = this.lock.then(task, task);
    this.lock = run.catch(() => {});
    return run;
  }
  tokens() {
    return this.#serial(async () => {
      if (!this.signedIn()) throw fail(401, "Sign in to Microsoft first.");
      const fresh = this.cache && this.cache.expiresAt - this.now() > 120_000;
      if (fresh) return this.cache;
      try {
        const { xHomeToken } = await this.msal.getStreamingTokens();
        const region = xHomeToken.data.offeringSettings.regions.find(item => item.isDefault) || xHomeToken.data.offeringSettings.regions[0];
        const host = new URL(region.baseUri).hostname;
        if (!GSSV_HOST.test(host)) throw new Error("unexpected streaming host");
        this.cache = { host, gsToken: xHomeToken.data.gsToken, market: xHomeToken.data.market,
          expiresAt: this.now() + Math.min(Number(xHomeToken.data.durationInSeconds) || 1800, 1800) * 1000 };
        return this.cache;
      } catch (error) {
        this.cache = null;
        throw fail(401, "Microsoft refused the saved sign-in. Sign in again.");
      }
    });
  }
  async #webApi() {
    const web = await this.msal.getWebToken();
    return new this.WebApi({ uhs: web.data.DisplayClaims.xui[0].uhs, token: web.data.Token });
  }

  // ---- Calls to Microsoft's streaming service (small JSON; never media) ----
  async #gssv(method, pathname, body, { resolution = this.settings.resolution } = {}) {
    const { host, gsToken } = await this.tokens();
    let response;
    try {
      response = await this.fetch(`https://${host}${pathname}`, { method,
        headers: { Accept: "application/json", "Content-Type": "application/json", "X-Gssv-Client": "XboxComBrowser",
          "X-MS-Device-Info": deviceInfo(resolution), Authorization: `Bearer ${gsToken}` },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    } catch { throw fail(502, "Could not reach the Xbox streaming service."); }
    if (response.status === 401 || response.status === 403) { this.cache = null; throw fail(401, "Microsoft refused the request. Sign in again."); }
    if (!response.ok) throw fail(502, `The Xbox streaming service answered ${response.status}.`);
    const data = await response.json().catch(() => ({}));
    return { status: response.status, data };
  }
  // The service answers 204 until its reply is ready.
  async #gssvWait(pathname) {
    const end = this.now() + POLL_LIMIT_MS;
    for (;;) {
      const reply = await this.#gssv("GET", pathname);
      if (reply.status !== 204) return reply.data;
      if (this.now() > end) throw fail(504, "The console did not answer in time.");
      await new Promise(resolve => setTimeout(resolve, POLL_MS));
    }
  }

  // ---- 2. Consoles ----
  async consoles() {
    const { data } = await this.#gssv("GET", "/v6/servers/home", undefined);
    return (data.results || []).map(item => ({ id: item.serverId, name: item.deviceName, powerState: item.powerState, type: item.consoleType }));
  }
  async #knownConsole(id) {
    id = String(id || "");
    if (!CONSOLE_ID.test(id)) throw fail(400, "Bad console id.");
    const found = (await this.consoles()).find(item => item.id === id);
    if (!found) throw fail(404, "That console is not on your account.");
    return found;
  }
  async wake(id) {
    await this.#knownConsole(id);
    try { await (await this.#webApi()).providers.smartglass.powerOn(id); }
    catch { throw fail(502, "Could not send the wake-up command."); }
    return { sent: true };
  }

  // ---- 3. xHome session set-up (the browser and the Xbox then talk directly over WebRTC) ----
  #sessionPath(suffix = "") {
    if (!this.session) throw fail(409, "No Xbox session is running.");
    return `/v5/sessions/home/${this.session.id}${suffix}`;
  }
  async startSession(consoleId) {
    const found = await this.#knownConsole(consoleId);
    if (found.powerState === "Off") throw fail(409, "The console is off. Wake it from standby (Instant-on) or turn it on first.");
    await this.stopSession().catch(() => {});
    const resolution = this.settings.resolution;
    const { data } = await this.#gssv("POST", "/v5/sessions/home/play", {
      clientSessionId: "", titleId: "", systemUpdateGroup: "",
      settings: { nanoVersion: "V3;WebrtcTransport.dll", enableOptionalDataCollection: false, enableTextToSpeech: false, highContrast: 0,
        locale: "en-US", useIceConnection: false, timezoneOffsetMinutes: 120, sdkType: "web", osName: "windows" },
      serverId: found.id, fallbackRegionNames: [] }, { resolution });
    const id = String(data.sessionId || String(data.sessionPath || "").split("/")[3] || "");
    if (!SESSION_ID.test(id)) throw fail(502, "The Xbox streaming service gave no session.");
    this.session = { id, consoleId: found.id, resolution, connected: false, lastSeen: this.now() };
    this.watchdog ??= setInterval(() => {
      if (this.session && this.now() - this.session.lastSeen > SESSION_IDLE_MS) this.stopSession().catch(() => {});
    }, 15_000).unref?.() ?? null;
    return { state: data.state || "Provisioning", ...this.status() };
  }
  async sessionState() {
    this.session && (this.session.lastSeen = this.now());
    const { data } = await this.#gssv("GET", this.#sessionPath("/state"), undefined, { resolution: this.session?.resolution });
    if (data.state === "ReadyToConnect" && !this.session.connected) {
      await this.#transferLogin();
      this.session.connected = true;
    } else if (data.state === "Failed" || data.state === "Error") {
      await this.stopSession().catch(() => {});
      return { state: "Failed", error: String(data.errorDetails?.message || "The console refused the session.").slice(0, 160) };
    }
    return { state: data.state };
  }
  // Signs the Xbox into the same Microsoft account for this session ("connect").
  async #transferLogin() {
    const refresh = this.store.getUserToken()?.data?.refresh_token;
    if (!refresh) throw fail(401, "Sign in to Microsoft first.");
    let token;
    try {
      const response = await this.fetch("https://login.live.com/oauth20_token.srf", { method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(20_000),
        body: new URLSearchParams({ client_id: CLIENT_ID, scope: TRANSFER_SCOPE, grant_type: "refresh_token", refresh_token: refresh }) });
      token = (await response.json()).access_token;
    } catch { throw fail(502, "Could not get the console sign-in token."); }
    if (!token) throw fail(401, "Microsoft refused the console sign-in. Sign in again.");
    await this.#gssv("POST", this.#sessionPath("/connect"), { userToken: token }, { resolution: this.session.resolution });
  }
  async sdp(offerSdp) {
    if (typeof offerSdp !== "string" || offerSdp.length < 20 || offerSdp.length > 60_000) throw fail(400, "Bad SDP offer.");
    this.session && (this.session.lastSeen = this.now());
    const path = this.#sessionPath("/sdp");
    await this.#gssv("POST", path, { messageType: "offer", sdp: offerSdp, requestId: "1", configuration: {
      chatConfiguration: { bytesPerSample: 2, expectedClipDurationMs: 20, format: { codec: "opus", container: "webm" }, numChannels: 1, sampleFrequencyHz: 24000 },
      chat: { minVersion: 1, maxVersion: 1 }, control: { minVersion: 1, maxVersion: 3 }, input: { minVersion: 1, maxVersion: 9 },
      message: { minVersion: 1, maxVersion: 1 }, reliableinput: { minVersion: 9, maxVersion: 9 }, unreliableinput: { minVersion: 9, maxVersion: 9 } } });
    return this.#gssvWait(path);
  }
  async ice(candidates) {
    if (!Array.isArray(candidates) || candidates.length > 200 || candidates.some(item => typeof item !== "string" || item.length > 2000)) throw fail(400, "Bad ICE candidates.");
    this.session && (this.session.lastSeen = this.now());
    const path = this.#sessionPath("/ice");
    await this.#gssv("POST", path, { candidates });
    return this.#gssvWait(path);
  }
  async keepalive() {
    this.session && (this.session.lastSeen = this.now());
    await this.#gssv("POST", this.#sessionPath("/keepalive"), {});
    return { ok: true };
  }
  async stopSession() {
    const session = this.session;
    if (!session) return { stopped: false };
    this.session = null;
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
    await this.#gssv("DELETE", `/v5/sessions/home/${session.id}`, undefined, { resolution: session.resolution }).catch(() => {});
    return { stopped: true };
  }
  stop() { if (this.watchdog) clearInterval(this.watchdog); this.watchdog = null; }
}
