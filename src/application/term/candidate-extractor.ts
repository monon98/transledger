export interface CandidateTerm { term: string; count: number; }

export function extractCandidateTerms(texts: string[], minCount = 2): CandidateTerm[] {
  const freq = new Map<string, number>();
  for (const t of texts) {
    // capitalized words / proper nouns
    const matches = t.match(/\b[A-Z][a-zA-Z]{2,}\b/g) ?? [];
    for (const m of matches) freq.set(m, (freq.get(m) ?? 0) + 1);
    // repeated 2-4 char CJK-ish or word sequences (simple: split by spaces)
    const words = t.split(/\s+/).filter(w => w.length >= 3);
    for (const w of words) freq.set(w, (freq.get(w) ?? 0) + 1);
  }
  return [...freq.entries()]
    .filter(([, c]) => c >= minCount)
    .map(([term, count]) => ({ term, count }))
    .sort((a, b) => b.count - a.count);
}
