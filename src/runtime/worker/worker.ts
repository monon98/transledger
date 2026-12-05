import { Orchestrator } from '../../application/pipeline/orchestrator.js';

export interface WorkerDeps { translate: (e: any) => Promise<any>; debugEnabled?: boolean; }

export async function runWorker(entries: any[], deps: WorkerDeps) {
  const orch = new Orchestrator(deps.debugEnabled ?? (process.env.DEBUG_MODE === 'true'));
  return orch.run({ entries, translate: deps.translate });
}
