// Play Xbox client page: PHASE 1 placeholder. Phase 2 adds the WebRTC player.
(async () => {
  const state = document.getElementById('state');
  try {
    let key = ''; try { key = sessionStorage.getItem('vp-device-key') || ''; } catch {}
    const r = await fetch('/api/xbox/status', { headers: key ? { 'x-vp-device': key } : {} });
    if (r.status === 401) { location.href = '/'; return; }
    const data = await r.json();
    state.textContent = r.ok ? 'Not set up' : 'Locked';
    if (data.message) document.getElementById('message').textContent = data.message;
  } catch { state.textContent = 'Offline'; }
})();
