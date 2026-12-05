/**
 * 应用层：导入已翻译文本的解析与标记。
 */

/** 导入的翻译对。 */
export interface ImportedPair { idx: number; source: string; target: string; markRetranslate?: boolean; }

/**
 * 解析 "source => target" 格式的导入文本。
 * @param text 导入文本。
 * @returns 翻译对列表。
 */
export function parseImportedTranslated(text: string): ImportedPair[] {
  const lines = text.split(/\r?\n/);
  const pairs: ImportedPair[] = [];
  let idx = 0;
  for (const line of lines) {
    const m = line.match(/^([^=]+?)\s*=>\s*(.+)$/);
    if (m && m[1] && m[2]) {
      pairs.push({ idx: idx++, source: m[1].trim(), target: m[2].trim() });
    }
  }
  return pairs;
}

/**
 * 标记需要重译的条目。
 * @param pairs 翻译对列表。
 * @param indices 需要重译的索引集合。
 * @returns 标记后的列表。
 */
export function markRetranslate(pairs: ImportedPair[], indices: number[]): ImportedPair[] {
  const set = new Set(indices);
  return pairs.map((p, i) => (set.has(i) || set.has(p.idx)) ? { ...p, markRetranslate: true } : p);
}
