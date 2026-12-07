// Play Xbox page: Microsoft sign-in, console list, and the Remote Play player.
// The Pi only does sign-in and session set-up; video/audio go straight from the Xbox
// to this browser over WebRTC (Greenlight player bundled in /xbox/player.js).
'use strict';
const $ = id => document.getElementById(id);
let player = null, gamepad = null, keepalive = null, statsTimer = null, loginTimer = null, last = null;

function headers(extra = {}) {
  let key = ''; try { key = sessionStorage.getItem('vp-device-key') || ''; } catch {}
  return key ? { ...extra, 'x-vp-device': key } : extra;
}
async function api(path, body, opts = {}) {
  const response = await fetch('/api/xbox/' + path, { method: body === undefined ? 'GET' : 'POST', keepalive: Boolean(opts.keepalive),
    headers: headers(body === undefined ? {} : { 'content-type': 'application/json' }), body: body === undefined ? undefined : JSON.stringify(body) });
  if (response.status === 401 && (await response.clone().json().catch(() => ({}))).pinRequired) { location.href = '/'; throw new Error('Enter the PIN.'); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || `Error ${response.status}`), { status: response.status });
  return data;
}
const say = text => { $('message').textContent = text || ''; };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---- Sign-in ----
function showStatus(status) {
  $('state').textContent = status.session ? 'Playing' : status.signedIn ? 'Signed in' : 'Not signed in';
  $('signin').hidden = status.signedIn;
  $('consoles-box').hidden = !status.signedIn;
  const login = status.login;
  $('code-box').hidden = !(login && login.state === 'pending');
  if (login && login.state === 'pending') {
    $('login-url').textContent = login.verificationUri.replace(/^https?:\/\//, '');
    $('login-code').textContent = login.userCode;
    $('login-wait').textContent = `Waiting for you to finish on your phone… (${Math.round(login.expiresIn / 60)} min left)`;
  }
  if (login && login.state === 'failed') say(login.error || 'Sign-in failed. Try again.');
  if (login && login.state === 'expired') say('The code ran out. Press Sign in again.');
  $('login').disabled = Boolean(login && login.state === 'pending');
  fillSettings(status.settings);
  return status;
}
async function refresh() {
  const status = showStatus(await api('status'));
  if (status.signedIn) loadConsoles();
  if (status.login && status.login.state === 'pending') loginTimer ??= setInterval(async () => {
    try { const s = showStatus(await api('status')); if (!s.login || s.login.state !== 'pending') { clearInterval(loginTimer); loginTimer = null; if (s.signedIn) { say(''); loadConsoles(); } } } catch {}
  }, 3000);
  return status;
}
$('login').onclick = async () => { say(''); try { showStatus(await api('login', {})); await refresh(); } catch (error) { say(error.message); } };
$('signout').onclick = async () => { if (!confirm('Sign out of Microsoft on the Pi?')) return; try { showStatus(await api('signout', {})); $('consoles').textContent = ''; } catch (error) { say(error.message); } };

// ---- Consoles ----
const POWER = { On: 'On', ConnectedStandby: 'Standby (sleeping)', Off: 'Off', Unknown: 'Unknown' };
async function loadConsoles() {
  const box = $('consoles'); box.textContent = 'Looking for your Xbox…';
  try {
    const { consoles } = await api('consoles');
    box.textContent = '';
    if (!consoles.length) { box.textContent = 'No Xbox found. Turn on "Remote features" in the Xbox settings, and enable Instant-on.'; return; }
    for (const item of consoles) {
      const row = document.createElement('div'); row.className = 'console';
      const name = document.createElement('span'); name.className = 'name'; name.textContent = item.name || 'Xbox';
      const power = document.createElement('span'); power.className = 'power'; power.textContent = POWER[item.powerState] || item.powerState || 'Unknown';
      const play = document.createElement('button'); play.textContent = 'Play'; play.onclick = () => play_(item);
      row.append(name, power);
      if (item.powerState !== 'On') {
        const wake = document.createElement('button'); wake.className = 'secondary'; wake.textContent = 'Wake';
        wake.onclick = async () => { wake.disabled = true; try { await api('wake', { id: item.id }); say('Wake-up sent. Give it ~20 seconds, then Refresh.'); } catch (error) { say(error.message); } wake.disabled = false; };
        row.append(wake);
      }
      row.append(play); box.append(row);
    }
  } catch (error) { box.textContent = ''; say(error.message); if (error.status === 401) refresh(); }
}
$('refresh').onclick = loadConsoles;

// ---- Settings ----
function fillSettings(settings) {
  if (!settings || document.activeElement?.closest('#settings')) return;
  $('resolution').value = String(settings.resolution);
  $('bitrate').value = settings.maxBitrateKbps;
  $('jitter').value = settings.jitterBufferMs ?? '';
}
const jitterOk = typeof RTCRtpReceiver !== 'undefined' && 'jitterBufferTarget' in RTCRtpReceiver.prototype;
$('jitter-row').hidden = !jitterOk;
$('settings').onsubmit = async event => {
  event.preventDefault();
  try {
    const jitter = $('jitter').value.trim();
    const status = await api('settings', { resolution: Number($('resolution').value), maxBitrateKbps: Number($('bitrate').value), jitterBufferMs: jitter === '' ? null : Number(jitter) });
    $('settings-note').textContent = 'Saved. Applies to the next session.'; fillSettings(status.settings);
  } catch (error) { $('settings-note').textContent = error.message; }
};

// ---- Playing ----
function line(text) { $('status-line').textContent = text || ''; }
async function play_(item) {
  say(''); $('stage').hidden = false; $('bar').hidden = true; $('menu').hidden = true;
  try {
    line('Starting the session…');
    await api('session', { consoleId: item.id });
    const start = Date.now();
    for (;;) {
      const { state, error } = await api('session/state');
      if (state === 'Provisioned') break;
      if (state === 'Failed') throw new Error(error || 'The console refused the session.');
      if (Date.now() - start > 90_000) throw new Error('The console took too long to start.');
      line(state === 'ReadyToConnect' ? 'Signing the console in…' : 'Waking the console…');
      await sleep(1000);
    }
    const settings = (await api('settings')) ;
    player = new window.XboxPlayerLib.xCloudPlayer('playerContainer', { bitrateKbps: settings.maxBitrateKbps, jitterBufferMs: settings.jitterBufferMs });
    player._peerConnection.addEventListener('connectionstatechange', onConnState);
    line('Connecting…');
    const offer = await player.createOffer();
    const answer = await api('session/sdp', { sdp: offer.sdp });
    await player.setRemoteSDP(JSON.parse(answer.exchangeResponse).sdp);
    await gathered(player._peerConnection);
    const mine = (await player.getICECandidates()).map(c => JSON.stringify({ candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex, usernameFragment: c.usernameFragment }));
    const theirs = await api('session/ice', { candidates: mine });
    await player.setRemoteIceCandidates(JSON.parse(theirs.exchangeResponse));
    keepalive = setInterval(() => api('session/keepalive', {}).catch(() => {}), 30_000);
  } catch (error) { line(''); await stop_(error.message); }
}
function gathered(pc) {
  return new Promise(resolve => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const done = () => { if (pc.iceGatheringState === 'complete') { pc.removeEventListener('icegatheringstatechange', done); resolve(); } };
    pc.addEventListener('icegatheringstatechange', done); setTimeout(resolve, 2500);
  });
}
function onConnState() {
  const state = player?._peerConnection.connectionState;
  if (state === 'connected') {
    line(''); setTimeout(() => { if (!player || gamepad) return; gamepad = new window.XboxPlayerLib.Gamepad(0, { enable_keyboard: false }); gamepad.attach(player); }, 500);
    statsTimer ??= setInterval(updateStats, 1000);
  } else if (state === 'failed' || state === 'disconnected' || state === 'closed') {
    line(state === 'failed' ? 'Could not connect directly to the Xbox (network). ' : 'Connection lost. ');
    if (state !== 'disconnected') stop_(null, true);
  }
}
async function stop_(message, keepLine) {
  clearInterval(keepalive); keepalive = null; clearInterval(statsTimer); statsTimer = null; last = null;
  try { gamepad?.detach(); } catch {} gamepad = null;
  try { player?.destroy(); } catch {} player = null;
  $('playerContainer').textContent = '';
  const text = $('status-line').textContent;
  await api('session/stop', {}).catch(() => {});
  $('stage').hidden = true; $('bar').hidden = false; $('menu').hidden = false; $('stats').hidden = true;
  say(message || (keepLine ? text : '')); refresh().catch(() => {});
}
$('stop').onclick = () => stop_();
addEventListener('pagehide', () => { if (player) api('session/stop', {}, { keepalive: true }).catch(() => {}); });

