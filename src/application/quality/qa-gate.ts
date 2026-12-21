/**
 * 应用层：质量门禁（QA gate），结构与语义检查。
 */
import { containsTerm, replaceTermMatches } from '../../domain/term/term-matcher.js';

/** 质量检查项。 */
export interface QACheck { name: string; passed: boolean; detail?: string; }

/** 计算 CJK 归一化长度：CJK 字符按字计，拉丁部分按单词计。 */
function normalizedLength(text: string): number {
  const cjkMatches = text.match(/[一-鿿぀-ヿ가-힯]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjk = text.replace(/[一-鿿぀-ヿ가-힯]/g, ' ');
  const latinWords = nonCjk.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, cjkCount + latinWords);
}

/**
 * 编程特殊字符集合：< > = ! | & [ ] { } ( )
 */
const SPECIAL_CHARS = '<>=!|&[]{}()';

/**
 * 全角等价符号 -> 半角归一映射（仅 SPECIAL_CHARS 对应字符）：
 * 译文标点本地化（ ( -> （ 、 { -> ｛ 等）不应判为 run 不一致；归一后按半角原文比对。
 */
const WIDTH_EQUIVALENTS: Record<string, string> = {
  '（': '(', '）': ')', '｛': '{', '｝': '}', '［': '[', '］': ']',
  '＜': '<', '＞': '>', '＝': '=', '！': '!', '｜': '|', '＆': '&',
};

/**
 * 检查字符串中是否为特殊字符的连续运行。
 * 将最大的连续特殊字符运行计数为单个 token。
 * @param text 要检查的文本。
 * @returns 每个运行字符串的 multiset（排序后的运行字符串数组）。
 */
function getSpecialCharRuns(text: string): string[] {
  const runs: string[] = [];
  let currentRun = '';
  for (const ch of text) {
    const normalizedCh = WIDTH_EQUIVALENTS[ch] ?? ch;
    if (SPECIAL_CHARS.includes(normalizedCh)) {
      currentRun += normalizedCh;
    } else {
      if (currentRun.length > 0) {
        runs.push(currentRun);
        currentRun = '';
      }
    }
  }
  if (currentRun.length > 0) {
    runs.push(currentRun);
  }
  return runs;
}

/**
 * 提取标签序列：HTML 开/闭标签（名小写化）与 Twine 宏（<<name，以 << 前缀标记宏），按出现顺序。
 * @param text 要检查的文本。
 * @returns 标签序列 token 列表。
 */
function getTagSequence(text: string): string[] {
  const seq: string[] = [];
  for (const m of text.matchAll(/<<([a-zA-Z][a-zA-Z0-9-]*)>|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/g)) {
    if (m[1] !== undefined) seq.push('<<' + m[1].toLowerCase());
    else seq.push((m[2] ? '/' : '') + (m[3] ?? '').toLowerCase());
  }
  return seq;
}

/**
 * 结构检查：非空目标、占位符数量一致、长度比例合理（考虑 CJK）、
 * 特殊字符运行计数以及 &/_ 开头单词计数。
 * 编程特殊字符的最大连续运行计数为单个 token；运行字符串 multiset 必须精确匹配
 * 源 vs 目标（[[ != [[[）。
 * 单词首部的 & 或 _ 计数相等。
 * @param source 源文本。
 * @param target 目标文本。
 * @returns 检查项列表。
 */
