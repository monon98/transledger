import { createDebugController, type DebugController } from '../debug/debug-controller.js';

export interface StageResult { stage: string; ok: boolean; data?: any; }

export class Orchestrator {
  private debug: DebugController;
  constructor(debugEnabled = false) { this.debug = createDebugController(debugEnabled); }

  async run(input: { entries: any[]; translate: (e: any) => Promise<any> }): Promise<StageResult[]> {
    const results: StageResult[] = [];
    // Prepare
    let action = this.debug.onBreakpoint('prepare');
    if (action === 'abort') return results;
    results.push({ stage: 'prepare', ok: true, data: { count: input.entries.length } });

    // Translate
    action = this.debug.onBreakpoint('translate');
    if (action === 'abort') return results;
    const translated = [];
    for (const e of input.entries) {
      translated.push(await input.translate(e));
    }
    results.push({ stage: 'translate', ok: true, data: { count: translated.length } });

    // Finalize
    action = this.debug.onBreakpoint('finalize');
    if (action === 'abort') return results;
    results.push({ stage: 'finalize', ok: true, data: { count: translated.length } });

    return results;
  }
}
