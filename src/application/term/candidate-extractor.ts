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
 *    · >50 条目：minCount = min(8, 3 + floor(log10(N / 50)))（对数增长，封顶 8；
 *      旧 5% 线性相对阈值在大文件下会把门槛推到数百次，导致 glossary 几乎必然为空）
 *  - 长度加权：多词术语（≥2 词）阈值降低 1（更具体，噪声更低）
 *  - 单词术语（1 词）阈值提高 1（更通用，噪声更高）
 *
 * @param texts 文本列表。
 * @param minCount 最小出现次数。若为 0 或未传入，使用自适应策略。
 * @returns 候选术语列表。
 */
const STOP = new Set(['the','and','for','are','but','not','you','all','can','her','was','one','our','out','this','that','with','have','from','they','will','your','said','each','which','their','time','about','would','there','could','other','into','more','some','than','then','when','what','where','who','how','why','also','just','only','even','back','after','before','between','through','during','without','under','over','again','further','once','here','there','any','both','few','most','such','nor','too','very','should','now','he','she','we','so','it','him','his','himself','herself','its','itself','us','me','my','mine','myself','them','theirs','themselves','an','at','by','in','of','on','to','up','upon','via','per','as','off','against','along','among','around','behind','below','beneath','beside','beyond','down','inside','like','near','outside','past','since','until','within','across','or','if','else','while','although','though','because','is','were','been','being','am','do','does','did','has','had','having','shall','may','might','must','ought','no','yes','oh','i','a','ah','eh','um','uh','wow','hey','yeah','yep','nope','okay','ok','please','thanks','thank','sorry','hello','hi','hmm','ooh','well','always','neither','never','ever','often','usually','sometimes','already','still','yet','either','none','nothing','something','anything','everything','everyone','somebody','anybody','nobody','everybody','anyway','anyhow','besides','however','therefore','thus','hence','moreover','furthermore','nevertheless','nonetheless','instead','otherwise','meanwhile','actually','basically','really','quite','rather','pretty','simply','mainly','mostly','hardly','barely','suddenly','finally','recently','currently','previously','originally','generally','particularly','especially','exactly','probably','possibly','certainly','definitely','hopefully']);

/**
 * 核心功能词（代词/介词/连词/冠词/助动词/指示词）：多词短语中任意位置出现这类词，
 * 即句子碎片而非术语（XXX I、Something You Said、Zephyr I Run 等），整短语丢弃。
 * 与 STOP 的分工：STOP 管单词与首词，FUNCTION_WORDS 管短语任意位置。
 */
const FUNCTION_WORDS = new Set([
  'i','me','my','mine','myself','you','your','yours','yourself','he','him','his','himself','she','her','hers','herself','it','its','itself','we','us','our','ours','ourselves','they','them','their','theirs','themselves',
  'who','whom','what','which','that','this','these','those','either','neither','both','none',
  'am','is','are','was','were','be','been','being','do','does','did','have','has','had','having','shall','will','would','can','could','may','might','must','should',
  'a','an','the','and','or','but','so','if','then','else','when','while','although','though','because','as','than','until','till',
  'at','by','for','from','in','into','of','on','off','over','under','to','up','upon','with','without','about','above','after','before','behind','below','beneath','beside','between','beyond','during','except','inside','like','near','outside','past','per','since','through','within','across','against','along','among','around','down','via',
]);

/**
 * 根据文本量计算自适应最小频次阈值。
 */
function adaptiveMinCount(entryCount: number, totalChars: number): number {
  if (entryCount <= 5) return 1;
  if (entryCount <= 20) return 2;
  if (entryCount <= 50) return 3;
  // 对数增长并封顶：术语成立所需频次不应随语料规模线性增长。旧实现按 5% 线性放大
  //（8000 条 → 门槛 400 次），大文件导入后候选被过滤殆尽，表现为「术语未自动生成」。
  return Math.min(8, 3 + Math.floor(Math.log10(entryCount / 50)));
}

