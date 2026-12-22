/**
 * 领域层：目标翻译语言白名单与归一化。
 * API、任务运行、产物登记与 Web 选择框共用同一份列表；未知语言必须显式报错，不能静默回退到中文。
 */

export const TARGET_LANGS = [
  { code: 'zh-CN', label: '简体中文' },
  { code: 'zh-TW', label: '繁體中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'es', label: 'Español' },
  { code: 'ru', label: 'Русский' },
  { code: 'pt', label: 'Português' },
  { code: 'it', label: 'Italiano' },
  { code: 'ar', label: 'العربية' },
  { code: 'th', label: 'ไทย' },
  { code: 'vi', label: 'Tiếng Việt' },
  { code: 'id', label: 'Bahasa Indonesia' },
  { code: 'tr', label: 'Türkçe' },
  { code: 'nl', label: 'Nederlands' },
  { code: 'pl', label: 'Polski' },
  { code: 'hi', label: 'हिन्दी' },
] as const;

export type TargetLangCode = (typeof TARGET_LANGS)[number]['code'];

export const DEFAULT_TARGET_LANG: TargetLangCode = 'zh-CN';

/** 历史数据/外部调用里出现过的中文标签与语言别名，统一折算成白名单代码。 */
const TARGET_LANG_ALIASES: Readonly<Record<string, TargetLangCode>> = {
  zh: 'zh-CN',
  'zh-cn': 'zh-CN',
  'zh-hans': 'zh-CN',
  'zh-sg': 'zh-CN',
  'zh-tw': 'zh-TW',
  'zh-hant': 'zh-TW',
  'zh-hk': 'zh-TW',
  'zh-mo': 'zh-TW',
};

const TARGET_LANG_BY_LOWER = new Map<string, TargetLangCode>([
  ...TARGET_LANGS.map((l): [string, TargetLangCode] => [l.code.toLowerCase(), l.code]),
  ...Object.entries(TARGET_LANG_ALIASES),
]);

/** 归一化目标语言代码；空值或非字符串返回 null（调用方决定回退或报错）。 */
export function normalizeTargetLang(raw: unknown): TargetLangCode | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  return TARGET_LANG_BY_LOWER.get(key) ?? null;
}

export function isSupportedTargetLang(raw: unknown): raw is TargetLangCode {
  return normalizeTargetLang(raw) !== null;
}

/** 面向用户的语言名称；未知代码原样返回，便于展示历史产物或排错。 */
export function targetLangLabel(raw: unknown): string {
  const code = normalizeTargetLang(raw);
  if (code) return TARGET_LANGS.find((l) => l.code === code)?.label ?? code;
  return typeof raw === 'string' ? raw : '';
}

export function supportedTargetLangList(): string {
  return TARGET_LANGS.map((l) => l.code).join('、');
}

export function unsupportedTargetLangMessage(raw: unknown): string {
  return `不支持的目标语言：${String(raw)}（支持：${supportedTargetLangList()}）`;
}
