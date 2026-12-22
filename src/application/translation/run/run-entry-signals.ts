import { ContentShieldDetector } from 'content-shield';
import { EN } from 'content-shield/languages/en';
import { ZH } from 'content-shield/languages/zh';
import { JA } from 'content-shield/languages/ja';
import { classifyEntryText } from '../../../domain/text/rules.js';
import { logSwallowed } from '../../../infrastructure/logging/logger.js';

const adultDetector = new ContentShieldDetector({ languages: ['en', 'zh', 'ja'], languageData: { en: EN, zh: ZH, ja: JA }, fuzzyMatching: false, categories: ['sexual'] });

/**
 * Batch guard helper: safely access first element of a batch array.
 * Replaces non-null assertions on the batch head with explicit checks.
 * Throws a structured error if the batch is unexpectedly empty.
 */
export function batchFirst<T>(batch: T[]): T {
  const first = batch[0];
  if (first === undefined) {
    throw new Error('Internal error: batchFirst called on empty batch');
  }
  return first;
}
/** EntryKind 瞬时路由标签：认领时按原文现算、不落库；code 类优先本地翻译节点，其余普通。 */
export function entryKindForText(text: string): 'plain' | 'code' | 'keep' {
  try { const c = classifyEntryText(text); if (c.skipReason === 'code' || c.skipReason === 'id' || c.skipReason === 'command') return 'code'; } catch (e) { logSwallowed('run-entry-signals.ts', e); }
  if (/\b[A-Za-z_][\w]*(_\w+)+\b/.test(text)) return 'code';
  return 'plain';
}
/** 成人内容瞬时标记：content-shield sexual 类别检测（关模糊匹配，en/zh/ja）、不落库；命中后优先具备 adult 能力的翻译节点（无则回退全池）。 */
export async function isAdultText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    const r = await adultDetector.analyze(text);
    return (r.matches ?? []).length > 0;
  } catch { return false; }
}
export async function batchAdultFlags(texts: string[]): Promise<boolean[]> {
  if (!texts.length) return [];
  try {
    const rs = await adultDetector.batchAnalyze(texts);
    return rs.map((r) => (r.matches ?? []).length > 0);
  } catch { return texts.map(() => false); }
}