export function structureChecks(source: string, target: string): QACheck[] {
  const checks: QACheck[] = [];
  // 非空目标检查
  checks.push({ name: 'non-empty-target', passed: target.trim().length > 0 });
  // 占位符保留：统计 {n} 形式 token 数量
  const srcPlaceholders = (source.match(/{[^}]*}/g) ?? []).length;
  const tgtPlaceholders = (target.match(/{[^}]*}/g) ?? []).length;
  checks.push({ name: 'placeholder-count', passed: srcPlaceholders === tgtPlaceholders, detail: `${srcPlaceholders} vs ${tgtPlaceholders}` });
  // 长度比例合理性（CJK 归一化）
  const ratio = normalizedLength(target) / normalizedLength(source);
  checks.push({ name: 'length-ratio', passed: ratio > 0.15 && ratio < 8, detail: `${ratio.toFixed(2)}` });
  // 特殊字符运行检查：最大连续运行计数为单个 token，运行字符串 multiset 严格相等
  const srcRuns = getSpecialCharRuns(source).sort();
  const tgtRuns = getSpecialCharRuns(target).sort();
  checks.push({
    name: 'special-char-runs',
    passed: srcRuns.length === tgtRuns.length && srcRuns.every((s, i) => s === tgtRuns[i]),
    detail: `${JSON.stringify(srcRuns)} vs ${JSON.stringify(tgtRuns)}`
  });
  // 标签序列检查：HTML/Twine 标签名顺序与数量必须与原文一致（防标签名被译/被吞）
  const srcTags = getTagSequence(source);
  const tgtTags = getTagSequence(target);
  checks.push({
    name: 'tag-sequence',
    passed: srcTags.length === tgtTags.length && srcTags.every((v, i) => v === tgtTags[i]),
    detail: `${JSON.stringify(srcTags)} vs ${JSON.stringify(tgtTags)}`
  });
  // & 或 _ 开头单词计数相等
  const srcAmpUnderscoreWords = source.match(/[&_][a-zA-Z0-9_]/g) ?? [];
  const tgtAmpUnderscoreWords = target.match(/[&_][a-zA-Z0-9_]/g) ?? [];
  checks.push({
    name: '&/underscore-words',
    passed: srcAmpUnderscoreWords.length === tgtAmpUnderscoreWords.length,
    detail: `${JSON.stringify(srcAmpUnderscoreWords)} vs ${JSON.stringify(tgtAmpUnderscoreWords)}`
  });
  return checks;
}

/**
 * 语义检查：是否已翻译、未翻译标记检测、固定翻译术语验证。
 * 标记语义 INVERTED：固定翻译检测要求目标 CONTAINS 固定翻译文本
 * 对于源中击中的固定术语（重命名为 contains-fixed-<term>）。
 * 缺失标记行为已移除。
 * 
 * translated 检查：目标必须非空（空目标永远失败）AND target!==source，
 * 除非源被 entirely 覆盖时 by keep/fixed 术语（fixed-term no-translation 案例）
 * 其中 target===source 通过。
 * 
 * @param source 源文本。
 * @param target 目标文本。
 * @param untranslatedMarkers 未翻译标记列表。
 * @param index 可选预计算索引（buildSemanticCheckIndex(opts)）。传入时术语相关判据
 *   （fixedTerms/coverageTerms/allowedResidueWords）以索引为准，opts 中对应字段被忽略。
 * @returns 检查项列表。
 */
/**
 * 语义门禁选项（真实 glossary 来源，由 run-translation 喂入；勿在此硬编码术语）。
 * rules 注册表管导入分流（skip/tag），qa-gate 管译后门禁，两层分工不重复判定。
 */
export interface SemanticCheckOptions {
  /** fixed 术语 -> 译文中必须包含的子串列表（contains-fixed 检查依据）。 */
  fixedTerms?: Record<string, string[]>;
  /** keep+fixed 术语原文（全部覆盖判定依据，见 isSourceEntirelyFixedTerms）。 */
  coverageTerms?: string[];
  /** 英文残留检查的允许词（候补/保留/固定术语的原文与译文词元，小写）；未喂入时仅专名保护生效。 */
  allowedResidueWords?: Iterable<string>;
}

/**
 * 语义门禁预计算索引（与语义检查选项绑定，术语变化后重建；同术语快照下每条译文复用）：
 * - fixedTerms/fixedTermNames：原样保存的 fixed 术语表及其键顺序；
 * - fixedContainers：同表内「更长且字面量包含本术语」的术语名（长术语命中源文时跳过子术语的依据）；
 * - coverageSorted：coverage 术语按长度降序预排序（同长度保持原顺序，sort 稳定），供全部覆盖判定逐术语删除；
 * - allowedBase：术语允许词的小写集合（专名保护每次检查另算）。
 */
export interface SemanticCheckIndex {
  readonly fixedTerms: Record<string, string[]>;
  readonly fixedTermNames: readonly string[];
  readonly fixedContainers: ReadonlyMap<string, readonly string[]>;
  readonly coverageSorted: readonly string[];
  readonly allowedBase: ReadonlySet<string>;
}

