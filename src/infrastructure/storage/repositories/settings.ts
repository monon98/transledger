import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare, cachedGet } from '../statement-cache.js';
import { DEFAULT_TARGET_LANG, normalizeTargetLang, type TargetLangCode } from '../../../domain/translation/languages.js';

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

/** app_settings 中“新建/导入任务的全局默认目标语言”的键；仅作新任务缺省值。 */
export const DEFAULT_TARGET_LANG_KEY = 'defaultTargetLang';

/** 全局导入默认语言；未配置或值损坏时回落简体中文。已有任务不受该设置影响。 */
export function getDefaultTargetLang(db: DatabaseSync): TargetLangCode {
  return normalizeTargetLang(getSetting(db, DEFAULT_TARGET_LANG_KEY)) ?? DEFAULT_TARGET_LANG;
}

/** 持久化全局导入默认语言；只接受白名单语言，非法值抛错。 */
export function setDefaultTargetLang(db: DatabaseSync, raw: unknown): TargetLangCode {
  const lang = normalizeTargetLang(raw);
  if (!lang) throw new Error(`unsupported default target language: ${String(raw)}`);
  setSetting(db, DEFAULT_TARGET_LANG_KEY, lang);
  return lang;
}

export function getProxySetting(db: DatabaseSync, key: string): string | undefined {
  const row = cachedGet<{ value?: unknown }>(db, 'SELECT value FROM proxy_settings WHERE key=?', key);
  return row?.value != null ? String(row.value) : undefined;
}

export function getProxySettingRow(db: DatabaseSync, key: string): { value?: unknown } | undefined {
  return cachedGet<{ value?: unknown }>(db, 'SELECT value FROM proxy_settings WHERE key=?', key);
}

export function setProxySetting(db: DatabaseSync, key: string, value: string): void {
  cachedPrepare(db, 'INSERT INTO proxy_settings (key,value) VALUES (?,?)').run(key, value);
}
