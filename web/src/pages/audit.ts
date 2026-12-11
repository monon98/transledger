// @ts-nocheck
import { api } from '../api';

export async function loadAudit(_ctx) {
  const a = await api('/audit').catch(() => []);
  document.getElementById('auditLog').textContent = (Array.isArray(a) ? a : []).map(x => `[${new Date(x.ts).toLocaleString()}] ${x.actor} ${x.action} ${x.target || ''}`).join('\n');
}

