/**
 * 翻译领域：翻译结果校验。
 */

import type { TranslationResult } from './entry.js';

/**
 * 校验翻译结果是否有效（成功且目标非空）。
 * @param r 翻译结果。
 * @returns 校验结果与失败原因。
 */
export function validateResult(r: TranslationResult): { ok: boolean; reason?: string } {
  if (!r.ok) return { ok: false, reason: r.error ?? 'not ok' };
  if (!r.target || r.target.trim().length === 0) return { ok: false, reason: 'empty target' };
  return { ok: true };
}
