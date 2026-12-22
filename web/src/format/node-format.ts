import { failureTypeZh } from '../utils';

/** GET /nodes 的规范化视图模型；与后端响应字段保持一一对应。 */
export interface NodeViewRow {
  id: string;
  type: string;
  enabled: boolean;
  priority: number;
  maxChars: number | null;
  maxConcurrent: number | null;
  batch: boolean;
  adult: boolean;
  failureCount: number;
  lastFailureType: string;
  circuit: string;
  cooldownUntil: number;
}

export type EntryConcurrencyValidation =
  | { ok: true; value: number }
  | { ok: false; error: string };

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 只接受合法的 nodes 行；任一行损坏时整批判为无效，避免显示半份配置。 */
export function normalizeNodeRow(input: unknown): NodeViewRow | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null;
  if (typeof raw.type !== 'string' || !raw.type) return null;
  return {
    id: raw.id,
    type: raw.type,
    enabled: raw.enabled === true || raw.enabled === 1,
    priority: finiteNumber(raw.priority, 0),
    maxChars: nullableNumber(raw.max_chars),
    maxConcurrent: nullableNumber(raw.max_concurrent),
    batch: raw.batch === true || raw.batch === 1,
    adult: raw.adult === true || raw.adult === 1,
    failureCount: Math.max(0, Math.floor(finiteNumber(raw.failure_count, 0))),
    lastFailureType: typeof raw.last_failure_type === 'string' ? raw.last_failure_type : '',
    circuit: typeof raw.circuit === 'string' ? raw.circuit : '',
    cooldownUntil: finiteNumber(raw.cooldown_until, 0),
  };
}

export function normalizeNodeRows(input: unknown): NodeViewRow[] | null {
  if (!Array.isArray(input)) return null;
  const rows: NodeViewRow[] = [];
  for (const item of input) {
    const row = normalizeNodeRow(item);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

export function nodeTypeLabel(type: string): string {
  if (type === 'free') return '免费';
  if (type === 'paid') return '付费';
  if (type === 'local') return '本地';
  return '未识别';
}

export function nodeTypeTone(type: string): string {
  return type === 'free' || type === 'paid' || type === 'local' ? type : 'unknown';
}

export function sortNodeRows(rows: readonly NodeViewRow[]): NodeViewRow[] {
  return rows.slice().sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
}

export function visibleNodeRows(rows: readonly NodeViewRow[], showHidden: boolean): NodeViewRow[] {
  const picked = showHidden ? rows : rows.filter((row) => row.enabled && row.type === 'free');
  return sortNodeRows(picked);
}

export function nodeStateLabel(enabled: boolean): string {
  return enabled ? '已启用' : '已禁用';
}

export function nodeFailureText(row: NodeViewRow): string {
  if (row.failureCount <= 0) return '—';
  const kind = failureTypeZh(row.lastFailureType);
  return `${kind || '未知错误'} · 失败 ${row.failureCount} 次`;
}

export function nodeCooldownText(row: NodeViewRow, now = Date.now()): string {
  if (row.cooldownUntil <= now) return '';
  const minutes = Math.max(1, Math.ceil((row.cooldownUntil - now) / 60000));
  return `冷却中，约 ${minutes} 分钟后恢复调度`;
}

export function nodeMaxCharsText(row: NodeViewRow): string {
  return row.maxChars === null ? '—' : String(row.maxChars);
}

export function nodeCapabilityText(enabled: boolean): string {
  return enabled ? '支持' : '不支持';
}

/** 全局并发只接受 1–200 的十进制整数；前导零会归一化，不接受小数、指数或尾随字符。 */
export function validateEntryConcurrencyDraft(input: string): EntryConcurrencyValidation {
  const value = input.trim();
  if (!/^\d+$/.test(value)) {
    return { ok: false, error: '全局并发数必须是 1–200 的整数' };
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200) {
    return { ok: false, error: '全局并发数必须是 1–200 的整数' };
  }
  return { ok: true, value: parsed };
}

export function readEntryConcurrency(payload: unknown): number | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const value = (payload as { value?: unknown }).value;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 200 ? value : null;
}
