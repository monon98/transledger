import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedGet } from '../statement-cache.js';

export function getSetting(db: DatabaseSync, key: string): string | undefined {
  const row = cachedGet<{ value?: unknown }>(db, 'SELECT value FROM app_settings WHERE key=?', key);
  return row?.value != null ? String(row.value) : undefined;
}

export function setSetting(db: DatabaseSync, key: string, value: string): void {
  cachedPrepare(db, "INSERT INTO app_settings (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run(key, value, Date.now());
}

/** app_settings 中“是否过滤代码片段”的键：'1' 过滤（缺省），'0' 放行 code 类规则。 */
export const CODE_SNIPPET_FILTER_KEY = 'filterCodeSnippets';

/** 是否过滤代码片段（纯代码/符号/变量引用/着色器/样式声明等 skipReason='code' 的规则）。缺省开启。 */
export function isCodeSnippetFilterEnabled(db: DatabaseSync): boolean {
  return getSetting(db, CODE_SNIPPET_FILTER_KEY) !== '0';
}

/** 持久化代码片段过滤开关；关闭后 numeric / id / command 仍照常跳过。 */
export function setCodeSnippetFilterEnabled(db: DatabaseSync, enabled: boolean): void {
  setSetting(db, CODE_SNIPPET_FILTER_KEY, enabled ? '1' : '0');
}

export function getProxySetting(db: DatabaseSync, key: string): string | undefined {
  const row = cachedGet<{ value?: unknown }>(db, 'SELECT value FROM proxy_settings WHERE key=?', key);
  return row?.value != null ? String(row.value) : undefined;
}

export function setProxySetting(db: DatabaseSync, key: string, value: string): void {
  cachedPrepare(db, 'INSERT INTO proxy_settings (key,value) VALUES (?,?)').run(key, value);
}
