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
  $('stage').hidden = !on; $('typing').hidden = !on;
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
$('screen').addEventListener('click', event => {
  const rect = $('screen').getBoundingClientRect();
  const x = Math.round((event.clientX - rect.left) * SCREEN.width / rect.width);
  const y = Math.round((event.clientY - rect.top) * SCREEN.height / rect.height);
  send({type: 'click', x, y});
});
$('typing').onsubmit = event => {
  event.preventDefault();
  const value = $('text').value;
  if (value) send({type: 'text', text: value});
  $('text').value = '';
};
$('enter').onclick = () => send({type: 'key', key: 'Return'});
refreshStatus();
setInterval(() => { if (!document.hidden) refreshStatus(); }, 5000);
