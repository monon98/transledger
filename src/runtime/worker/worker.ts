/**
 * 运行时：Worker，封装流水线执行。
 */

import { Orchestrator } from '../../application/pipeline/orchestrator.js';

/** Worker 依赖。 */
export interface WorkerDeps { translate: (e: any) => Promise<any>; debugEnabled?: boolean; }

/**
 * 运行 Worker：构建编排器并执行流水线。
 * @param entries 待处理条目。
 * @param deps Worker 依赖。
 * @returns 流水线阶段结果。
 */
export async function runWorker(entries: any[], deps: WorkerDeps) {
  const orch = new Orchestrator(deps.debugEnabled ?? (process.env.DEBUG_MODE === 'true'));
  return orch.run({ entries, translate: deps.translate });
}
