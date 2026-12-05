/**
 * 质量门禁（quality gate）领域：聚合多项检查结果，判定是否通过。
 */

/** 单项质量检查。 */
export interface QualityCheck { name: string; passed: boolean; detail?: string; }

/**
 * 运行质量门禁，汇总所有检查项。
 * @param checks 质量检查项列表。
 * @returns 通过状态与失败项名称列表。
 */
export function runQualityGate(checks: QualityCheck[]): { passed: boolean; failed: string[] } {
  // 收集未通过的检查项名称
  const failed = checks.filter(c => !c.passed).map(c => c.name);
  return { passed: failed.length === 0, failed };
}
