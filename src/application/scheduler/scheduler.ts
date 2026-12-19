/**
 * 应用层：调度器，节点选择、批量组装、失败冷却与重试。
 */

import type { SchedulableNode, ScheduleItem, SchedulerConfig } from './types.js';
import { NodeLoadTracker } from './load-tracker.js';

const MIN_WEIGHT = 0.05;
const LATENCY_MIN_SAMPLES = 5;
const LATENCY_FACTOR_FLOOR = 0.35;

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** 节点运行结果。 */

/**
 * 调度器：管理待处理条目、节点冷却与故障计数。
 */
export class Scheduler {
  private nodes: SchedulableNode[] = [];
  private pending: ScheduleItem[] = [];
  private cooldowns = new Map<string, number>(); // nodeId -> until timestamp
  private pairCooldowns = new Map<string, number>(); // proxyKey::nodeId -> until timestamp（组合限流冷却）
  private failureCounts = new Map<string, number>();
  private inFlightCounts = new Map<string, number>(); // nodeId -> 在飞批次数（认领登记、结算后释放）
  private weightStates = new Map<string, number>(); // weighted round-robin 累计权重（平滑轮询）

  constructor(private config: SchedulerConfig, private loadTracker: NodeLoadTracker = new NodeLoadTracker()) {}

  /** 将条目加入待处理队列。 */
  enqueue(item: ScheduleItem) { this.pending.push(item); }

  /** 判断节点是否处于冷却期。 */
  private isCoolingDown(nodeId: string): boolean {
    const until = this.cooldowns.get(nodeId);
    return until !== undefined && Date.now() < until;
  }

  /** proxy+node 组合键（无代理直连为空串键）。 */
  private pairKey(proxyKey: string | null | undefined, nodeId: string): string {
    return `${proxyKey ?? ''}::${nodeId}`;
  }

  /** 判断该 proxy+node 组合是否处于限流冷却期。 */
  isPairCoolingDown(proxyKey: string | null | undefined, nodeId: string): boolean {
    const until = this.pairCooldowns.get(this.pairKey(proxyKey, nodeId));
    return until !== undefined && Date.now() < until;
  }

  /** 节点在飞批次数（认领时登记、结算后释放）。 */
  nodeInFlight(nodeId: string): number { return this.inFlightCounts.get(nodeId) ?? 0; }

  /** 记录一次适配器调用观测（由运行路径在每次调用后上报）。 */
  recordCall(nodeId: string, latencyMs: number, ok: boolean): void {
    this.loadTracker.recordCall(nodeId, latencyMs, ok);
  }

  /** 记录一次占位符校验观测。 */
  recordPlaceholderValidation(nodeId: string, ok: boolean): void {
    this.loadTracker.recordPlaceholder(nodeId, ok);
  }

  /** 记录成功非空批量回包的分隔符匹配观测。 */
  recordBatchOutcome(nodeId: string, matched: boolean): void {
    this.loadTracker.recordBatchOutcome(nodeId, matched);
  }

  /** 节点并发上限：maxConcurrent>0 时生效，未配置/0 表示不限。 */
  nodeLimit(nodeId: string): number {
    const n = this.nodes.find((x) => x.id === nodeId);
    const lim = n?.maxConcurrent ?? 0;
    return lim > 0 ? lim : Number.POSITIVE_INFINITY;
  }

  /** 节点在飞数是否已达其 max_concurrent 上限。 */
  isNodeAtCap(nodeId: string): boolean { return this.nodeInFlight(nodeId) >= this.nodeLimit(nodeId); }

  /** 认领批次时登记在飞。 */
  acquireNode(nodeId: string): void { if (nodeId) this.inFlightCounts.set(nodeId, this.nodeInFlight(nodeId) + 1); }

  /** 批次结束后释放（计数不为负）。 */
  releaseNode(nodeId: string): void {
    if (!nodeId) return;
    const c = this.nodeInFlight(nodeId) - 1;
    if (c <= 0) this.inFlightCounts.delete(nodeId); else this.inFlightCounts.set(nodeId, c);
  }

