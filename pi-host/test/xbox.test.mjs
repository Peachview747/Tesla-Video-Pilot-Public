import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { XboxRemote, cleanSettings, DEFAULT_SETTINGS } from "../src/xbox.mjs";
import { createVideoPilotServer } from "../src/server.mjs";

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
});

test("Xbox routes sit behind the PIN lock; unbuilt calls answer 501", async t => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "vp-xbox-"));
  const xbox = await new XboxRemote({ dataDir }).load();
  const locked = { allows: () => false, status: () => ({}) };
  const host = createVideoPilotServer({ library: {}, webRoot: path.join(root, "ios/Web"), port: 0, xbox, pinLock: locked });
  await host.start(); t.after(() => host.stop());
  const origin = `http://127.0.0.1:${host.server.address().port}`;
  // From the Pi itself the lock does not apply; through the relay header it does.
  assert.equal((await fetch(origin + "/api/xbox/status")).status, 200);
  assert.equal((await fetch(origin + "/api/xbox/status", { headers: { "x-video-pilot-relay": "1" } })).status, 401);
  assert.equal((await fetch(origin + "/api/xbox/consoles")).status, 501);
  assert.equal((await fetch(origin + "/api/xbox/login", { method: "POST", body: "{}" })).status, 501);
  assert.equal((await fetch(origin + "/api/xbox/settings", { method: "POST", body: JSON.stringify({ resolution: 480 }) })).status, 400);
  assert.equal((await fetch(origin + "/xbox/")).status, 200);
  assert.equal((await fetch(origin + "/xbox/xbox.js")).status, 200);
});
