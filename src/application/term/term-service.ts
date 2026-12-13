/**
 * 应用层：术语服务，管理 keep/fixed/candidate 术语与门禁检查。
 */

/** 术语条目。 */
export interface TermEntry { term: string; translation: string; kind: 'keep' | 'fixed' | 'candidate'; }

/** 术语服务。 */
export interface TermService {
  keepTerms: TermEntry[];
  fixedTerms: TermEntry[];
  candidates: TermEntry[];
  applyToText(text: string): string;
  isTerm(text: string): boolean;
}

/**
 * 创建术语服务。
 * @param terms 术语条目列表。
 * @returns 术语服务实例。
 */
export function createTermService(terms: TermEntry[]): TermService {
  const keep = terms.filter(t => t.kind === 'keep');
  const fixed = terms.filter(t => t.kind === 'fixed');
  return {
    keepTerms: keep,
    fixedTerms: fixed,
    candidates: terms.filter(t => t.kind === 'candidate'),
    applyToText(text) {
      let out = text;
      // 应用固定术语替换
      for (const t of fixed) {
        out = out.split(t.term).join(t.translation);
      }
      return out;
    },
    isTerm(text) { return terms.some(t => t.term === text); },
  };
}

/** 原文精确包含检查（词条不转义）。 */
function containsTerm(text: string, term: string): boolean {
  // 词条必须按原文精确匹配：不得转义、不得作为正则模式解释（特殊字符按字面量比对）
  if (!text || !term) return false;
  return text.includes(term);
}

/**
 * keep 术语包含判定：纯 ASCII 词条用词边界匹配（防短词子串误命中，如 keep 词 `Add` 命中 `Address`）；
 * 含空格/符号/CJK 的词条退回子串包含。
 */
export function containsKeepTerm(text: string, term: string): boolean {
  const t = String(term ?? '');
  if (!t) return false;
  if (/^[A-Za-z0-9_]+$/.test(t)) {
    const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`).test(text);
  }
  return String(text ?? '').includes(t);
}

/**
 * 术语门禁：校验翻译保留 keep 术语与 fixed 译文。
 * - 仅 fixed/keep 参与；candidate 不参与。
 * - 原文精确匹配（词条不转义）；长术语优先于其子术语。
 * - fixed 仅在 translation != term 且未被 keep 覆盖时生效。
 * @param source 源文本。
 * @param target 目标文本。
 * @param terms 术语列表。
 * @returns 校验结果与违规列表。
 */
export function checkTermGate(source: string, target: string, terms: TermEntry[]): { ok: boolean; violations: string[] } {
  const violations: string[] = [];
  const keepTerms = terms.filter(x => x.kind === 'keep');
  const fixedTerms = terms.filter(x => x.kind === 'fixed');

  // 长术语优先：若某术语是更长术语的子串且该长术语命中源文本，则跳过该子术语
  const activeKeep = [...keepTerms]
    .sort((a, b) => b.term.length - a.term.length)
    .filter(t => ![...keepTerms].some(o => o !== t && o.term.length > t.term.length && o.term.includes(t.term) && containsTerm(source, o.term)));
  for (const t of activeKeep) {
    if (containsTerm(source, t.term) && !containsTerm(target, t.term)) {
      violations.push(`keep term missing: ${t.term}`);
    }
  }

  const keepSet = new Set(keepTerms.map(t => t.term.toLowerCase()));
  const activeFixed = [...fixedTerms]
    .sort((a, b) => b.term.length - a.term.length)
    .filter(t => {
      if (keepSet.has(t.term.toLowerCase())) return false;
      // t13 F3：translation===term 的 fixed 与 keep 同义，放行参与门禁（substring 即 term 本身），与 qa-gate contains-fixed 对齐
      if (!t.translation) return false;
      return ![...fixedTerms].some(o => o !== t && o.term.length > t.term.length && o.term.includes(t.term) && containsTerm(source, o.term));
    });
  for (const t of activeFixed) {
    if (containsTerm(source, t.term) && !containsTerm(target, t.translation)) {
      violations.push(`fixed rendering missing: ${t.term} -> ${t.translation}`);
    }
  }
  return { ok: violations.length === 0, violations };
}