// ---- Stats overlay: bitrate, RTT, packet loss, frames dropped (tap Stats to toggle) ----
$('toggle-stats').onclick = () => { $('stats').hidden = !$('stats').hidden; if (!$('stats').hidden) updateStats(); };
async function updateStats() {
  if (!player || $('stats').hidden) return;
  const report = await player._peerConnection.getStats();
  let video = null, rtt = null, jitterTarget = null;
  report.forEach(item => {
    if (item.type === 'inbound-rtp' && item.kind === 'video') video = item;
    if (item.type === 'candidate-pair' && item.nominated && item.currentRoundTripTime !== undefined) rtt = item.currentRoundTripTime;
  });
  if (!video) { $('stats').textContent = 'Waiting for video…'; return; }
  const now = performance.now();
  const kbps = last ? Math.round((video.bytesReceived - last.bytes) * 8 / (now - last.at)) : 0;
  const lostNow = last ? video.packetsLost - last.lost : 0, recvNow = last ? video.packetsReceived - last.recv : 0;
  last = { bytes: video.bytesReceived, at: now, lost: video.packetsLost, recv: video.packetsReceived };
  const pct = recvNow + lostNow > 0 ? (100 * lostNow / (recvNow + lostNow)).toFixed(1) : '0.0';
  $('stats').textContent = [
    `Bitrate  ${(kbps / 1000).toFixed(1)} Mbps`,
    `RTT      ${rtt === null ? '–' : Math.round(rtt * 1000) + ' ms'}`,
    `Loss     ${pct}% (${video.packetsLost} total)`,
    `Dropped  ${video.framesDropped ?? 0} frames`,
    `Video    ${video.frameWidth || '?'}x${video.frameHeight || '?'} @ ${Math.round(video.framesPerSecond || 0)} fps`,
    `Jitter   ${Math.round((video.jitter || 0) * 1000)} ms`,
  ].join('\n');
}

refresh().catch(error => { $('state').textContent = 'Offline'; say(error.message); });
