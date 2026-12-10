/**
 * 运行时：Worker，封装流水线执行。
 */

import { Orchestrator } from '../../application/pipeline/orchestrator.js';

/** Worker 依赖。 */
export interface WorkerDeps<T = unknown, R = unknown> { translate: (e: T) => Promise<R>; }

/**
 * 运行 Worker：构建编排器并执行流水线。
 * @param entries 待处理条目。
 * @param deps Worker 依赖。
 * @returns 流水线阶段结果。
 */
export async function runWorker<T, R>(entries: T[], deps: WorkerDeps<T, R>) {
  const orch = new Orchestrator();
  return orch.run({ entries, translate: deps.translate });
}
