// Play Xbox: Xbox Remote Play (xHome) from the car's browser. PHASE 1 SCAFFOLD.
// The Pi only does Microsoft sign-in and the session set-up calls (console
// list, start session, SDP offer/answer, ICE). The video and audio go straight
// from the Xbox to the browser over WebRTC and never touch the Pi, so nothing
// here ever decodes or encodes video. See docs/XBOX_REMOTE_PLAY.md.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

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

export class XboxRemote {
  // Files live in the writable data dir (/var/lib/video-pilot), never the read-only OS:
  //   xbox-settings.json (no secrets), xbox-tokens.json (0600, Phase 2; Microsoft refresh token).
  constructor({ dataDir }) {
    this.settingsFile = path.join(dataDir, "xbox-settings.json");
    this.tokensFile = path.join(dataDir, "xbox-tokens.json");
    this.settings = { ...DEFAULT_SETTINGS };
  }
  async load() {
    try { this.settings = cleanSettings(JSON.parse(await readFile(this.settingsFile, "utf8"))); } catch {}
    return this;
  }
  async saveSettings(input) {
    this.settings = cleanSettings(input, this.settings);
    await mkdir(path.dirname(this.settingsFile), { recursive: true });
    const tmp = `${this.settingsFile}.tmp`;
    await writeFile(tmp, JSON.stringify(this.settings), { mode: 0o600 });
    await rename(tmp, this.settingsFile);
    return this.status();
  }
  status() {
    return { phase: 1, signedIn: false, ready: false, settings: this.settings, message: "Play Xbox is not set up yet (scaffold only)." };
  }
  // Phase 2 endpoints answer 501 until implemented.
  notReady() { throw Object.assign(new Error("Play Xbox is not built yet (Phase 2)."), { status: 501 }); }
}
