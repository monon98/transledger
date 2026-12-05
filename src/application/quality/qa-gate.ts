export interface QACheck { name: string; passed: boolean; detail?: string; }

export function structureChecks(source: string, target: string): QACheck[] {
  const checks: QACheck[] = [];
  checks.push({ name: 'non-empty-target', passed: target.trim().length > 0 });
  // placeholder preservation: count {n} tokens
  const srcPlaceholders = (source.match(/\{[^}]*\}/g) ?? []).length;
  const tgtPlaceholders = (target.match(/\{[^}]*\}/g) ?? []).length;
  checks.push({ name: 'placeholder-count', passed: srcPlaceholders === tgtPlaceholders, detail: `${srcPlaceholders} vs ${tgtPlaceholders}` });
  // length ratio sanity
  const ratio = target.length / Math.max(1, source.length);
  checks.push({ name: 'length-ratio', passed: ratio > 0.2 && ratio < 5 });
  return checks;
}

export function semanticChecks(source: string, target: string, untranslatedMarkers: string[] = []): QACheck[] {
  const checks: QACheck[] = [];
  // untranslated detection: if target equals source (no translation)
  checks.push({ name: 'translated', passed: target !== source });
  for (const m of untranslatedMarkers) {
    checks.push({ name: `no-untranslated-${m}`, passed: !target.includes(m) });
  }
  return checks;
}
