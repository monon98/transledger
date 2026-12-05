export interface ImportedPair { idx: number; source: string; target: string; markRetranslate?: boolean; }

export function parseImportedTranslated(text: string): ImportedPair[] {
  const lines = text.split(/\r?\n/);
  const pairs: ImportedPair[] = [];
  let idx = 0;
  for (const line of lines) {
    const m = line.match(/^([^=]+?)\s*=>\s*(.+)$/);
    if (m && m[1] && m[2]) {
      pairs.push({ idx: idx++, source: m[1].trim(), target: m[2].trim() });
    }
  }
  return pairs;
}

export function markRetranslate(pairs: ImportedPair[], indices: number[]): ImportedPair[] {
  const set = new Set(indices);
  return pairs.map((p, i) => (set.has(i) || set.has(p.idx)) ? { ...p, markRetranslate: true } : p);
}
