// API Request Module - handles authentication and API calls
let authToken = '';
try { authToken = localStorage.getItem('authToken') || ''; } catch (_) {}

async function ensureAuth() {
  if (authToken) return authToken;
  try {
    const r = await fetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    if (r.ok) {
      const j = await r.json();
      if (j && j.token) {
        authToken = j.token;
        try { localStorage.setItem('authToken', authToken); } catch (_) {}
        return authToken;
      }
    }
  } catch (_) {}
  return '';
}

async function downloadWithAuth(url, filename) {
  const token = authToken || await ensureAuth();
  const r = await fetch(url, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
  if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
  const blob = await r.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function api(path, opts) {
  const o = Object.assign({}, opts || {});
  o.headers = Object.assign({}, o.headers || {});
  const token0 = authToken || await ensureAuth();
  if (token0) o.headers.Authorization = 'Bearer ' + token0;
  let r = await fetch(path, o);
  if (r.status === 401) {
    authToken = '';
    try { localStorage.removeItem('authToken'); } catch (_) {}
    const token1 = await ensureAuth();
    if (token1) { o.headers.Authorization = 'Bearer ' + token1; r = await fetch(path, o); }
  }
  if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
  const ct = r.headers.get('content-type') || '';
  return ct.includes('json') ? r.json() : r.text();
}

export { authToken, ensureAuth, downloadWithAuth, api };