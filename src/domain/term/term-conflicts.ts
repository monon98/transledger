/**
 * 术语冲突检测（只读分析）：同一术语跨作用域出现不同 kind 或不同 fixed 译文，
 * 以及仅大小写不同的术语拼写（严格匹配下是不同术语，但通常是误录/重复录入）。
 */

export interface GlossaryConflictRow {
  term: string;
  kind?: unknown;
  target?: unknown;
  task_id?: unknown;
  source?: unknown;
  count?: unknown;
}

export interface GlossaryConflict {
  type: 'kind' | 'target' | 'case';
  terms: string[];
  message: string;
  rows: GlossaryConflictRow[];
}

function normKind(v: unknown): 'keep' | 'fixed' {
  return v === 'fixed' ? 'fixed' : 'keep';
}

function rowScope(r: GlossaryConflictRow): string {
  return String(r.task_id ?? '') || '全局';
}

function sortRows(rows: GlossaryConflictRow[]): GlossaryConflictRow[] {
  return rows.slice().sort((a, b) => {
    const ag = a.task_id ? 1 : 0;
    const bg = b.task_id ? 1 : 0;
    if (ag !== bg) return ag - bg;
    return String(a.task_id ?? '').localeCompare(String(b.task_id ?? '')) || normKind(a.kind).localeCompare(normKind(b.kind)) || String(a.target ?? '').localeCompare(String(b.target ?? ''));
  });
}

export function detectGlossaryConflicts(input: GlossaryConflictRow[]): GlossaryConflict[] {
  const conflicts: GlossaryConflict[] = [];
  const byTerm = new Map<string, GlossaryConflictRow[]>();
  for (const r of input) {
    const term = String(r.term ?? '');
    if (!term) continue;
    const arr = byTerm.get(term);
    if (arr) arr.push(r); else byTerm.set(term, [r]);
  }
  const terms = [...byTerm.keys()].sort((a, b) => a.localeCompare(b));

  for (const term of terms) {
    const rows = sortRows(byTerm.get(term)!);
    const kinds = new Set(rows.map((r) => normKind(r.kind)));
    if (kinds.size > 1) {
      conflicts.push({
        type: 'kind',
        terms: [term],
        message: `术语「${term}」在多个作用域类型不一致：${rows.map((r) => `${rowScope(r)}=${normKind(r.kind)}`).join('，')}`,
        rows,
      });
    }
    const fixedTargets = new Set<string>();
    for (const r of rows) {
      if (normKind(r.kind) !== 'fixed') continue;
      const target = String(r.target ?? '').trim();
      if (target) fixedTargets.add(target);
    }
    if (fixedTargets.size > 1) {
      conflicts.push({
        type: 'target',
        terms: [term],
        message: `术语「${term}」存在多个不同固定译文：${[...fixedTargets].map((t) => `「${t}」`).join('、')}`,
        rows,
      });
    }
  }

  const byLower = new Map<string, string[]>();
  for (const term of terms) {
    const key = term.toLowerCase();
    const arr = byLower.get(key);
    if (arr) arr.push(term); else byLower.set(key, [term]);
  }
  for (const [key, same] of [...byLower.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (same.length < 2) continue;
    const variantSet = new Set(same);
    const rows = sortRows(input.filter((r) => variantSet.has(String(r.term ?? ''))));
    conflicts.push({
      type: 'case',
      terms: same.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      message: `存在仅大小写不同的术语拼写：${same.map((t) => `「${t}」`).join('、')}（严格匹配下视为不同术语）`,
      rows,
    });
  }
  const order: Record<GlossaryConflict['type'], number> = { kind: 0, target: 1, case: 2 };
  return conflicts.sort((a, b) => (order[a.type] - order[b.type]) || a.terms[0]!.localeCompare(b.terms[0]!));
}
