/**
 * 应用层：质量门禁（QA gate），结构与语义检查。
 */

/** 质量检查项。 */
export interface QACheck { name: string; passed: boolean; detail?: string; }

/**
 * 结构检查：非空目标、占位符数量一致、长度比例合理。
 * @param source 源文本。
 * @param target 目标文本。
 * @returns 检查项列表。
 */
export function structureChecks(source: string, target: string): QACheck[] {
  const checks: QACheck[] = [];
  checks.push({ name: 'non-empty-target', passed: target.trim().length > 0 });
  // 占位符保留：统计 {n} 形式 token 数量
  const srcPlaceholders = (source.match(/\{[^}]*\}/g) ?? []).length;
  const tgtPlaceholders = (target.match(/\{[^}]*\}/g) ?? []).length;
  checks.push({ name: 'placeholder-count', passed: srcPlaceholders === tgtPlaceholders, detail: `${srcPlaceholders} vs ${tgtPlaceholders}` });
  // 长度比例合理性
  const ratio = target.length / Math.max(1, source.length);
  checks.push({ name: 'length-ratio', passed: ratio > 0.2 && ratio < 5 });
  return checks;
}

/**
 * 语义检查：是否已翻译、未翻译标记检测。
 * @param source 源文本。
 * @param target 目标文本。
 * @param untranslatedMarkers 未翻译标记列表。
 * @returns 检查项列表。
 */
export function semanticChecks(source: string, target: string, untranslatedMarkers: string[] = []): QACheck[] {
  const checks: QACheck[] = [];
  // 未翻译检测：目标与源相同视为未翻译
  checks.push({ name: 'translated', passed: target !== source });
  for (const m of untranslatedMarkers) {
    checks.push({ name: `no-untranslated-${m}`, passed: !target.includes(m) });
  }
  return checks;
}
