/**
 * 应用层：候选术语提取。
 */

/** 候选术语及出现次数。 */
export interface CandidateTerm { term: string; count: number; kind: 'keep' | 'fixed' | 'candidate'; }

/**
 * 初步分类启发式：
 *  - 全大写或含数字 → 保留原文 (keep)
 *  - 含中文/非 ASCII → 候选术语 (candidate)
 *  - 其余 → 候选术语 (candidate)
 */
function classifyKind(term: string): 'keep' | 'fixed' | 'candidate' {
  if (/^[A-Z0-9][A-Z0-9\s\-_]*$/.test(term) && /[0-9]/.test(term) === false && term === term.toUpperCase()) {
    return 'keep';
  }
  if (/[A-Z0-9]/.test(term) && !/[a-z]/.test(term)) {
    return 'keep';
  }
  return 'candidate';
}

/**
 * 从文本列表中提取候选术语（大写开头的完整短语，支持多词短语），按频次过滤排序。
 *
 * 最小频次策略（自适应）：
 *  - 基础阈值：根据文本量（条目数 + 总字符数）动态调整
 *    · ≤5 条目：minCount=1（短文本，保留所有候选）
 *    · 6-20 条目：minCount=2
 *    · 21-50 条目：minCount=3
 *    · >50 条目：minCount = max(3, floor(N * 0.05))（5% 相对阈值）
 *  - 长度加权：多词术语（≥2 词）阈值降低 1（更具体，噪声更低）
 *  - 单词术语（1 词）阈值提高 1（更通用，噪声更高）
 *
 * @param texts 文本列表。
 * @param minCount 最小出现次数。若为 0 或未传入，使用自适应策略。
 * @returns 候选术语列表。
 */
const STOP = new Set(['the','and','for','are','but','not','you','all','can','her','was','one','our','out','this','that','with','have','from','they','will','your','said','each','which','their','time','about','would','there','could','other','into','more','some','than','then','when','what','where','who','how','why','also','just','only','even','back','after','before','between','through','during','without','under','over','again','further','once','here','there','any','both','few','most','such','nor','too','very','should','now']);

/**
 * 根据文本量计算自适应最小频次阈值。
 */
function adaptiveMinCount(entryCount: number, totalChars: number): number {
  if (entryCount <= 5) return 1;
  if (entryCount <= 20) return 2;
  if (entryCount <= 50) return 3;
  return Math.max(3, Math.floor(entryCount * 0.05));
}

export function extractCandidateTerms(texts: string[], minCount = 0): CandidateTerm[] {
  const freq = new Map<string, number>();
  const canonical = new Map<string, string>();
  for (const t of texts) {
    const matches = t.match(/\b[A-Z][A-Za-z]*(?:\s+[A-Z][A-Za-z]*)*\b/g) ?? [];
    for (const raw of matches) {
      const m = raw.trim().replace(/\s+/g, ' ');
      if (m.length < 2) continue;
      const words = m.split(/\s+/).filter(Boolean);
      // 丢弃重复 token 序列（同一词重复 >=3）
      if (words.length >= 3 && new Set(words.map(w => w.toLowerCase())).size === 1) continue;
      // 丢弃重复短语（如 A A A）
      if (/^(.+?)(?:\s+\1){2,}$/i.test(m)) continue;
      // 丢弃超长短语（>6 词）
      if (words.length > 6) continue;
      const key = m.toLowerCase().replace(/\s+/g, ' ');
      if (STOP.has(key)) continue;
      if (words.every(w => STOP.has(w.toLowerCase()))) continue;
      if (!canonical.has(key)) canonical.set(key, m);
      freq.set(key, (freq.get(key) ?? 0) + 1);
    }
  }
  // 计算自适应基础阈值
  const baseMin = minCount > 0 ? minCount : adaptiveMinCount(texts.length, texts.reduce((s, t) => s + (t?.length ?? 0), 0));

  return [...freq.entries()]
    .filter(([key, c]) => {
      const term = canonical.get(key)!;
      const wordCount = term.split(/\s+/).filter(Boolean).length;
      const words = term.split(/\s+/).filter(Boolean);
      const hasStop = words.some(w => STOP.has(w.toLowerCase()));
      // 长度加权：多词术语阈值降低 1，单词术语阈值提高 1；含停用词短语提高阈值
      const adjustedMin = (wordCount >= 2 ? Math.max(1, baseMin - 1) : baseMin + 1) + (hasStop ? 2 : 0);
      return c >= adjustedMin;
    })
    .map(([key, count]) => ({ term: canonical.get(key)!, count, kind: classifyKind(canonical.get(key)!) }))
    .sort((a, b) => b.count - a.count);
}
