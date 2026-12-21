/**
 * 应用层：术语服务，管理 keep（保留原文）/fixed（固定译文）两态术语与门禁检查。
 */

import { containsTerm as containsTermExact } from '../../domain/term/term-matcher.js';

/** 术语条目。 */
export interface TermEntry { term: string; translation: string; kind: 'keep' | 'fixed'; }

/**
 * 术语包含判定（统一匹配器）：大小写敏感、字面量精确匹配；ASCII 词字符首尾加词边界，
 * 防短词子串误命中（`Add` 不命中 `Address`，`Robert` 不命中 `Roberts` 但命中 `Robert's`）。
 */
export function containsKeepTerm(text: string, term: string): boolean {
  return containsTermExact(text, term);
}

/**
 * 术语门禁：校验翻译保留 keep 术语与 fixed 译文。
 * - 仅 fixed/keep 两态参与（candidate 已收敛：存量行按 keep 处理，见各调用方映射）。
 * - 统一匹配器：大小写敏感、字面量精确、ASCII 词边界；长术语优先于其子术语。
 * - 同名精确 term 去重，保留调用方顺序中的首条（运行快照按任务级优先排序，任务级覆盖全局）。
 * - fixed 仅在 translation != term 且未被 keep 覆盖时生效。
 * - 热路径（每条译文都跑门禁）请改用 buildTermGateIndex + checkTermGateWithIndex：
 *   去重/排序/「更长术语包含」容器关系按术语快照预计算一次，每条译文只做命中判定；判据与本函数完全一致。
 * @param source 源文本。
 * @param target 目标文本。
 * @param terms 术语列表。
 * @returns 校验结果与违规列表。
 */
export function checkTermGate(source: string, target: string, terms: TermEntry[]): { ok: boolean; violations: string[] } {
  const violations: string[] = [];
  const effective: TermEntry[] = [];
  const seen = new Set<string>();
  for (const t of terms) {
    if (!t.term || seen.has(t.term)) continue;
    seen.add(t.term);
    effective.push(t);
  }
  const keepTerms = effective.filter(x => x.kind === 'keep');
  const fixedTerms = effective.filter(x => x.kind === 'fixed');

  // 长术语优先：若某术语是更长术语的子串且该长术语命中源文本，则跳过该子术语
  const activeKeep = [...keepTerms]
    .sort((a, b) => b.term.length - a.term.length)
    .filter(t => ![...keepTerms].some(o => o !== t && o.term.length > t.term.length && o.term.includes(t.term) && containsTermExact(source, o.term)));
  for (const t of activeKeep) {
    if (containsTermExact(source, t.term) && !containsTermExact(target, t.term)) {
      violations.push(`keep term missing: ${t.term}`);
    }
  }

  const keepSet = new Set(keepTerms.map(t => t.term));
  const activeFixed = [...fixedTerms]
    .sort((a, b) => b.term.length - a.term.length)
    .filter(t => {
      if (keepSet.has(t.term)) return false;
      // t13 F3：translation===term 的 fixed 与 keep 同义，放行参与门禁（substring 即 term 本身），与 qa-gate contains-fixed 对齐
      if (!t.translation) return false;
      return ![...fixedTerms].some(o => o !== t && o.term.length > t.term.length && o.term.includes(t.term) && containsTermExact(source, o.term));
    });
  for (const t of activeFixed) {
    if (containsTermExact(source, t.term) && !containsTermExact(target, t.translation)) {
      violations.push(`fixed rendering missing: ${t.term} -> ${t.translation}`);
    }
  }
  return { ok: violations.length === 0, violations };
}

/**
 * 术语门禁预计算索引（与术语列表内容及顺序绑定，术语变化后重建）：
 * - keepNames/fixedNames：精确同名去重（首条生效）后的术语名；
 * - keepSorted/fixedSorted：分别按长度降序排列的检查顺序（同长度保持原顺序，sort 稳定）；
 * - keepContainers/fixedContainers：同 kind 内「更长且字面量包含本术语」的术语名（长术语优先判定的依据）；
 * - keepSet：被 keep 覆盖的同名 fixed 不再参与 fixed 判定。
 */
