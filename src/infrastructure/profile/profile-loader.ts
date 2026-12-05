import { readFileSync } from 'node:fs';

export interface Profile {
  name: string;
  sourceLang?: string;
  targetLang: string;
  localEnabled: boolean;
  paidEnabled: boolean;
  batchEnabled: boolean;
  switches?: Record<string, boolean>;
}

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
