import { createHash } from 'node:crypto';

export interface IncrementalEntry { idx: number; source: string; sourceHash: string; target?: string; }

export interface IncrementalResult {
  toTranslate: IncrementalEntry[];
  reused: IncrementalEntry[];
  changed: IncrementalEntry[];
  removed: IncrementalEntry[];
}

export function hashSource(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function matchIncremental(oldEntries: IncrementalEntry[], newEntries: IncrementalEntry[]): IncrementalResult {
  const oldMap = new Map(oldEntries.map(e => [e.sourceHash, e]));
  const toTranslate: IncrementalEntry[] = [];
  const reused: IncrementalEntry[] = [];
  const changed: IncrementalEntry[] = [];
  const removed: IncrementalEntry[] = [];

  const newHashes = new Set(newEntries.map(e => e.sourceHash));
  for (const o of oldEntries) {
    if (!newHashes.has(o.sourceHash)) removed.push(o);
  }
  for (const n of newEntries) {
    const o = oldMap.get(n.sourceHash);
    if (!o) { toTranslate.push(n); }
    else if (o.target) { reused.push({ ...n, target: o.target }); }
    else { changed.push(n); toTranslate.push(n); }
  }
  return { toTranslate, reused, changed, removed };
}
