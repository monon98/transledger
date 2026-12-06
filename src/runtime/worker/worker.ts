/**
 * 运行时：Worker，封装流水线执行。
 */

import { Orchestrator } from '../../application/pipeline/orchestrator.js';

/** Worker 依赖。 */
export interface WorkerDeps { translate: (e: any) => Promise<any>; }

/**
 * 运行 Worker：构建编排器并执行流水线。
 * @param entries 待处理条目。
 * @param deps Worker 依赖。
 * @returns 流水线阶段结果。
 */
export async function runWorker(entries: any[], deps: WorkerDeps) {
  const orch = new Orchestrator();
  return orch.run({ entries, translate: deps.translate });
}
