/**
 * Web 目标语言选择：与后端白名单共用同一份定义。
 * 这里的下拉框是“新建/导入任务的全局默认语言”，由服务端 app_settings 持久化；
 * 任务自身语言在创建时落库，运行/重译/自动补译由后端按任务保存的语言执行。
 */
import {
  DEFAULT_TARGET_LANG,
  TARGET_LANGS,
  normalizeTargetLang,
  targetLangLabel,
  type TargetLangCode,
} from '../../src/domain/translation/languages';

const SELECT_ID = 'targetLangSelect';

export { DEFAULT_TARGET_LANG, TARGET_LANGS, normalizeTargetLang, targetLangLabel };
export type { TargetLangCode };

/** 当前页面选择的默认语言；选择框不存在或值非法时回退简体中文。 */
export function currentTargetLang(): TargetLangCode {
  const select = document.getElementById(SELECT_ID) as HTMLSelectElement | null;
  return normalizeTargetLang(select?.value) ?? DEFAULT_TARGET_LANG;
}

/** 把服务端默认语言写回下拉框；未知值回退默认并返回最终值。 */
export function setTargetLangSelect(raw: unknown): TargetLangCode {
  const lang = normalizeTargetLang(raw) ?? DEFAULT_TARGET_LANG;
  const select = document.getElementById(SELECT_ID) as HTMLSelectElement | null;
  if (select) select.value = lang;
  return lang;
}

/** 填充目标语言下拉框；可重复调用，不读写浏览器存储。 */
export function initTargetLangSelect(): void {
  const select = document.getElementById(SELECT_ID) as HTMLSelectElement | null;
  if (!select) return;
  if (!select.options || select.options.length === 0) {
    select.innerHTML = TARGET_LANGS.map((l) => `<option value="${l.code}">${l.label}（${l.code}）</option>`).join('');
  }
  select.value = currentTargetLang();
}
