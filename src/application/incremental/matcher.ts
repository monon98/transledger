/**
 * 应用层：增量匹配，对比新旧条目以复用/重译/移除。
 */

import { createHash } from 'node:crypto';

/** 增量条目。 */
export interface IncrementalEntry { idx: number; source: string; sourceHash: string; target?: string; state?: string | undefined; }

/** 增量匹配结果。 */
export interface IncrementalResult {
  toTranslate: IncrementalEntry[];
  reused: IncrementalEntry[];
  changed: IncrementalEntry[];
  removed: IncrementalEntry[];
}

/**
 * 计算源文本的 SHA-256 哈希。
 * @param text 源文本。
 * @returns 十六进制哈希字符串。
 */
export function hashSource(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * 对比新旧条目，分类为需翻译/复用/变更/移除。
 * @param oldEntries 旧条目列表。
 * @param newEntries 新条目列表。
 * @returns 分类结果。
 */
export function matchIncremental(oldEntries: IncrementalEntry[], newEntries: IncrementalEntry[]): IncrementalResult {
  const oldMap = new Map(oldEntries.map(e => [e.sourceHash, e]));
  const toTranslate: IncrementalEntry[] = [];
  const reused: IncrementalEntry[] = [];
  const changed: IncrementalEntry[] = [];
  const removed: IncrementalEntry[] = [];

  const newHashes = new Set(newEntries.map(e => e.sourceHash));
  // 旧条目中不在新集合中的视为移除
  for (const o of oldEntries) {
    if (!newHashes.has(o.sourceHash)) removed.push(o);
  }
  for (const n of newEntries) {
    const o = oldMap.get(n.sourceHash);
    if (!o) { toTranslate.push(n); }
    // 复用分流按旧行 state：failed/untranslated 不复用（回落未翻译）；retranslated 现为待选择（未采纳）同样不复用；其余有译文状态原样继承
    else if (o.target && o.state !== 'failed' && o.state !== 'untranslated' && o.state !== 'retranslated') { reused.push({ ...n, target: o.target, state: o.state }); }
    else { changed.push(n); toTranslate.push(n); }
  }
  return { toTranslate, reused, changed, removed };
}
