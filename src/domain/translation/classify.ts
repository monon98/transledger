/**
 * 翻译领域：条目分类逻辑。
 */

import type { EntryKind } from './entry.js';
import { isNoTranslationText } from '../text/special.js';

/**
 * 根据文本内容与长度对条目进行分类。
 * @param text 原始文本。
 * @returns 条目类型。
 */
export function classifyEntry(text: string): EntryKind {
  const t = text.trim();
  if (t.length === 0) return 'abnormal';
  // 纯数字/编号 → number（导入时标记 no-translation，不入翻译队列；模式与边界见 domain/text/special.ts）
  if (isNoTranslationText(t)) return 'number';
  // 含代码关键字与大括号/分号，判定为代码
  if (/[{};]/.test(t) && /var|function|const|let/.test(t)) return 'code';
  // 含占位符模式
  if (/[{}%]/.test(t) || /%s|%d|\\n/.test(t)) return 'placeholder';
  if (t.length < 30) return 'short';
  if (t.length > 2000) return 'long';
  return 'normal';
}
