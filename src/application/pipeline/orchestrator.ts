/**
 * 应用层：流水线编排器，按阶段执行翻译流程。
 */

import { createDebugController, type DebugController } from '../debug/debug-controller.js';

/** 阶段执行结果。 */
export interface StageResult { stage: string; ok: boolean; data?: any; }

/**
 * 流水线编排器，支持调试断点。
 */
export class Orchestrator {
  private debug: DebugController;
  constructor(debugEnabled = false) { this.debug = createDebugController(debugEnabled); }

  /**
   * 运行完整流水线：准备 -> 翻译 -> 收尾。
   * @param input 包含条目列表与翻译函数。
   * @returns 各阶段结果列表。
   */
  async run(input: { entries: any[]; translate: (e: any) => Promise<any> }): Promise<StageResult[]> {
    const results: StageResult[] = [];
    // 准备阶段
    let action = this.debug.onBreakpoint('prepare');
    if (action === 'abort') return results;
    results.push({ stage: 'prepare', ok: true, data: { count: input.entries.length } });

    // 翻译阶段
    action = this.debug.onBreakpoint('translate');
    if (action === 'abort') return results;
    const translated = [];
    for (const e of input.entries) {
      translated.push(await input.translate(e));
    }
    results.push({ stage: 'translate', ok: true, data: { count: translated.length } });

    // 收尾阶段
    action = this.debug.onBreakpoint('finalize');
    if (action === 'abort') return results;
    results.push({ stage: 'finalize', ok: true, data: { count: translated.length } });

    return results;
  }
}
