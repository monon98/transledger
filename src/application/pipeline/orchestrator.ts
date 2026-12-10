/**
 * 应用层：流水线编排器，按阶段执行翻译流程。
 */

/** 阶段执行结果。 */
export interface StageResult { stage: string; ok: boolean; data?: unknown; }

/**
 * 流水线编排器。
 */
export class Orchestrator {
  /**
   * 运行完整流水线：准备 -> 翻译 -> 收尾。
   * @param input 包含条目列表与翻译函数。
   * @returns 各阶段结果列表。
   */
  async run<T, R>(input: { entries: T[]; translate: (e: T) => Promise<R> }): Promise<StageResult[]> {
    const results: StageResult[] = [];
    // 准备阶段
    results.push({ stage: 'prepare', ok: true, data: { count: input.entries.length } });

    // 翻译阶段
    const translated = [];
    for (const e of input.entries) {
      translated.push(await input.translate(e));
    }
    results.push({ stage: 'translate', ok: true, data: { count: translated.length } });

    // 收尾阶段
    results.push({ stage: 'finalize', ok: true, data: { count: translated.length } });

    return results;
  }
}
