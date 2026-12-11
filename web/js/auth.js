// Authentication helpers (moved from apm.js).
export let authToken = '';
try { authToken = localStorage.getItem('authToken') || ''; } catch (_) {}

export function setToken(t) {
  authToken = t || '';
  try {
    if (authToken) localStorage.setItem('authToken', authToken);
    else localStorage.removeItem('authToken');
  } catch (_) {}
}

export async function ensureAuth() {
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
        setToken(j.token);
        return authToken;
      }
    }
  } catch (_) {}
  return '';
}
