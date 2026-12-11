import { authToken as _getToken, ensureAuth, setToken } from './auth.js';

// Re-export authToken live binding is not possible as mutable; expose getter via function.
export { ensureAuth } from './auth.js';

async function currentToken() {
  // access module-level token through ensureAuth/getToken closure
  return ensureAuth().then(() => null).catch(() => null);
}

export async function downloadWithAuth(url, filename) {
  const token = await ensureAuth();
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

export async function api(path, opts) {
  const o = Object.assign({}, opts || {});
  o.headers = Object.assign({}, o.headers || {});
  let token0 = await ensureAuth();
  if (token0) o.headers.Authorization = 'Bearer ' + token0;
  let r = await fetch(path, o);
  if (r.status === 401) {
    setToken('');
    const token1 = await ensureAuth();
    if (token1) { o.headers.Authorization = 'Bearer ' + token1; r = await fetch(path, o); }
  }
  if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
  const ct = r.headers.get('content-type') || '';
  return ct.includes('json') ? r.json() : r.text();
}
