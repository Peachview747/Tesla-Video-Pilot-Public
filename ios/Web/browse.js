// The private browser page: shows the screenshot the Pi takes and sends taps,
// typing and Enter back. It asks for a fresh picture about twice a second.
const $ = id => document.getElementById(id);
const SCREEN = {width: 900, height: 1000};
let polling = null;

// Same PIN handling as Pi Health: send this tab's unlock key; if the Pi says
// the PIN is needed, go to the portal's PIN screen.
function headers(extra = {}) {
  let key = ''; try { key = sessionStorage.getItem('vp-device-key') || ''; } catch {}
  return key ? {...extra, 'x-vp-device': key} : extra;
}
async function call(path, body) {
  const response = await fetch(path, {method: body ? 'POST' : 'GET', cache: 'no-store',
    headers: headers(body ? {'content-type': 'application/json'} : {}), body: body ? JSON.stringify(body) : undefined});
  if (response.status === 401) { location.href = '/'; throw new Error('Enter the PIN.'); }
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `The Pi answered ${response.status}.`);
  return response.json();
}
function setState(status) {
  const on = status.active && status.state === 'open';
  $('state').textContent = status.active ? (on ? 'Open' : 'Starting…') : 'Off';
  $('start').hidden = status.active; $('stop').hidden = !status.active;
  $('work').hidden = !on; document.body.classList.toggle('live', status.active);
  $('message').textContent = status.message || '';
}
async function refreshScreen() {
  try {
    const response = await fetch('/api/browse/screen', {cache: 'no-store', headers: headers()});
    if (response.status === 401) { location.href = '/'; return; }
    if (!response.ok) return;
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = ''; for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    $('screen').src = 'data:image/jpeg;base64,' + btoa(binary);
  } catch {}
}
function startPolling() { if (!polling) polling = setInterval(refreshScreen, 500); }
function stopPolling() { clearInterval(polling); polling = null; }
async function refreshStatus() {
  try {
    const status = await call('/api/browse/status');
    setState(status);
    if (status.active && status.state === 'open') startPolling(); else stopPolling();
  } catch (error) { $('message').textContent = error.message; }
}
async function send(input) {
  try { await call('/api/browse/input', input); setTimeout(refreshScreen, 150); }
  catch (error) { $('message').textContent = error.message; }
}
$('start').onclick = async () => {
  $('message').textContent = 'Opening…';
  try { setState(await call('/api/browse/start', {})); } catch (error) { $('message').textContent = error.message; }
  refreshStatus();
};
$('stop').onclick = async () => { try { setState(await call('/api/browse/stop', {})); } catch {} stopPolling(); };
// Touch and mouse on the picture: a short tap clicks; a drag turns the wheel in
// Firefox (finger up = page moves up). The picture takes the drag so the portal
// page behind it never scrolls (touch-action: none in the CSS, plus preventDefault).
const WHEEL_PX = 40;      // screen pixels of finger travel per wheel click
const TAP_SLOP = 10;      // CSS pixels of movement still counted as a tap
let drag = null, wheelPending = 0, wheelAt = null, wheelBusy = false;
function toScreen(event) {
  // The picture is letterboxed (object-fit: contain), so map from the drawn area.
  const rect = $('screen').getBoundingClientRect();
  const scale = Math.min(rect.width / SCREEN.width, rect.height / SCREEN.height);
  const left = rect.left + (rect.width - SCREEN.width * scale) / 2, top = rect.top + (rect.height - SCREEN.height * scale) / 2;
  const clamp = (v, max) => Math.max(0, Math.min(max - 1, v));
  return {x: clamp(Math.round((event.clientX - left) / scale), SCREEN.width), y: clamp(Math.round((event.clientY - top) / scale), SCREEN.height)};
}
async function flushWheel() {
  if (wheelBusy || !wheelPending) return;
  wheelBusy = true;
  const clicks = Math.max(-20, Math.min(20, wheelPending)); wheelPending -= clicks;
  try { await call('/api/browse/input', {type: 'scroll', x: wheelAt.x, y: wheelAt.y, clicks}); refreshScreen(); }
  catch (error) { $('message').textContent = error.message; wheelPending = 0; }
  wheelBusy = false;
  if (wheelPending) flushWheel();
}
function scrollBy(clicks, at) {
  wheelPending += clicks; wheelAt = at || {x: SCREEN.width / 2, y: SCREEN.height / 2};
  flushWheel();
}
const stageEl = $('stage');  // the whole black area takes the touch, not just the picture
stageEl.addEventListener('pointerdown', event => {
  event.preventDefault();
  stageEl.setPointerCapture?.(event.pointerId);
  drag = {id: event.pointerId, startX: event.clientX, startY: event.clientY, lastY: event.clientY, moved: false, carry: 0};
});
stageEl.addEventListener('pointermove', event => {
  if (!drag || event.pointerId !== drag.id) return;
  event.preventDefault();
  if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > TAP_SLOP) drag.moved = true;
  if (!drag.moved) return;
  const rect = stageEl.getBoundingClientRect();
  const scale = Math.min(rect.width / SCREEN.width, rect.height / SCREEN.height) || 1;
  drag.carry += (drag.lastY - event.clientY) / scale; // finger up = scroll down
  drag.lastY = event.clientY;
  const clicks = Math.trunc(drag.carry / WHEEL_PX);
  if (clicks) { drag.carry -= clicks * WHEEL_PX; scrollBy(clicks, toScreen(event)); }
});
function endDrag(event, cancelled) {
  if (!drag || event.pointerId !== drag.id) return;
  event.preventDefault();
  const finished = drag; drag = null;
  if (!finished.moved && !cancelled) { const at = toScreen(event); send({type: 'click', x: at.x, y: at.y}); }
}
stageEl.addEventListener('pointerup', event => endDrag(event, false));
stageEl.addEventListener('pointercancel', event => endDrag(event, true));
stageEl.addEventListener('wheel', event => { event.preventDefault(); scrollBy(Math.sign(event.deltaY) * Math.max(1, Math.round(Math.abs(event.deltaY) / 100)), toScreen(event)); }, {passive: false});
for (const name of ['touchstart', 'touchmove']) stageEl.addEventListener(name, event => event.preventDefault(), {passive: false});
stageEl.addEventListener('contextmenu', event => event.preventDefault());
$('scroll-up').onclick = () => scrollBy(-6);
$('scroll-down').onclick = () => scrollBy(6);
$('typing').onsubmit = event => {
  event.preventDefault();
  const value = $('text').value;
  if (value) send({type: 'text', text: value});
  $('text').value = '';
};
$('enter').onclick = () => send({type: 'key', key: 'Return'});
refreshStatus();
setInterval(() => { if (!document.hidden) refreshStatus(); }, 5000);
