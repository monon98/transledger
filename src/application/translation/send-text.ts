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

import { containsTerm, replaceTermMatches } from '../../domain/term/term-matcher.js';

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

/**
 * 发送前术语占位替换：按术语长度降序逐个替换（长术语优先，与 checkTermGate 同口径过滤）：
 * - 所有类型共用统一匹配器：大小写敏感、字面量精确、ASCII 词边界（见 term-matcher.ts）。
 * - keep：还原值=术语原文；fixed：还原值=固定译文；译文为空时跳过（同门禁）。
 * - 同名精确 term 去重，首条生效（运行快照按任务级优先排序；keep 覆盖仅针对精确同名）。
 * 每处命中独立编号（⟦T0⟧、⟦T1⟧…只增不复用），已插入的 token 段不再被后续术语命中。
 * 原文已含 ⟦T{n}⟧ 形态（碰撞）时整条跳过，返回原文与空列表。
 */
export function applyTermPlaceholders(
  text: string,
  terms: readonly { term: string; kind: 'keep' | 'fixed'; translation: string }[],
): { text: string; placeholders: TermPlaceholder[] } {
  if (!text || terms.length === 0 || hasTermPlaceholders(text)) return { text, placeholders: [] };
  const effective: { term: string; kind: 'keep' | 'fixed'; translation: string }[] = [];
  const seen = new Set<string>();
  for (const t of terms) {
    if (!t.term || seen.has(t.term)) continue;
    seen.add(t.term);
    effective.push(t);
  }
  const keepSet = new Set(effective.filter(t => t.kind === 'keep').map(t => t.term));
  const active = effective
    .filter(t => t.kind === 'keep' || (!!t.translation && !keepSet.has(t.term)))
    .filter(t => containsTerm(text, t.term))
    .sort((a, b) => b.term.length - a.term.length);
  if (active.length === 0) return { text, placeholders: [] };
  const placeholders: TermPlaceholder[] = [];
  let nextId = 0;
  let out = text;
  for (const t of active) {
    const restore = t.kind === 'keep' ? t.term : t.translation;
    const segments = out.split(TERM_TOKEN_SPLIT_RE);
    for (let si = 0; si < segments.length; si += 2) {
      const seg = segments[si];
      if (!seg || !containsTerm(seg, t.term)) continue;
      const r = replaceTermMatches(seg, t.term, () => {
          const token = termPlaceholderToken(nextId++);
          placeholders.push({ token, restore, kind: t.kind });
          return token;
      });
      segments[si] = r.text;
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

/**
 * 归一化引擎对术语占位符的常见改形（仅在存在期望 token 时执行，避免误伤普通文本）：
 * - 引号/括号包裹：`“T0”`、`"T0"`、`【T0】`、`[T0]`、`（T0）`；
 * - 半剥括号：`⟦T0`、`T0⟧`、`⟦T0♪`；
 * - 完全剥括号的裸 `T0` 不归一化，仍按严格计数判缺失。
 */
function normalizeTermPlaceholderVariants(text: string, placeholders: readonly TermPlaceholder[]): string {
  if (!text || placeholders.length === 0) return text;
  const left = '[⟦\\[【“"\'‘「『《〈(（{♪♫]';
  const right = '[⟧\\]】”"\'’」』》〉)）}♪♫]';
  let out = text;
  for (const p of placeholders) {
    const m = /^⟦T(\d+)⟧$/.exec(p.token);
    if (!m) continue;
    const n = m[1];
    const re = new RegExp(`(?<![A-Za-z0-9_])(?:${left}\\s*T${n}\\s*${right}?|T${n}\\s*${right})(?![A-Za-z0-9_])`, 'g');
    out = out.replace(re, p.token);
  }
  return out;
}

export type TermPlaceholderFailureReason = 'missing' | 'duplicate' | 'unexpected';

/**
 * 术语占位符详细校验：除整体通过/失败外，给出失败原因与涉及的占位符字符串，
 * 供运行日志与节点统计定位（后续替换占位符形态时可直接比较）。
 */
export interface TermPlaceholderValidation {
  ok: boolean;
  reasons: TermPlaceholderFailureReason[];
  missing: string[];
  duplicated: string[];
  unexpected: string[];
}

export function validateTermPlaceholders(text: string, placeholders: readonly TermPlaceholder[]): TermPlaceholderValidation {
  if (placeholders.length === 0) {
    return { ok: true, reasons: [], missing: [], duplicated: [], unexpected: [] };
  }
  const counts = countTermPlaceholders(normalizeTermPlaceholderVariants(text, placeholders));
  const expected = new Set<string>();
  const missing: string[] = [];
  const duplicated: string[] = [];
  for (const p of placeholders) {
    if (expected.has(p.token)) continue;
    expected.add(p.token);
    const n = counts.get(p.token) ?? 0;
    if (n === 0) missing.push(p.token);
    else if (n > 1) duplicated.push(p.token);
  }
  const unexpected: string[] = [];
  for (const token of counts.keys()) if (!expected.has(token)) unexpected.push(token);
  const reasons: TermPlaceholderFailureReason[] = [];
  if (missing.length > 0) reasons.push('missing');
  if (duplicated.length > 0) reasons.push('duplicate');
  if (unexpected.length > 0) reasons.push('unexpected');
  return { ok: reasons.length === 0, reasons, missing, duplicated, unexpected };
}

/** 严格计数：每个预期 token 恰出现一次，且无计划外的游离 token。 */
export function termPlaceholdersOk(text: string, placeholders: readonly TermPlaceholder[]): boolean {
  return validateTermPlaceholders(text, placeholders).ok;
}

/**
 * fixed 占位符完整性（保留原文细口径）：每个 fixed token 恰出现一次且无计划外游离 token；
 * keep token 缺失/重复不判负——仅 keep 失败时结算可继续走保留原文判定，fixed 失败不放行。
 * kind 缺失的老占位符按非 fixed 对待（生产路径均经 applyTermPlaceholders 带 kind 创建）。
 */
export function termPlaceholdersFixedIntact(text: string, placeholders: readonly TermPlaceholder[]): boolean {
  const counts = countTermPlaceholders(normalizeTermPlaceholderVariants(text, placeholders));
  const expected = new Set(placeholders.map(p => p.token));
  for (const p of placeholders) {
    if (p.kind === 'fixed' && counts.get(p.token) !== 1) return false;
  }
  for (const token of counts.keys()) if (!expected.has(token)) return false;
  return true;
}

/** 收方还原：把每个 token 换回还原值（失败时尽力还原已到 token，ok=false 由调用方判负）。 */
export function restoreTermPlaceholders(text: string, placeholders: readonly TermPlaceholder[]): { text: string; ok: boolean } {
  const normalized = normalizeTermPlaceholderVariants(text, placeholders);
  const ok = termPlaceholdersOk(normalized, placeholders);
  let out = normalized;
  for (const p of placeholders) out = out.split(p.token).join(p.restore);
  return { text: out, ok };
}
