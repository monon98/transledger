export interface TermEntry { term: string; translation: string; kind: 'keep' | 'fixed' | 'candidate'; }

export interface TermService {
  keepTerms: TermEntry[];
  fixedTerms: TermEntry[];
  candidates: TermEntry[];
  applyToText(text: string): string;
  isTerm(text: string): boolean;
}

export function createTermService(terms: TermEntry[]): TermService {
  const keep = terms.filter(t => t.kind === 'keep');
  const fixed = terms.filter(t => t.kind === 'fixed');
  return {
    keepTerms: keep,
    fixedTerms: fixed,
    candidates: terms.filter(t => t.kind === 'candidate'),
    applyToText(text) {
      let out = text;
      for (const t of fixed) {
        out = out.split(t.term).join(t.translation);
      }
      return out;
    },
    isTerm(text) { return terms.some(t => t.term === text); },
  };
}

// term gate: validate translation preserves keep_english and fixed renderings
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
