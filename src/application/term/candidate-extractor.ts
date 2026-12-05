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
const STOP = new Set(['the','and','for','are','but','not','you','all','can','her','was','one','our','out','this','that','with','have','from','they','will','your','said','each','which','their','time','about','would','there','could','other','into','more','some','than','then','when','what','where','who','how','why','also','just','only','even','back','after','before','between','through','during','without','under','over','again','further','once','here','there','any','both','few','most','such','nor','too','very','should','now']);
export function extractCandidateTerms(texts: string[], minCount = 2): CandidateTerm[] {
  const freq = new Map<string, number>();
  const canonical = new Map<string, string>();
  for (const t of texts) {
    const matches = t.match(/\b[A-Z][a-zA-Z]{2,}\b/g) ?? [];
    for (const m of matches) {
      const key = m.toLowerCase();
      if (STOP.has(key)) continue;
      if (!canonical.has(key)) canonical.set(key, m);
      freq.set(key, (freq.get(key) ?? 0) + 1);
    }
  }
  return [...freq.entries()]
    .filter(([, c]) => c >= minCount)
    .map(([key, count]) => ({ term: canonical.get(key)!, count }))
    .sort((a, b) => b.count - a.count);
}
