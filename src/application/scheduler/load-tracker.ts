/**
 * 应用层：节点运行时负载观测（进程内 EWMA，跨任务共享）。
 *
 * 这里只收集调度决策需要的轻量健康信号，不持久化：
 * - 调用结果（成功率、成功调用耗时）
 * - 占位符校验通过情况
 * - 批分隔符匹配情况
 *
 * EWMA 对近期样本更敏感，且样本累积越多越稳定；进程重启后清零，
 * 这样新的运行时故障会逐步影响权重，而不会永久打坏节点。
 */

const EWMA_ALPHA = 0.2;

export interface NodeLoadSnapshot {
  /** 已记录的适配器调用次数（含失败调用）。 */
  calls: number;
  /** 调用可用率 EWMA（初始 1，失败/空响应记 0）。 */
  okRate: number;
  /** 成功调用的平均耗时 EWMA（毫秒，初始 0）。 */
  latencyMs: number;
  /** 成功且带耗时的调用样本数。 */
  latencySamples: number;
  /** 占位符校验样本数。 */
  placeholderSamples: number;
  /** 占位符通过率 EWMA（初始 1）。 */
  placeholderRate: number;
  /** 批分隔符分隔检查样本数。 */
  batchSamples: number;
  /** 批分隔符匹配率 EWMA（初始 1）。 */
  batchMatchRate: number;
}

function nextEwma(previous: number, sample: number): number {
  return previous + EWMA_ALPHA * (sample - previous);
}

export class NodeLoadTracker {
  private readonly snapshots = new Map<string, NodeLoadSnapshot>();

  private getOrCreate(nodeId: string): NodeLoadSnapshot {
    let snapshot = this.snapshots.get(nodeId);
    if (!snapshot) {
      snapshot = {
        calls: 0,
        okRate: 1,
        latencyMs: 0,
        latencySamples: 0,
        placeholderSamples: 0,
        placeholderRate: 1,
        batchSamples: 0,
        batchMatchRate: 1,
      };
      this.snapshots.set(nodeId, snapshot);
    }
    return snapshot;
  }

  /** 记录一次适配器调用；延迟只统计可用回包，避免失败快返回伪装成低延迟。 */
  recordCall(nodeId: string, latencyMs: number, ok: boolean): void {
    if (!nodeId) return;
    const snapshot = this.getOrCreate(nodeId);
    snapshot.calls++;
    snapshot.okRate = nextEwma(snapshot.okRate, ok ? 1 : 0);
    if (ok && Number.isFinite(latencyMs) && latencyMs >= 0) {
      snapshot.latencyMs = snapshot.latencySamples === 0
        ? latencyMs
        : nextEwma(snapshot.latencyMs, latencyMs);
      snapshot.latencySamples++;
    }
  }

  /** 记录一次占位符校验结果。 */
  recordPlaceholder(nodeId: string, ok: boolean): void {
    if (!nodeId) return;
    const snapshot = this.getOrCreate(nodeId);
    snapshot.placeholderSamples++;
    snapshot.placeholderRate = nextEwma(snapshot.placeholderRate, ok ? 1 : 0);
  }

  /** 记录成功非空批量回包的分隔符匹配结果。 */
  recordBatchOutcome(nodeId: string, matched: boolean): void {
    if (!nodeId) return;
    const snapshot = this.getOrCreate(nodeId);
    snapshot.batchSamples++;
    snapshot.batchMatchRate = nextEwma(snapshot.batchMatchRate, matched ? 1 : 0);
  }

  /** 返回节点观测快照副本；未观测过的节点返回 undefined。 */
  snapshot(nodeId: string): NodeLoadSnapshot | undefined {
    const snapshot = this.snapshots.get(nodeId);
    return snapshot ? { ...snapshot } : undefined;
  }

  /** 清空全部观测（主要供测试或显式重置使用）。 */
  clear(): void {
    this.snapshots.clear();
  }
}