/** 由语义检查选项构建索引：判据口径与 semanticChecks 旧路径一致，仅把与译文无关的结构提前计算一次。 */
export function buildSemanticCheckIndex(opts: SemanticCheckOptions = {}): SemanticCheckIndex {
  const fixedTerms = opts.fixedTerms ?? {};
  const fixedTermNames = Object.keys(fixedTerms);
  const fixedContainers = new Map<string, string[]>();
  for (const term of fixedTermNames) {
    fixedContainers.set(term, fixedTermNames.filter(other => other !== term && other.length > term.length && other.includes(term)));
  }
  // 与旧路径相同：未传 coverageTerms 时回落到 fixedTerms 的键
  const coverageTerms = opts.coverageTerms ?? Object.keys(opts.fixedTerms ?? {});
  const coverageSorted = [...coverageTerms].filter(Boolean).sort((a, b) => b.length - a.length);
  const allowedBase = new Set<string>();
  for (const w of opts.allowedResidueWords ?? []) {
    const l = String(w).toLowerCase();
    if (l) allowedBase.add(l);
  }
  return { fixedTerms, fixedTermNames, fixedContainers, coverageSorted, allowedBase };
}

/** 从术语表构建英文残留允许集：术语原文与译文的全部字母词元（小写）。 */
export function allowedResidueWordsFromTerms(terms: ReadonlyArray<{ term: string; translation?: string }>): string[] {
  const out = new Set<string>();
  for (const t of terms) {
    for (const piece of [t.term, t.translation ?? '']) {
      for (const w of String(piece).match(/[A-Za-z]{2,}/g) ?? []) out.add(w.toLowerCase());
    }
  }
  return [...out];
}

/** 专名保护：源文中非句首的大写开头词元、以及全大写缩略词（如 HP/MP）视为专名/缩略，允许保留（小写词元）。 */
function properNounResidueWords(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/[A-Za-z]{2,}/g)) {
    const tok = m[0];
    if (/^[A-Z]{2,}$/.test(tok)) { out.push(tok.toLowerCase()); continue; }
    if (!/^[A-Z][a-z]/.test(tok)) continue;
    const idx = m.index ?? 0;
    const prev = source.slice(0, idx).trimEnd();
    const sentenceInitial = prev === '' || /[.!?。！？]$/.test(prev);
    if (!sentenceInitial) out.push(tok.toLowerCase());
  }
  return out;
}

/** 译文英文残留词（去标签后，不在允许集内的小写词元去重列表）。 */
function residueWordsOfTarget(target: string, isAllowed: (word: string) => boolean): string[] {
  const noTags = target.replace(/<<[^>]*>>|<[^>]*>/g, ' ');
  const residue = new Set<string>();
  for (const tok of noTags.match(/[A-Za-z]{2,}/g) ?? []) {
    const l = tok.toLowerCase();
    if (!isAllowed(l)) residue.add(l);
  }
  return [...residue];
}

function collectAllowedResidueWords(source: string, opts: SemanticCheckOptions): Set<string> {
  const allowed = new Set<string>();
  for (const w of opts.allowedResidueWords ?? []) {
    const l = String(w).toLowerCase();
    if (l) allowed.add(l);
  }
  for (const w of properNounResidueWords(source)) allowed.add(w);
  return allowed;
}

function englishResidueWords(source: string, target: string, opts: SemanticCheckOptions): string[] {
  const allowed = collectAllowedResidueWords(source, opts);
  return residueWordsOfTarget(target, (word) => allowed.has(word));
}

/** 索引版英文残留：复用预计算的术语允许集，每次检查只补源文专名保护。 */
function englishResidueWordsIndexed(source: string, target: string, allowedBase: ReadonlySet<string>): string[] {
  const properNouns = new Set(properNounResidueWords(source));
  return residueWordsOfTarget(target, (word) => allowedBase.has(word) || properNouns.has(word));
}