  /** 节点排序：批处理优先、大 maxChars 优先、低失败率优先。 */
  private sortNodes(nodes: SchedulableNode[]): SchedulableNode[] {
    return [...nodes].sort((a, b) => {
      const pa = a.priority ?? 0;
      const pb = b.priority ?? 0;
      if (pa !== pb) return pb - pa; // 优先级高的优先
      if (a.batch !== b.batch) return a.batch ? -1 : 1;
      if (a.maxChars !== b.maxChars) return b.maxChars - a.maxChars;
      return a.failureRate - b.failureRate;
    });
  }

  /** 筛选符合条目条件的可用节点（启用、未失败、未冷却）。 */
  private eligibleNodes(item: ScheduleItem, failedSources: Set<string>, avoidNodeId?: string, proxyKey?: string | null): SchedulableNode[] {
    let elig = this.nodes.filter((n: SchedulableNode) => {
      if (!n.enabled) return false;
      if (failedSources.has(n.id)) return false;
      if (this.isCoolingDown(n.id)) return false;
      if (proxyKey !== undefined && this.isPairCoolingDown(proxyKey, n.id)) return false; // 组合冷却只挡该代理下的该节点
      return true;
    });
    // 并发上限软门控：达 max_concurrent 的节点先退出候选；全部达上限时保留全集防饿死
    const underCap = elig.filter((n) => !this.isNodeAtCap(n.id));
    if (underCap.length > 0) elig = underCap;
    if (avoidNodeId) {
      const without = elig.filter(n => n.id !== avoidNodeId);
      if (without.length > 0) elig = without;
    }
    // 内容路由（EntryKind 瞬时标签）：code 类优先本地节点，无本地节点时回退全池防饿死
    let routed = elig;
    if (item.kind === 'code') {
      const local = routed.filter((n) => n.type === 'local');
      if (local.length > 0) routed = local;
    }
    if (item.adult) {
      const adultCapable = routed.filter((n) => n.adult);
      if (adultCapable.length > 0) routed = adultCapable;
    }
    return routed;
  }

  /** 设置可用节点列表。 */
  setNodes(nodes: SchedulableNode[]) { this.nodes = nodes; }

  /** 当前候选中最快成功调用的延迟（用于相对延迟归一化）；样本不足返回 null。 */
  private latencyReference(nodes: SchedulableNode[]): number | null {
    let fastest: number | null = null;
    for (const node of nodes) {
      const snapshot = this.loadTracker.snapshot(node.id);
      if (!snapshot || snapshot.latencySamples < LATENCY_MIN_SAMPLES || snapshot.latencyMs <= 0) continue;
      fastest = fastest === null ? snapshot.latencyMs : Math.min(fastest, snapshot.latencyMs);
    }
    return fastest;
  }

  /**
   * 节点动态权重：观测健康度 + 相对延迟 + 在飞负载。
   * 无观测样本的节点保持权重 1；所有惩罚项都有下限，坏节点仍保留探索机会，不会饿死。
   */
  private effectiveWeight(node: SchedulableNode, latencyReference: number | null): number {
    let weight = 1;
    const snapshot = this.loadTracker.snapshot(node.id);
    if (snapshot) {
      if (snapshot.calls > 0) weight *= 0.25 + 0.75 * clamp01(snapshot.okRate);
      if (snapshot.placeholderSamples > 0) weight *= 0.5 + 0.5 * clamp01(snapshot.placeholderRate);
      if (snapshot.batchSamples > 0) weight *= 0.5 + 0.5 * clamp01(snapshot.batchMatchRate);
      if (latencyReference !== null && snapshot.latencySamples >= LATENCY_MIN_SAMPLES && snapshot.latencyMs > 0) {
        weight *= Math.max(LATENCY_FACTOR_FLOOR, Math.min(1, latencyReference / snapshot.latencyMs));
      }
    }
    const inFlight = this.nodeInFlight(node.id);
    if (inFlight > 0) weight /= 1 + inFlight;
    return Math.max(MIN_WEIGHT, weight);
  }

