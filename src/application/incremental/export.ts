/**
 * 应用层：增量翻译导出，筛选已翻译条目。
 */

/** 导出的翻译条目。 */
export interface ExportedTranslation { idx: number; source: string; target: string; sourceHash: string; }

/**
 * 从条目列表中筛选出已有目标译文的条目并导出。
 * @param entries 原始条目列表。
 * @returns 已翻译条目列表。
 */
export function exportTranslated(entries: { idx: number; source: string; target?: string; state?: string | undefined; sourceHash: string }[]): ExportedTranslation[] {
  // 待选择（retranslated）/需重译未采纳时以源文展示，不导出未采纳译文
  return entries.filter(e => !!e.target && e.state !== 'failed' && e.state !== 'untranslated').map(e => ({ idx: e.idx, source: e.source, target: (e.state === 'retranslated' || e.state === 'needs_retranslate') ? e.source : e.target!, sourceHash: e.sourceHash }));
}
