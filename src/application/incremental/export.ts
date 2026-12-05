export interface ExportedTranslation { idx: number; source: string; target: string; sourceHash: string; }

export function exportTranslated(entries: { idx: number; source: string; target?: string; sourceHash: string }[]): ExportedTranslation[] {
  return entries.filter(e => !!e.target).map(e => ({ idx: e.idx, source: e.source, target: e.target!, sourceHash: e.sourceHash }));
}
