/**
 * 守护进程路由共享 HTTP 辅助函数。
 */
import type { Storage } from '../../infrastructure/storage/storage.js';
import { resolve, isAbsolute, sep } from 'node:path';
import { getSetting as repoGetSetting, setSetting as repoSetSetting, getProxySetting } from '../../infrastructure/storage/repositories/settings.js';
import { logSwallowed } from '../../infrastructure/logging/logger.js';

export function sanitizeName(value: unknown): string {
  return String(value ?? '').replace(/[\\/\x00-\x1f\x7f]/g, '').trim();
}

export function safeOutputPath(input: unknown): string | null {
  const base = resolve(process.cwd(), 'data/output');
  if (input == null) return null;
  let s = String(input);
  s = s.replace(/^\.?[\\/]/, '');
  if (/^data[\\/]output[\\/]/i.test(s)) s = s.replace(/^data[\\/]output[\\/]/i, '');
  const r = isAbsolute(s) ? resolve(s) : resolve(base, s);
  if (r === base) return r;
  if (r.startsWith(base + sep)) return r;
  return null;
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function rowCount(v: unknown): number {
  return (typeof v === 'number' && Number.isFinite(v)) ? v : Number(v ?? 0) || 0;
}

export function getSetting(storage: Storage, key: string): string | null {
  try {
    const v = repoGetSetting(storage.db, key);
    if (v !== undefined) return v;
  } catch (e) { logSwallowed('http-helpers.ts', e); }
  try {
    const v2 = getProxySetting(storage.db, key);
    if (v2 !== undefined) return v2;
  } catch (e) { logSwallowed('http-helpers.ts', e); }
  return null;
}

export function setSetting(storage: Storage, key: string, value: string): void {
  repoSetSetting(storage.db, key, value);
}

export function getRetentionDays(storage: Storage, key: string, def: number): number {
  const v = getSetting(storage, key);
  const n = v != null ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : def;
}