export interface TermGateIndex {
  readonly keepNames: readonly string[];
  readonly keepSorted: readonly string[];
  readonly keepSet: ReadonlySet<string>;
  readonly keepContainers: ReadonlyMap<string, readonly string[]>;
  readonly fixedNames: readonly string[];
  readonly fixedSorted: readonly { readonly term: string; readonly translation: string }[];
  readonly fixedContainers: ReadonlyMap<string, readonly string[]>;
}

/** 构建术语门禁索引：去重、按 kind 分组与容器关系只在术语快照变化时计算一次。 */
export function buildTermGateIndex(terms: TermEntry[]): TermGateIndex {
  const effective: TermEntry[] = [];
  const seen = new Set<string>();
  for (const t of terms) {
    if (!t.term || seen.has(t.term)) continue;
    seen.add(t.term);
    effective.push(t);
  }
  const keepTerms = effective.filter(x => x.kind === 'keep');
  const fixedTerms = effective.filter(x => x.kind === 'fixed');
  const byLengthDesc = (a: TermEntry, b: TermEntry): number => b.term.length - a.term.length;
  const containersOf = (arr: TermEntry[]): Map<string, string[]> => {
    const map = new Map<string, string[]>();
    for (const t of arr) {
      map.set(t.term, arr.filter(o => o.term.length > t.term.length && o.term.includes(t.term)).map(o => o.term));
    }
    return map;
  };
  return {
    keepNames: keepTerms.map(t => t.term),
    keepSorted: [...keepTerms].sort(byLengthDesc).map(t => t.term),
    keepSet: new Set(keepTerms.map(t => t.term)),
    keepContainers: containersOf(keepTerms),
    fixedNames: fixedTerms.map(t => t.term),
    fixedSorted: [...fixedTerms].sort(byLengthDesc).map(t => ({ term: t.term, translation: t.translation })),
    fixedContainers: containersOf(fixedTerms),
  };
}

/**
 * 带索引的术语门禁：判据与违规顺序与 checkTermGate 完全一致，只是容器关系与排序来自预计算索引。
 * 源文命中判定走统一匹配器（containsTermExact，先字面量 includes 预筛）；每个术语对源文最多判一次，
 * 仅对源文命中的术语再判译文。索引须由与术语快照相同的列表构建。
 */
export function checkTermGateWithIndex(index: TermGateIndex, source: string, target: string): { ok: boolean; violations: string[] } {
  const violations: string[] = [];
  const hitKeep = new Set<string>();
  for (const term of index.keepNames) if (containsTermExact(source, term)) hitKeep.add(term);
  for (const term of index.keepSorted) {
    if (!hitKeep.has(term)) continue;
    // 长术语优先：更长 keep 术语也命中源文时跳过本子术语
    if (index.keepContainers.get(term)?.some(o => hitKeep.has(o))) continue;
    if (!containsTermExact(target, term)) violations.push(`keep term missing: ${term}`);
  }
  const hitFixed = new Set<string>();
  for (const term of index.fixedNames) if (containsTermExact(source, term)) hitFixed.add(term);
  for (const t of index.fixedSorted) {
    if (index.keepSet.has(t.term)) continue;
    // t13 F3：translation===term 的 fixed 与 keep 同义，照常参与门禁；仅排除空译文
    if (!t.translation) continue;
    if (!hitFixed.has(t.term)) continue;
    if (index.fixedContainers.get(t.term)?.some(o => hitFixed.has(o))) continue;
    if (!containsTermExact(target, t.translation)) violations.push(`fixed rendering missing: ${t.term} -> ${t.translation}`);
  }
  return { ok: violations.length === 0, violations };
}