export function semanticChecks(source: string, target: string, untranslatedMarkers: string[] = [], opts: SemanticCheckOptions = {}, index?: SemanticCheckIndex): QACheck[] {
  const checks: QACheck[] = [];

  // translated 检查：目标必须非空（空目标永远失败）AND target!==source，
  // EXCEPT when source is entirely covered by real keep/fixed terms
  // (fixed-term no-translation case) where target===source passes.
  const coverageTerms = opts.coverageTerms ?? Object.keys(opts.fixedTerms ?? {});
  // 传入索引时术语判据以索引为准（索引与 opts 同源构建）；未传保持旧路径逐次计算
  const sourceIsEntirelyFixed = index
    ? isSourceEntirelyFixedTermsIndexed(source, index.coverageSorted)
    : isSourceEntirelyFixedTerms(source, coverageTerms);
  
  // 空目标永远失败
  const nonEmptyTarget = target.trim().length > 0;
  checks.push({
    name: 'translated',
    passed: nonEmptyTarget && (target !== source || sourceIsEntirelyFixed),
    detail: sourceIsEntirelyFixed ? 'source entirely fixed terms, target===source passes' : `${nonEmptyTarget ? 'non-empty' : 'empty target'} target===source? ${target === source}`
  });
  
  // 英文残留检查：译文中两个以上不在标签/专名/术语保护内的英文单词 -> 未过（需重译）
  const residue = index
    ? englishResidueWordsIndexed(source, target, index.allowedBase)
    : englishResidueWords(source, target, opts);
  checks.push({
    name: 'english-residue',
    passed: residue.length < 2,
    detail: residue.join(',')
  });

  // 未翻译标记检测
  for (const m of untranslatedMarkers) {
    checks.push({ name: `no-untranslated-${m}`, passed: !target.includes(m) });
  }
  
  // 固定翻译术语含有检查：目标必须 CONTAINS 固定翻译文本
  // 仅对调用方喂入的真实 fixed 术语生成检查（在源中命中才查）
  // 与术语门禁同口径：统一大小写敏感/词边界匹配器；更长术语命中源文本时跳过其子术语
  if (index) {
    // 索引版：源文命中集只算一次，更长术语容器关系取自预计算 Map（仅「更长且字面量包含本术语」的同表术语）
    const hitFixed = new Set<string>();
    for (const term of index.fixedTermNames) if (containsTerm(source, term)) hitFixed.add(term);
    for (const term of index.fixedTermNames) {
      if (!hitFixed.has(term)) continue;
      if (index.fixedContainers.get(term)?.some(other => hitFixed.has(other))) continue;
      const substrings = index.fixedTerms[term] ?? [];
      const containsAll = substrings.every(sub => containsTerm(target, sub));
      checks.push({
        name: `contains-fixed-${term}`,
        passed: containsAll,
        detail: `${substrings.join(', ')} all present in target? ${containsAll}`
      });
    }
  } else {
    const fixedTerms = opts.fixedTerms ?? {};
    const fixedTermNames = Object.keys(fixedTerms);
    const fixedTermsInSource = fixedTermNames.filter(term =>
      containsTerm(source, term) &&
      !fixedTermNames.some(other =>
        other !== term && other.length > term.length && other.includes(term) && containsTerm(source, other)));
    for (const term of fixedTermsInSource) {
      const substrings = fixedTerms[term] ?? [];
      const containsAll = substrings.every(sub => containsTerm(target, sub));
      checks.push({
        name: `contains-fixed-${term}`,
        passed: containsAll,
        detail: `${substrings.join(', ')} all present in target? ${containsAll}`
      });
    }
  }
  
  return checks;
}

/**
 * 判断源文本是否由真实 keep/fixed 术语全部覆盖（t8e）：剔除全部术语命中后
 * 仅剩空白才算 entirely fixed。&/_ 前缀只是单词保留检查的对象（structureChecks
 * 的 &/underscore-words），不得冒充固定术语覆盖——`&name _var` 原样回填在无
 * 真实术语喂入时必须判 translated 失败。
 * @param source 源文本。
 * @param coverageTerms 调用方喂入的 keep+fixed 术语原文（可空）。
 * @returns 如果源由 entirely 真实固定/keep 术语覆盖，则返回 true。
 */
function isSourceEntirelyFixedTerms(source: string, coverageTerms: string[] = []): boolean {
  if (!source.trim() || !coverageTerms || coverageTerms.length === 0) return false;
  let rest = source;
  for (const term of coverageTerms.filter(Boolean).sort((a, b) => b.length - a.length)) {
    rest = replaceTermMatches(rest, term, () => '').text;
  }
  return rest.trim().length === 0;
}

/**
 * 索引版全部覆盖判定：coverageSorted 已按长度降序预排序（见 buildSemanticCheckIndex），
 * 逐术语顺序删除，语义与 isSourceEntirelyFixedTerms 完全一致（顺序删除不可合并为一次正则替换）。
 * 术语未以字面量出现在剩余文本时统一匹配器必然不命中，跳过 replaceTermMatches 以免构造正则。
 */
function isSourceEntirelyFixedTermsIndexed(source: string, coverageSorted: readonly string[]): boolean {
  if (!source.trim() || coverageSorted.length === 0) return false;
  let rest = source;
  for (const term of coverageSorted) {
    if (!rest.includes(term)) continue;
    rest = replaceTermMatches(rest, term, () => '').text;
  }
  return rest.trim().length === 0;
}
