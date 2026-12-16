/**
 * 发送形态适配（docs/design/27 §4）：条目原文与发往翻译节点的文本分离。
 *
 * - 字面 `\#` 直传节点会被吞（gtx 英文残裸 `#` 污染、Bing 全丢），故发送前
 *   把 `\#` 转真实换行；收方仅对原含 `\#` 的条目把真实换行转回 `\#`，
 *   再过 QA / 术语门禁，使门禁看到存储形态文本。原文（sourceText）由调用方
 *   另行保存用于 ledger source 与门禁，不得用发送后文本冒充原文。
 * - 批合并用独占一行 `####` 连接（`\n####\n`），按该行切分；含字面 `####`
 *   的条目禁止进批（整批改逐条），由调用方预检。
 */

/** 批合并分隔符：独占一行的 `####`（两侧换行）。 */
export const BATCH_SEPARATOR = '\n####\n';

/** 条目是否含字面 `\#`（决定收方是否需要还原换行）。 */
export const hasHashEscape = (text: string): boolean => /\\#/.test(text);

/** 发送预处理：字面 `\#` → 真实换行（批发与逐条共用一处）。 */
export const toSendText = (text: string): string => text.replace(/\\#/g, '\n');

/** 收方还原：段内真实换行 → 字面 `\#`（仅对原含 `\#` 的条目调用）。 */
export const restoreHashEscape = (text: string): string => text.replace(/\r\n|\n|\r/g, '\\#');

/** 按发送后文本拼批（字符预算应含每界 BATCH_SEPARATOR 的长度）。 */
export const joinBatch = (sendTexts: readonly string[]): string => sendTexts.join(BATCH_SEPARATOR);

/** 按独占行 `####` 切分回包，段不做 trim（保持现行行为）。 */
export const splitBatchResult = (result: string): string[] => result.split(/\r?\n####\r?\n/);

/** HTML 标签与 Twine 宏：发送前占位保护（实测 ⟦n⟧ 三节点全存活，见 docs/design/27）。 */
const TAG_PATTERN = /<<[^>]*>>|<[^>]*>/g;

/** 条目是否含 HTML 标签或 Twine 宏（决定收方是否需要还原标签）。 */
export const hasTags = (text: string): boolean => text.match(TAG_PATTERN) !== null;

/** 发送保护：标签逐个替换为 ⟦i⟧ 占位符，返回保护后文本与标签原文列表。 */
export function protectTags(text: string): { text: string; tags: string[] } {
  const tags: string[] = [];
  const protectedText = text.replace(TAG_PATTERN, (m) => {
    const ph = `\u27E6${tags.length}\u27E7`;
    tags.push(m);
    return ph;
  });
  return { text: protectedText, tags };
}

/** 收方还原：⟦i⟧ -> 第 i 个标签原文（占位符缺失/越界时原样保留，交 QA tag-sequence 检出）。 */
export function restoreTags(text: string, tags: readonly string[]): string {
  return text.replace(/\u27E6(\d+)\u27E7/g, (m, n) => tags[Number(n)] ?? m);
}

/**
 * 术语占位符（docs/design/28 两轮探针结论：⟦T{n}⟧ 三家存活 92/96，失败集中单节点长复杂文本，
 * 严格计数失败后换节点重试）：发送前把命中术语替换为独立编号的 ⟦T{n}⟧，收方还原为
 * keep 术语原文 / fixed 固定译文。与 protectTags 的 ⟦n⟧ 命名空间隔离（T 前缀）。
 */
export interface TermPlaceholder { token: string; restore: string; kind?: 'keep' | 'fixed'; }

/** 占位符 token 形态（不带 g：供单次 test 用；计数一律走 matchAll 克隆）。 */
const TERM_TOKEN_RE = /\u27E6T\d+\u27E7/;
const TERM_TOKEN_SPLIT_RE = /(\u27E6T\d+\u27E7)/;

export function termPlaceholderToken(n: number): string { return `\u27E6T${n}\u27E7`; }

/** 是否已含 ⟦T{n}⟧ 形态（原文碰撞 → 整条跳过占位替换，走门禁兜底）。 */
export function hasTermPlaceholders(text: string): boolean { return TERM_TOKEN_RE.test(text); }

function escapeRegExp(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/**
 * 发送前术语占位替换：按术语长度降序逐个替换（长术语优先，与 checkTermGate 同口径过滤）：
 * - keep：纯 ASCII 词条用词边界匹配（同 containsKeepTerm），其余子串匹配；还原值=术语原文。
 * - fixed：子串匹配；还原值=固定译文；同名（小写）被 keep 覆盖或译文为空时跳过（同门禁）。
 * 每处命中独立编号（⟦T0⟧、⟦T1⟧…只增不复用），已插入的 token 段不再被后续术语命中。
 * 原文已含 ⟦T{n}⟧ 形态（碰撞）时整条跳过，返回原文与空列表。
 */
export function applyTermPlaceholders(
  text: string,
  terms: readonly { term: string; kind: 'keep' | 'fixed'; translation: string }[],
): { text: string; placeholders: TermPlaceholder[] } {
  if (!text || terms.length === 0 || hasTermPlaceholders(text)) return { text, placeholders: [] };
  const keepSet = new Set(terms.filter(t => t.kind === 'keep').map(t => t.term.toLowerCase()));
  const active = terms
    .filter(t => !!t.term && (t.kind === 'keep' || (!!t.translation && !keepSet.has(t.term.toLowerCase()))))
    .filter(t => text.includes(t.term))
    .sort((a, b) => b.term.length - a.term.length);
  if (active.length === 0) return { text, placeholders: [] };
  const placeholders: TermPlaceholder[] = [];
  let nextId = 0;
  let out = text;
  for (const t of active) {
    const restore = t.kind === 'keep' ? t.term : t.translation;
    const boundary = t.kind === 'keep' && /^[A-Za-z0-9_]+$/.test(t.term);
    const segments = out.split(TERM_TOKEN_SPLIT_RE);
    for (let si = 0; si < segments.length; si += 2) {
      const seg = segments[si];
      if (!seg || !seg.includes(t.term)) continue;
      if (boundary) {
        const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(t.term)}(?![A-Za-z0-9_])`, 'g');
        segments[si] = seg.replace(re, () => {
          const token = termPlaceholderToken(nextId++);
          placeholders.push({ token, restore, kind: t.kind });
          return token;
        });
      } else {
        const parts = seg.split(t.term);
        if (parts.length > 1) {
          let rebuilt = parts[0] ?? '';
          for (let pi = 1; pi < parts.length; pi++) {
            const token = termPlaceholderToken(nextId++);
            placeholders.push({ token, restore, kind: t.kind });
            rebuilt += token + (parts[pi] ?? '');
          }
          segments[si] = rebuilt;
        }
      }
    }
    out = segments.join('');
  }
  return { text: out, placeholders };
}

/** 文本中全部 ⟦T{n}⟧ token 的计数表。 */
function countTermPlaceholders(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const m of String(text ?? '').matchAll(/\u27E6T\d+\u27E7/g)) {
    counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
  }
  return counts;
}

/** 严格计数：每个预期 token 恰出现一次，且无计划外的游离 token。 */
export function termPlaceholdersOk(text: string, placeholders: readonly TermPlaceholder[]): boolean {
  if (placeholders.length === 0) return true;
  const counts = countTermPlaceholders(text);
  const expected = new Set<string>();
  for (const p of placeholders) {
    expected.add(p.token);
    if (counts.get(p.token) !== 1) return false;
  }
  for (const token of counts.keys()) if (!expected.has(token)) return false;
  return true;
}

/**
 * fixed 占位符完整性（保留原文细口径）：每个 fixed token 恰出现一次且无计划外游离 token；
 * keep token 缺失/重复不判负——仅 keep 失败时结算可继续走保留原文判定，fixed 失败不放行。
 * kind 缺失的老占位符按非 fixed 对待（生产路径均经 applyTermPlaceholders 带 kind 创建）。
 */
export function termPlaceholdersFixedIntact(text: string, placeholders: readonly TermPlaceholder[]): boolean {
  const counts = countTermPlaceholders(text);
  const expected = new Set(placeholders.map(p => p.token));
  for (const p of placeholders) {
    if (p.kind === 'fixed' && counts.get(p.token) !== 1) return false;
  }
  for (const token of counts.keys()) if (!expected.has(token)) return false;
  return true;
}

/** 收方还原：把每个 token 换回还原值（失败时尽力还原已到 token，ok=false 由调用方判负）。 */
export function restoreTermPlaceholders(text: string, placeholders: readonly TermPlaceholder[]): { text: string; ok: boolean } {
  const ok = termPlaceholdersOk(text, placeholders);
  let out = text;
  for (const p of placeholders) out = out.split(p.token).join(p.restore);
  return { text: out, ok };
}
