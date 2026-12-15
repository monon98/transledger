/**
 * 应用层：调度器相关类型定义。
 */

/** 节点能力。 */
export type NodeCapability = { batch: boolean; maxChars: number; adult: boolean; enabled: boolean; failureRate: number; priority?: number; maxConcurrent?: number; };

/** 可调度节点。 */
export interface SchedulableNode extends NodeCapability { id: string; type?: string; }

/** 条目类型（调度维度）。 */
export type EntryKind = 'plain' | 'code' | 'keep';

/** 调度条目。 */
export interface ScheduleItem { idx: number; kind: EntryKind; text: string; adult?: boolean; }

/** 调度器配置。 */
export interface SchedulerConfig {
  cooldownMs: number;          // 30000（节点级冷却）
  pairCooldownMs: number;      // 60000（proxy+node 组合限流冷却）
  maxCharsTargetRatio: number; // 0.8
  qbs: number;                 // 1
}

/** 默认调度器配置。 */
export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  cooldownMs: 30000,
  pairCooldownMs: 60000,
  maxCharsTargetRatio: 0.8,
  qbs: 1,
};
