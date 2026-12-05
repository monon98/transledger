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

/**
 * 术语门禁：校验翻译保留 keep 术语与 fixed 译文。
 * @param source 源文本。
 * @param target 目标文本。
 * @param terms 术语列表。
 * @returns 校验结果与违规列表。
 */
export function checkTermGate(source: string, target: string, terms: TermEntry[]): { ok: boolean; violations: string[] } {
  const violations: string[] = [];
  for (const t of terms.filter(x => x.kind === 'keep')) {
    if (source.includes(t.term) && !target.includes(t.term)) {
      violations.push(`keep term missing: ${t.term}`);
    }
  }
  for (const t of terms.filter(x => x.kind === 'fixed')) {
    if (source.includes(t.term) && !target.includes(t.translation)) {
      violations.push(`fixed rendering missing: ${t.term} -> ${t.translation}`);
    }
  }
  return { ok: violations.length === 0, violations };
}
