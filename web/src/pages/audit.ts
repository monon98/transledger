import { api } from '../api';

export async function loadAudit(_ctx: AppContext) {
  const a = await api('/audit').catch(() => []);
  document.getElementById('auditLog')!.textContent = (Array.isArray(a) ? a : []).map(x => {
    const metaRaw = x.meta == null ? '' : (typeof x.meta === 'string' ? x.meta : JSON.stringify(x.meta));
    const meta = metaRaw && metaRaw !== '{}' && metaRaw !== 'null' ? ' ' + metaRaw : '';
    const result = x.result ? ' ' + x.result : '';
    return `[${new Date(x.ts).toLocaleString()}] ${x.actor} ${x.action} ${x.target || ''}${result}${meta}`;
  }).join('\n');
}

