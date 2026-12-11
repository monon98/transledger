import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedGet } from '../statement-cache.js';

export function getSetting(db: DatabaseSync, key: string): string | undefined {
  const row = cachedGet<{ value?: unknown }>(db, 'SELECT value FROM app_settings WHERE key=?', key);
  return row?.value != null ? String(row.value) : undefined;
}

export function setSetting(db: DatabaseSync, key: string, value: string): void {
  cachedPrepare(db, "INSERT INTO app_settings (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(key, value, Date.now());
}

export function getProxySetting(db: DatabaseSync, key: string): string | undefined {
  const row = cachedGet<{ value?: unknown }>(db, 'SELECT value FROM proxy_settings WHERE key=?', key);
  return row?.value != null ? String(row.value) : undefined;
}

export function setProxySetting(db: DatabaseSync, key: string, value: string): void {
  cachedPrepare(db, 'INSERT INTO proxy_settings (key,value) VALUES (?,?)').run(key, value);
}
