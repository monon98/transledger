/**
 * 术语表（glossary）领域：在文本中应用固定术语替换。
 */

import type { GlossaryTerm } from '../translation/entry.js';

/**
 * 按术语表中的固定译文规则替换文本中的术语。
 * @param text 原始文本。
 * @param terms 术语表条目列表。
 * @returns 替换后的文本。
 */
export function applyGlossary(text: string, terms: GlossaryTerm[]): string {
  let out = text;
  for (const t of terms) {
    if (t.type === 'fixed' && t.fixedRendering) {
      // 转义术语中的正则特殊字符，避免构造非法 RegExp
      const re = new RegExp(t.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
      out = out.replace(re, t.fixedRendering);
    }
  }
  return out;
}
