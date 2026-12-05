import type { SchedulableNode, ScheduleItem, SchedulerConfig } from './types.js';

export interface NodeRunResult { ok: boolean; nodeId: string; error?: string; }

export class Scheduler {
  private nodes: SchedulableNode[] = [];
  private pending: ScheduleItem[] = [];
  private cooldowns = new Map<string, number>(); // nodeId -> until timestamp
  private failureCounts = new Map<string, number>();

  constructor(private config: SchedulerConfig) {}

  enqueue(item: ScheduleItem) { this.pending.push(item); }

  private isCoolingDown(nodeId: string): boolean {
    const until = this.cooldowns.get(nodeId);
    return until !== undefined && Date.now() < until;
  }

  private sortNodes(nodes: SchedulableNode[]): SchedulableNode[] {
    return [...nodes].sort((a, b) => {
      if (a.batch !== b.batch) return a.batch ? -1 : 1;
      if (a.maxChars !== b.maxChars) return b.maxChars - a.maxChars;
      return a.failureRate - b.failureRate;
    });
  }

  private eligibleNodes(item: ScheduleItem, failedSources: Set<string>): SchedulableNode[] {
    return this.nodes.filter((n: SchedulableNode) => {
      if (!n.enabled) return false;
      if (item.kind === 'adult' && !n.adult) return false;
      if (failedSources.has(n.id)) return false;
      if (this.isCoolingDown(n.id)) return false;
      return true;
    });
  }

  setNodes(nodes: SchedulableNode[]) { this.nodes = nodes; }

  // Pick node for an item; returns null if none eligible
  pickNode(item: ScheduleItem, failedSources: Set<string> = new Set()): SchedulableNode | null {
    const elig = this.eligibleNodes(item, failedSources);
    if (elig.length === 0) return null;
    return this.sortNodes(elig)[0] ?? null;
  }

  // Batch assembly: given a node, accumulate items until ~80% maxChars
  assembleBatch(node: SchedulableNode, items: ScheduleItem[]): ScheduleItem[] {
    const target = Math.floor(node.maxChars * this.config.maxCharsTargetRatio);
    const batch: ScheduleItem[] = [];
    let chars = 0;
    for (const it of items) {
      if (chars + it.text.length > target && batch.length > 0) break;
      batch.push(it);
      chars += it.text.length;
      if (chars >= target) break;
    }
    return batch.length > 0 ? batch : items.slice(0, 1);
  }

  recordFailure(nodeId: string, reason: string) {
    this.failureCounts.set(nodeId, (this.failureCounts.get(nodeId) ?? 0) + 1);
    this.cooldowns.set(nodeId, Date.now() + this.config.cooldownMs);
  }

  recordSuccess(nodeId: string) {
    this.failureCounts.delete(nodeId);
  }

  getPending(): ScheduleItem[] { return [...this.pending]; }

  dequeue(idx: number): ScheduleItem | undefined {
    const i = this.pending.findIndex(p => p.idx === idx);
    if (i < 0) return undefined;
    return this.pending.splice(i, 1)[0];
  }

  // Re-queue failed item to tail with failed source marker handled by caller
  requeue(item: ScheduleItem) { this.pending.push(item); }
}
