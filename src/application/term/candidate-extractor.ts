/**
 * 应用层：候选术语提取。
 */

/** 候选术语及出现次数。 */
export interface CandidateTerm { term: string; count: number; }

/**
 * 从文本列表中提取候选术语（大写开头单词/长词），按频次过滤排序。
 * @param texts 文本列表。
 * @param minCount 最小出现次数，默认 2。
 * @returns 候选术语列表。
 */
export function extractCandidateTerms(texts: string[], minCount = 2): CandidateTerm[] {
  const freq = new Map<string, number>();
  for (const t of texts) {
    // 大写开头的专有名词
    const matches = t.match(/\b[A-Z][a-zA-Z]{2,}\b/g) ?? [];
    for (const m of matches) freq.set(m, (freq.get(m) ?? 0) + 1);
    // 长单词序列
    const words = t.split(/\s+/).filter(w => w.length >= 3);
    for (const w of words) freq.set(w, (freq.get(w) ?? 0) + 1);
  }
  return [...freq.entries()]
    .filter(([, c]) => c >= minCount)
    .map(([term, count]) => ({ term, count }))
    .sort((a, b) => b.count - a.count);
}
