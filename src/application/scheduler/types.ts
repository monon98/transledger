export type NodeCapability = { batch: boolean; maxChars: number; adult: boolean; enabled: boolean; failureRate: number; };

export interface SchedulableNode extends NodeCapability { id: string; }

export type EntryKind = 'plain' | 'adult' | 'code' | 'keep';

export interface ScheduleItem { idx: number; kind: EntryKind; text: string; }

export interface SchedulerConfig {
  cooldownMs: number;          // 30000
  maxCharsTargetRatio: number; // 0.8
  qbs: number;                 // 1
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  cooldownMs: 30000,
  maxCharsTargetRatio: 0.8,
  qbs: 1,
};