  /**
   * 为条目选择一个节点；无可用节点返回 null。
   * @param item 待调度条目。
   * @param failedSources 已失败的节点 id 集合。
   * @returns 选中的节点或 null。
   */
  pickNode(item: ScheduleItem, failedSources: Set<string> = new Set(), avoidNodeId?: string, proxyKey?: string | null): SchedulableNode | null {
    const elig = this.eligibleNodes(item, failedSources, avoidNodeId, proxyKey);
    if (elig.length === 0) return null;
    const sorted = this.sortNodes(elig);
    // 平滑加权轮询（smooth weighted round-robin）：无观测/权重相等时退化为顺序轮询，
    // 观测到失败、高延迟、占位符或分隔符问题、在飞负载后按权重分摊。
    const eligibleIds = new Set(sorted.map((n) => n.id));
    for (const id of this.weightStates.keys()) {
      if (!eligibleIds.has(id)) this.weightStates.delete(id);
    }
    const latencyRef = this.latencyReference(sorted);
    let totalWeight = 0;
    const scored = sorted.map((node) => {
      const weight = this.effectiveWeight(node, latencyRef);
      const current = (this.weightStates.get(node.id) ?? 0) + weight;
      this.weightStates.set(node.id, current);
      totalWeight += weight;
      return { node, current };
    });
    let picked = scored[0]!;
    for (const candidate of scored) {
      if (candidate.current > picked.current) picked = candidate;
    }
    this.weightStates.set(picked.node.id, picked.current - totalWeight);
    return picked.node;
  }

  /**
   * 组装批处理：累积条目直到达到 maxChars 的 80%。
   * @param node 目标节点。
   * @param items 待组装条目。
   * @returns 组装后的条目列表。
   */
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

  /** 记录节点失败并进入冷却期。 */
  recordFailure(nodeId: string, reason: string, cooldownMs?: number) {
    const failures = (this.failureCounts.get(nodeId) ?? 0) + 1;
    this.failureCounts.set(nodeId, failures);
    // 熔断汇总（原 node-service CircuitState 语义并入此处一份实现）：连续失败达 3 次进长冷却（OPEN），
    // 冷却到期后自然放行一轮试探（HALF_OPEN），成功即清零回 CLOSED；显式 cooldownMs（如配额耗尽 12h）优先。
    const escalated = failures >= 3 ? Math.max(this.config.cooldownMs, 5 * 60 * 1000) : this.config.cooldownMs;
    this.cooldowns.set(nodeId, Date.now() + (cooldownMs ?? escalated));
  }

  /** 熔断状态只读视图（派生自失败计数与冷却时间戳）：CLOSED 正常 / OPEN 长冷却中 / HALF_OPEN 冷却已过可试探。 */
  circuitState(nodeId: string): 'CLOSED' | 'OPEN' | 'HALF_OPEN' {
    const failures = this.failureCounts.get(nodeId) ?? 0;
    if (failures >= 3 && this.isCoolingDown(nodeId)) return 'OPEN';
    if (failures >= 3) return 'HALF_OPEN';
    if (this.isCoolingDown(nodeId)) return 'HALF_OPEN';
    return 'CLOSED';
  }

  /** 当前连续失败计数（观测用）。 */
  failureCount(nodeId: string): number { return this.failureCounts.get(nodeId) ?? 0; }

  /** 记录节点成功，清除失败计数。 */
  recordSuccess(nodeId: string) {
    this.failureCounts.delete(nodeId);
    this.cooldowns.delete(nodeId);
  }

  /**
   * 记录 proxy+node 组合限流失败：仅冷却该组合（默认 60s），不冷却节点本身，
   * 同一节点经其他代理仍可选用。无代理时以直连键计（等价于该节点直连冷却）。
   */
  recordPairFailure(proxyKey: string | null | undefined, nodeId: string, reason: string, cooldownMs?: number) {
    void reason;
    this.pairCooldowns.set(this.pairKey(proxyKey, nodeId), Date.now() + (cooldownMs ?? this.config.pairCooldownMs ?? 60000));
  }

  /** 记录组合成功，清除该组合冷却。 */
  recordPairSuccess(proxyKey: string | null | undefined, nodeId: string) {
    this.pairCooldowns.delete(this.pairKey(proxyKey, nodeId));
  }

  /** 获取待处理条目副本。 */
  getPending(): ScheduleItem[] { return [...this.pending]; }

  /** 按 idx 移除并返回条目。 */
  dequeue(idx: number): ScheduleItem | undefined {
    const i = this.pending.findIndex(p => p.idx === idx);
    if (i < 0) return undefined;
    return this.pending.splice(i, 1)[0];
  }

  /** 将失败条目重新入队尾部。 */
  requeue(item: ScheduleItem) { this.pending.push(item); }
}
