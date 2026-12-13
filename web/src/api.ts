import { ensureAuth, setToken } from './auth';

// Re-export authToken live binding is not possible as mutable; expose getter via function.
export { ensureAuth } from './auth';

export async function downloadWithAuth(url: string, filename: string) {
  const token = await ensureAuth();
  const r = await fetch(url, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
  if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
  const blob = await r.blob();
  const cd = r.headers.get('content-disposition') || '';
  const m = cd.match(/filename="?([^";]+)"?/);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = m ? m[1] : filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export async function api(path: string, opts?: RequestInit) {
  const o: RequestInit = { ...opts };
  const headers: Record<string, string> = {};
  Object.assign(headers, o.headers || {});
  o.headers = headers;
  let token0 = await ensureAuth();
  if (token0) headers.Authorization = 'Bearer ' + token0;
  let r = await fetch(path, o);
  if (r.status === 401) {
    setToken('');
    const token1 = await ensureAuth();
    if (token1) { headers.Authorization = 'Bearer ' + token1; r = await fetch(path, o); }
  }
  if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
  const ct = r.headers.get('content-type') || '';
  return ct.includes('json') ? r.json() : r.text();
}
