/**
 * 基础设施层：配置档案加载。
 */

import { readFileSync } from 'node:fs';

/** 任务/节点配置档案。 */
export interface Profile {
  name: string;
  sourceLang?: string;
  targetLang: string;
  localEnabled: boolean;
  paidEnabled: boolean;
  batchEnabled: boolean;
  switches?: Record<string, boolean>;
}

/**
 * 从 JSON 文件加载配置档案，填充默认值。
 * @param path 配置文件路径。
 * @returns 配置档案。
 */
export function loadProfile(path: string): Profile {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return {
    name: raw.name ?? 'default',
    sourceLang: raw.sourceLang,
    targetLang: raw.targetLang ?? 'zh-CN',
    localEnabled: raw.localEnabled ?? false,
    paidEnabled: raw.paidEnabled ?? false,
    batchEnabled: raw.batchEnabled ?? true,
  };
}
