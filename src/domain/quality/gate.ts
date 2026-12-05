export interface QualityCheck { name: string; passed: boolean; detail?: string; }

export function runQualityGate(checks: QualityCheck[]): { passed: boolean; failed: string[] } {
  const failed = checks.filter(c => !c.passed).map(c => c.name);
  return { passed: failed.length === 0, failed };
}