/** 判断匹配起始位置是否位于句首：文本开头、句末标点（. ! ? 等）之后或换行之后。 */
function isSentenceStartAt(text: string, idx: number): boolean {
  const before = text.slice(0, idx).replace(/[ \t"'“”‘’()\[\]{}]+$/u, '');
  if (before === '') return true;
  const last = before[before.length - 1];
  return last === '\n' || last === '\r' || (last !== undefined && '.!?。！？…'.includes(last));
}

export function extractCandidateTermFrequencies(texts: string[]): CandidateTerm[] {
  const freq = new Map<string, number>();
  const canonical = new Map<string, string>();
  for (const t of texts) {
    const matches = t.matchAll(/\b[A-Z][A-Za-z]*(?:\s+[A-Z][A-Za-z]*)*\b/g);
    for (const mm of matches) {
      const raw = mm[0] ?? '';
      const startIdx = mm.index ?? 0;
      const m = raw.trim().replace(/\s+/g, ' ');
      if (m.length < 2) continue;
      const words = m.split(/\s+/).filter(Boolean);
      // 句首单独出现的大写单词不统计（多为句首普通词被大写造成的假阳性，如 Rushing/Sitting）；
      // 同一词在句中非句首出现时仍会计数。多词短语在句首不受此规则影响。
      // I 组合规则（下方 FUNCTION_WORDS 任意位置）只作用于多词短语，单个词语除外（如 Li）。
      if (words.length === 1 && isSentenceStartAt(t, startIdx)) continue;
      // 丢弃重复 token 序列（同一词重复 >=3）
      if (words.length >= 3 && new Set(words.map(w => w.toLowerCase())).size === 1) continue;
      // 丢弃重复短语（如 A A A）
      if (/^(.+?)(?:\s+\1){2,}$/i.test(m)) continue;
      // 丢弃超长短语（>6 词）
      if (words.length > 6) continue;
      const key = m.toLowerCase().replace(/\s+/g, ' ');
      if (STOP.has(key)) continue;
      if (words.every(w => STOP.has(w.toLowerCase()))) continue;
      // 首词为功能词（代词/介词/连词/助动词/感叹词）的短语不是术语（Do I、Like I、She Said 等句首碎片）
      const firstWord = words[0]?.toLowerCase();
      if (firstWord && STOP.has(firstWord)) continue;
      // 短语任意位置含核心功能词 → 句子碎片非术语（XXX I、Something You Said 等）
      if (words.length > 1 && words.some((w) => FUNCTION_WORDS.has(w.toLowerCase()))) continue;
      if (!canonical.has(key)) canonical.set(key, m);
      freq.set(key, (freq.get(key) ?? 0) + 1);
    }
  }
  return [...freq.entries()]
    .map(([key, count]) => ({ term: canonical.get(key)!, count, kind: classifyKind(canonical.get(key)!) }))
    .sort((a, b) => b.count - a.count);
}

/**
 * 收集文本中以全小写形式出现过的单词集合（缓存）：同一词若既以首字母大写形式被
 * 提取为候选、又在文本中以全小写形式出现过（如句首大写的普通词 Sitting/sitting），
 * 说明它并非始终大写的专名/术语，应排除。分片场景由调用方逐片收集后并集传入过滤。
 */
export function collectLowercaseWordSet(texts: string[]): Set<string> {
  const set = new Set<string>();
  for (const t of texts) {
    const tokens = t.match(/[A-Za-z]+/g) ?? [];
    for (const tok of tokens) {
      if (tok.length >= 2 && tok === tok.toLowerCase()) set.add(tok);
    }
  }
  return set;
}

/**
 * 按频次阈值过滤候选（自适应阈值基于全量文本条目数）。
 * 长度加权：多词术语阈值降低 1，单词术语阈值提高 1；含停用词短语提高 2。
 * 传入 lowercaseWords（collectLowercaseWordSet 的并集缓存）时，任一组成词在文本中
 * 出现过全小写形式的候选一律排除——术语的组成单词必须全部始终以首字母大写出现。
 */
export function filterCandidateTermsByFrequency(freqs: CandidateTerm[], entryCount: number, minCount = 0, lowercaseWords?: ReadonlySet<string>): CandidateTerm[] {
  const baseMin = minCount > 0 ? minCount : adaptiveMinCount(entryCount, 0);
  return freqs.filter((c) => {
    const words = c.term.split(/\s+/).filter(Boolean);
    if (lowercaseWords && words.some((w) => lowercaseWords.has(w.toLowerCase()))) return false;
    const wordCount = words.length;
    const hasStop = words.some(w => STOP.has(w.toLowerCase()));
    const adjustedMin = (wordCount >= 2 ? Math.max(1, baseMin - 1) : baseMin + 1) + (hasStop ? 2 : 0);
    return c.count >= adjustedMin;
  });
}

/**
 * 从文本列表提取候选术语并按自适应频次阈值过滤（全量一次性调用的兼容入口）。
 * 大文件分片场景应改用 extractCandidateTermFrequencies 跨片聚合后再 filterCandidateTermsByFrequency，
 * 否则逐片过滤会丢掉跨片累计才达标的术语。
 */
export function extractCandidateTerms(texts: string[], minCount = 0): CandidateTerm[] {
  return filterCandidateTermsByFrequency(extractCandidateTermFrequencies(texts), texts.length, minCount, collectLowercaseWordSet(texts));
}
