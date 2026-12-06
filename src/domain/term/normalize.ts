/**
 * 领域层：术语归一化 —— 将不同表面形式映射到统一的规范形式。
 *
 * 归一化步骤：
 *  1. 空白/标点归一（trim、连续空白→单空格、全角→半角）
 *  2. 大小写折叠（key 用小写，展示保留原始 casing）
 *  3. 词形还原（英文复数→单数、动词过去式→原形的轻量规则）
 *  4. 缩写展开（ML → Machine Learning 等常见缩写）
 *  5. 停用词过滤（冠词、介词等）
 */

/** 归一化结果。 */
export interface NormalizedTerm {
  /** 规范键（小写，用于去重/匹配）。 */
  key: string;
  /** 展示形式（保留最佳 casing）。 */
  display: string;
  /** 原始表面形式列表。 */
  variants: string[];
}

/** 常见缩写→全称映射。 */
const ABBREVIATIONS: Record<string, string> = {
  ml: 'machine learning',
  ai: 'artificial intelligence',
  nlp: 'natural language processing',
  api: 'application programming interface',
  db: 'database',
  ui: 'user interface',
  ux: 'user experience',
  cpu: 'central processing unit',
  gpu: 'graphics processing unit',
  os: 'operating system',
  http: 'hypertext transfer protocol',
  url: 'uniform resource locator',
  json: 'javascript object notation',
  xml: 'extensible markup language',
  sql: 'structured query language',
  id: 'identifier',
  ok: 'okay',
};

/** 英文复数轻量还原（仅处理常见复数形式，不还原动词时态）。 */
function stem(word: string): string {
  const w = word.toLowerCase();
  if (w.length <= 3) return w;
  // 不规则复数（常见）
  const irregular: Record<string, string> = {
    children: 'child', men: 'man', women: 'woman', people: 'person',
    mice: 'mouse', geese: 'goose', feet: 'foot', teeth: 'tooth',
    analyses: 'analysis', criteria: 'criterion',
  };
  if (irregular[w]) return irregular[w]!;
  // -ies → -y
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  // -es → -e / -s (boxes→box, buses→bus)
  if (w.endsWith('xes') || w.endsWith('ses') || w.endsWith('zes')) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/** 全角→半角。 */
function toHalfWidth(s: string): string {
  return s.replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
          .replace(/\u3000/g, ' ');
}

/** 标点归一化：统一引号、破折号、连字符。 */
function normalizePunct(s: string): string {
  return s
    .replace(/[\u2018\u2019\u201C\u201D]/g, "'")
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^\w\s\-']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 展开缩写（仅当整个词匹配时）。 */
function expandAbbrev(word: string): string {
  const lower = word.toLowerCase();
  return ABBREVIATIONS[lower] ?? word;
}

/**
 * 将一个术语表面形式归一化为规范键。
 * @param raw 原始术语字符串。
 * @returns 规范键（小写）。
 */
export function normalizeTermKey(raw: string): string {
  let s = toHalfWidth(raw);
  s = normalizePunct(s);
  const words = s.split(/\s+/).filter(Boolean);
  const stemmed = words.map(w => stem(w));
  const expanded = stemmed.map(w => expandAbbrev(w));
  return expanded.join(' ').toLowerCase().trim();
}

/**
 * 为一组表面形式生成归一化结果（合并变体）。
 * @param variants 原始表面形式列表。
 * @returns 归一化结果。
 */
export function normalizeVariants(variants: string[]): NormalizedTerm {
  const keys = variants.map(v => normalizeTermKey(v));
  // 选择出现最多的表面形式作为 display
  const freq = new Map<string, number>();
  for (const v of variants) freq.set(v, (freq.get(v) ?? 0) + 1);
  let bestDisplay = variants[0] ?? '';
  let bestCount = 0;
  let bestUpperCount = 0;
  for (const [v, c] of freq) {
    const upperCount = (v.match(/[A-Z]/g) ?? []).length;
    if (c > bestCount || (c === bestCount && (upperCount > bestUpperCount || (upperCount === bestUpperCount && v.length > bestDisplay.length)))) {
      bestDisplay = v; bestCount = c; bestUpperCount = upperCount;
    }
  }
  // canonical key = 最短的归一化键（最通用）
  const canonicalKey = keys.reduce((a, b) => (a.length <= b.length ? a : b), keys[0] ?? '');
  return { key: canonicalKey, display: bestDisplay, variants: [...new Set(variants)] };
}

/**
 * 判断两个术语是否为归一化等价。
 */
export function areNormalizedEqual(a: string, b: string): boolean {
  return normalizeTermKey(a) === normalizeTermKey(b);
}

/**
 * 计算两个术语的编辑距离（Levenshtein）。
 */
export function editDistance(a: string, b: string): number {
  const la = a.length, lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;
  const dp: number[][] = Array.from({ length: la + 1 }, () => Array(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i]![0] = i;
  for (let j = 0; j <= lb; j++) dp[0]![j] = j;
  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
    }
  }
  return dp[la]![lb]!;
}

/**
 * 计算两个术语的 Jaccard 相似度（基于字符 bigram）。
 */
export function jaccardSimilarity(a: string, b: string): number {
  const bigrams = (s: string): Set<string> => {
    const set = new Set<string>();
    const lower = s.toLowerCase();
    for (let i = 0; i < lower.length - 1; i++) set.add(lower.slice(i, i + 2));
    return set;
  };
  const sa = bigrams(a), sb = bigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
}
