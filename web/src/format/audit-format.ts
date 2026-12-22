// 审计日志的纯格式化/查询辅助：不触碰 DOM，便于单元测试。
import { checkNameZh } from '../utils.js';

export type AuditTone = 'ok' | 'fail' | 'warn' | 'info' | 'muted' | 'unknown';

export interface AuditActorInfo {
  label: string;
  kind: 'user' | 'system' | 'other';
  raw: string;
  mapped: boolean;
}

export interface AuditActionInfo {
  label: string;
  raw: string;
  mapped: boolean;
}

export interface AuditResultInfo {
  label: string;
  raw: string;
  mapped: boolean;
  tone: AuditTone;
}

/** 审计动作的中文展示名；未登记的动作原样保留动作代码。 */
export const AUDIT_ACTION_LABELS: Record<string, string> = {
  'task.import': '导入任务',
  'task.import-validate': '导入校验',
  'ledger.apply-translation': '修改译文',
  'ledger.keep-original': '保留原文',
  'ledger.restore-backup': '找回旧译文',
  'ledger.select-version': '采用译文版本',
  'ledger.validate-all': '校验全部词条',
  'glossary.upsert': '术语新增/修改',
  'glossary.delete': '删除术语',
  'glossary.batch-delete': '批量删除术语',
  'glossary.translate': '按术语标记需重译',
  'glossary.translate-single': '单条翻译术语',
  'glossary.translate-all': '翻译全部术语',
  'glossary.translate-pending': '翻译待处理术语',
  'glossary.retranslate-affected': '术语变更联动重译',
  subscription_removed: '删除代理订阅',
  subscription_auto_removed: '自动移除代理订阅',
  endpoint_removed_ping_failed: '移除失效代理端点',
};

const RESULT_META: Record<string, { label: string; tone: AuditTone }> = {
  ok: { label: '成功', tone: 'ok' },
  done: { label: '完成', tone: 'ok' },
  failed: { label: '失败', tone: 'fail' },
  removed: { label: '已移除', tone: 'warn' },
  started: { label: '已开始', tone: 'info' },
  cancelled: { label: '已取消', tone: 'muted' },
  canceled: { label: '已取消', tone: 'muted' },
  skipped: { label: '已跳过', tone: 'muted' },
  pending: { label: '处理中', tone: 'info' },
};

function own(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function auditActorInfo(actor: unknown): AuditActorInfo {
  const raw = actor == null ? '' : String(actor);
  if (raw === '' || raw === 'system') return { label: '系统', kind: 'system', raw, mapped: true };
  if (raw === 'user') return { label: '人工', kind: 'user', raw, mapped: true };
  return { label: raw || '（未记录）', kind: 'other', raw, mapped: false };
}

export function auditActionInfo(action: unknown): AuditActionInfo {
  const raw = action == null ? '' : String(action);
  if (!raw) return { label: '（未记录动作）', raw, mapped: false };
  if (own(AUDIT_ACTION_LABELS, raw)) return { label: AUDIT_ACTION_LABELS[raw], raw, mapped: true };
  return { label: raw, raw, mapped: false };
}

export function auditResultInfo(result: unknown): AuditResultInfo {
  const raw = result == null ? '' : String(result);
  if (!raw) return { label: '未记录', raw, mapped: false, tone: 'muted' };
  if (own(RESULT_META, raw)) return { raw, mapped: true, ...RESULT_META[raw] };
  return { label: raw, raw, mapped: false, tone: 'unknown' };
}

/** 筛选项由同一份动作/结果映射生成，避免页面选项与标签漂移。 */
export const AUDIT_ACTION_OPTIONS: ReadonlyArray<{ value: string; label: string }> = Object.entries(AUDIT_ACTION_LABELS)
  .map(([value, label]) => ({ value, label }));

export const AUDIT_RESULT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = Object.entries(RESULT_META)
  .filter(([value]) => value !== 'canceled')
  .map(([value, meta]) => ({ value, label: meta.label }));

export interface AuditMetaEntry {
  key: string;
  label: string;
  value: string;
}

export type AuditMetaView =
  | { state: 'empty'; rawText: string; entries: AuditMetaEntry[]; warning: '' }
  | { state: 'ok'; rawText: string; entries: AuditMetaEntry[]; warning: '' }
  | { state: 'invalid' | 'nonobject'; rawText: string; entries: AuditMetaEntry[]; warning: string };

const META_LABELS: Record<string, string> = {
  scope: '作用域',
  kind: '术语类型',
  prevKind: '原术语类型',
  target: '目标译文',
  prevTarget: '原译文',
  newTarget: '新译文',
  source: '来源',
  targetSource: '译文来源',
  changed: '是否变更',
  reset: '联动重置',
  resetKept: '重置保留原文数',
  skippedManual: '跳过人工词条数',
  pendingTranslation: '待翻译数',
  translationError: '翻译错误',
  autoTranslated: '自动翻译数',
  nodeId: '翻译节点',
  targetNodeId: '目标翻译节点',
  resolvedNodeId: '实际翻译节点',
  fallback: '降级节点',
  includeManual: '包含人工词条',
  includeNoTranslation: '包含无需翻译词条',
  includeAsync: '异步执行',
  affected: '影响词条数',
  retranslateAffected: '联动重译词条数',
  fixedChanged: '固定译法变更数',
  state: '状态',
  versionId: '版本 ID',
  backup: '已保存旧译文备份',
  backupCreatedAt: '备份创建时间',
  batch: '批量',
  total: '总数',
  checked: '已校验数',
  passed: '通过数',
  needsRetranslate: '需重译数',
  existingNeedsRetranslate: '原有需重译数',
  releasedZeroCandidate: '无候选释放为待选择数',
  currentNeedsRetranslate: '当前需重译数',
  pendingSelection: '待选择数',
  untranslatedRemaining: '剩余未翻译数',
  byReason: '按原因统计',
  byCheck: '按检查项统计',
  byDisposition: '按处置统计',
  releasedKept: '释放为保留原文数',
  releasedNoTranslation: '释放为无需翻译数',
  releasedToNoTranslation: '已改判无需翻译数',
  restoredNeeds: '恢复需重译数',
  resetUntranslated: '重置未翻译数',
  skipped: '跳过数',
  durationMs: '耗时（毫秒）',
  error: '错误',
  terms: '术语数',
  deleted: '删除数',
  maxCount: '最大条数',
  validation: '自动校验汇总',
  validationError: '自动校验错误',
  reused: '复用词条数',
  imported: '导入词条数',
  pending: '待处理词条数',
  termSkipped: '跳过术语数',
  noTranslation: '无需翻译词条数',
  reusedByState: '复用状态分布',
  reusedTargetEqualsSource: '复用译文等于原文数',
  toTranslate: '待翻译匹配数',
  removed: '移除匹配数',
  kindFilteredOut: '类型不匹配过滤数',
  hashCollisions: '哈希冲突数',
  failCount: '连续失败次数',
  lastError: '最近错误',
  lastRefreshAt: '最近刷新时间',
  affectedEndpoints: '受影响端点数',
  removeEndpoints: '同时移除端点数',
  termsError: '术语分析错误',
  reusedSkipped: '复用跳过数',
  jobId: '作业 ID',
  okCount: '成功数',
  translated: '译文',
  termError: '术语分析错误',
  status: '状态',
};

const META_VALUE_ZH: Record<string, Record<string, string>> = {
  state: {
    untranslated: '未翻译', translated: '翻译完成', needs_retranslate: '需重译', retranslated: '待选择',
    no_translation: '无需翻译', kept_original: '保留原文', failed: '翻译失败',
  },
  kind: { fixed: '固定译法', keep: '保留原文' },
  prevKind: { fixed: '固定译法', keep: '保留原文' },
  targetSource: { manual: '人工', auto: '自动', extracted: '自动提取' },
  source: { manual: '人工', extracted: '自动提取', auto: '自动', user: '人工', system: '系统' },
  scope: { all: '全部', global: '全局', full: '全量', incremental: '增量' },
  status: { running: '运行中', done: '已完成', failed: '失败', cancelled: '已取消', ok: '成功' },
};

function metaLabel(key: string, value: unknown): string {
  if (key === 'changed' && typeof value === 'number') return '变更数';
  if (key === 'async') return '异步执行';
  return own(META_LABELS, key) ? META_LABELS[key] : key;
}

function formatTimestamp(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

const NESTED_FIELD_LABELS: Record<string, Record<string, string>> = {
  byReason: { term: '术语原因', qa: '质量原因', term_qa: '术语与质量原因' },
  byDisposition: { toNoTranslation: '无需翻译', toKeptOriginal: '保留原文' },
  reusedByState: {
    untranslated: '未翻译', translated: '翻译完成', needs_retranslate: '需重译', retranslated: '待选择',
    no_translation: '无需翻译', kept_original: '保留原文', failed: '翻译失败',
  },
};

function nestedFieldLabel(parentKey: string, key: string, value: unknown): string {
  if (parentKey === 'byCheck') return checkNameZh(key) || key;
  const table = own(NESTED_FIELD_LABELS, parentKey) ? NESTED_FIELD_LABELS[parentKey] : null;
  if (table && own(table, key)) return table[key];
  return metaLabel(key, value);
}

function formatObjectEntries(value: Record<string, unknown>, indent = '', parentKey = ''): string {
  const keys = Object.keys(value);
  if (keys.length === 0) return '（空）';
  return keys.map((key) => {
    const field = value[key];
    const label = parentKey ? nestedFieldLabel(parentKey, key, field) : metaLabel(key, field);
    if (field !== null && typeof field === 'object' && !Array.isArray(field)) {
      return `${indent}${label}：\n${formatObjectEntries(field as Record<string, unknown>, indent + '  ', key)}`;
    }
    const formatted = parentKey === 'byCheck' || parentKey === 'reusedByState' || parentKey === 'byReason' || parentKey === 'byDisposition'
      ? formatAuditMetaValue('', field)
      : formatAuditMetaValue(key, field);
    return `${indent}${label}：${formatted}`;
  }).join('\n');
}

/** 将一个顶层 meta 字段值转成可读文本（布尔、枚举、时间戳、嵌套对象）。 */
export function formatAuditMetaValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return '（未提供）';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    if (/(At|Time)$/.test(key) && value > 100000000000) return formatTimestamp(value);
    return String(value);
  }
  if (typeof value === 'string') {
    if (value === '') return '（空）';
    const table = own(META_VALUE_ZH, key) ? META_VALUE_ZH[key] : null;
    return table && own(table, value) ? table[value] : value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '（空）';
    if (value.every((v) => v === null || ['string', 'number', 'boolean'].includes(typeof v))) {
      return value.map((v) => (v === null ? '（空）' : typeof v === 'boolean' ? (v ? '是' : '否') : String(v))).join('、');
    }
    try { return JSON.stringify(value, null, 2) ?? String(value); } catch { return String(value); }
  }
  if (typeof value === 'object') {
    return formatObjectEntries(value as Record<string, unknown>);
  }
  return String(value);
}

/** 解析备注：空值视为无备注；对象按字段展示；非法 JSON/非对象回退原始文本。 */
export function parseAuditMeta(raw: unknown): AuditMetaView {
  let rawText = '';
  if (raw == null) rawText = '';
  else if (typeof raw === 'string') rawText = raw;
  else {
    try { rawText = JSON.stringify(raw) ?? String(raw); } catch { rawText = String(raw); }
  }
  const trimmed = rawText.trim();
  if (!trimmed || trimmed === 'null' || trimmed === '{}' || trimmed === '[]') {
    return { state: 'empty', rawText, entries: [], warning: '' };
  }
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(trimmed); } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { state: 'invalid', rawText, entries: [], warning: `备注不是合法 JSON：${message}` };
    }
  }
  if (parsed === null || parsed === undefined) return { state: 'empty', rawText, entries: [], warning: '' };
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return { state: 'empty', rawText, entries: [], warning: '' };
    return { state: 'nonobject', rawText, entries: [], warning: '备注不是对象，以下为原始内容。' };
  }
  if (typeof parsed !== 'object') {
    return { state: 'nonobject', rawText, entries: [], warning: '备注不是对象，以下为原始内容。' };
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return { state: 'empty', rawText, entries: [], warning: '' };
  const entries: AuditMetaEntry[] = keys.map((key) => {
    const value = obj[key];
    return { key, label: metaLabel(key, value), value: formatAuditMetaValue(key, value) };
  });
  return { state: 'ok', rawText, entries, warning: '' };
}

function compactValue(value: string, max = 26): string {
  const oneLine = value.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= max) return oneLine;
  return oneLine.slice(0, max - 1) + '…';
}

const SUMMARY_KEYS = [
  'translated', 'translationError', 'error', 'validationError', 'validation',
  'affected', 'retranslateAffected', 'deleted', 'maxCount', 'reset', 'resetKept',
  'skippedManual', 'state', 'backup', 'total', 'passed', 'needsRetranslate',
  'pendingSelection', 'untranslatedRemaining', 'checked', 'changed', 'fixedChanged',
  'includeManual', 'failCount', 'lastError',
];

/** 行内摘要：优先展示旧值 → 新值，再补充少量关键字段，避免直接倾倒整段 JSON。 */
export function summarizeAuditMeta(raw: unknown): string {
  const view = parseAuditMeta(raw);
  if (view.state === 'empty') return '';
  if (view.state === 'invalid') return '备注 JSON 解析失败，展开查看原始内容';
  if (view.state === 'nonobject') return '非对象备注，展开查看原始内容';
  const byKey = new Map(view.entries.map((e) => [e.key, e]));
  const parts: string[] = [];
  const consumed = new Set<string>();
  const prev = byKey.get('prevTarget');
  const next = byKey.get('newTarget') ?? byKey.get('target');
  if (prev && next) {
    parts.push(`${compactValue(prev.value)} → ${compactValue(next.value)}`);
    consumed.add(prev.key);
    consumed.add(next.key);
  }
  for (const key of SUMMARY_KEYS) {
    if (parts.length >= 3) break;
    const entry = byKey.get(key);
    if (!entry || consumed.has(key)) continue;
    if (key === 'backup' && entry.value === '否') continue;
    if (entry.value === '0' || entry.value === '（空）' || entry.value === '（未提供）' || entry.value === '否') continue;
    if (['affected', 'retranslateAffected', 'deleted', 'reset', 'resetKept', 'skippedManual', 'fixedChanged', 'resetUntranslated', 'releasedNoTranslation', 'releasedKept'].includes(key)) {
      parts.push(`${entry.label} ${entry.value}`);
    } else if (key === 'backup') {
      parts.push(entry.label);
    } else {
      parts.push(`${entry.label}：${compactValue(entry.value)}`);
    }
    consumed.add(key);
  }
  if (parts.length === 0) {
    for (const entry of view.entries) {
      if (parts.length >= 2) break;
      if (entry.value === '否' || entry.value === '0' || entry.value === '（空）' || entry.value === '（未提供）') continue;
      parts.push(`${entry.label}：${compactValue(entry.value, 20)}`);
    }
  }
  return parts.join(' · ');
}

export interface AuditFilters {
  q: string;
  taskId: string;
  actor: string;
  action: string;
  result: string;
  fromDate: string;
  toDate: string;
}

export const EMPTY_AUDIT_FILTERS: AuditFilters = {
  q: '', taskId: '', actor: '', action: '', result: '', fromDate: '', toDate: '',
};

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function localMidnight(value: string, dayOffset = 0): number | null {
  const m = DATE_RE.exec(value);
  if (!m) return null;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  const date = new Date(y, mo - 1, d, 0, 0, 0, 0);
  if (Number.isNaN(date.getTime()) || date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  if (dayOffset) date.setDate(date.getDate() + dayOffset);
  return date.getTime();
}

/** HTML 日期（本地日）转毫秒；起止日期筛选按本地自然日，结束日次日零点为开区间上界。 */
export function auditDateRange(fromDate: string, toDate: string): { ok: true; from?: number; to?: number } | { ok: false; error: string } {
  let from: number | undefined;
  let to: number | undefined;
  if (fromDate) {
    const v = localMidnight(fromDate);
    if (v === null) return { ok: false, error: '开始日期格式不正确' };
    from = v;
  }
  if (toDate) {
    const v = localMidnight(toDate, 1);
    if (v === null) return { ok: false, error: '结束日期格式不正确' };
    to = v;
  }
  if (from !== undefined && to !== undefined && from >= to) {
    return { ok: false, error: '开始日期不能晚于结束日期' };
  }
  return { ok: true, from, to };
}

/**
 * 构造列表/导出查询串。列表带 limit/offset；导出忽略分页并沿用当前筛选条件。
 * 后端会截断超长文本，这里先按同样上限裁剪，保证页面提示与请求一致。
 */
export function buildAuditQuery(
  filters: AuditFilters,
  opts: { limit?: number; offset?: number; includePaging?: boolean } = {},
): { ok: true; query: string } | { ok: false; error: string } {
  const range = auditDateRange(filters.fromDate, filters.toDate);
  if (!range.ok) return range;
  const search = new URLSearchParams();
  const q = filters.q.trim().slice(0, 200);
  const taskId = filters.taskId.trim().slice(0, 128);
  const actor = filters.actor.trim().slice(0, 64);
  const action = filters.action.trim().slice(0, 128);
  const result = filters.result.trim().slice(0, 32);
  if (q) search.set('q', q);
  if (taskId) search.set('taskId', taskId);
  if (actor) search.set('actor', actor);
  if (action) search.set('action', action);
  if (result) search.set('result', result);
  if (range.from !== undefined) search.set('from', String(range.from));
  if (range.to !== undefined) search.set('to', String(range.to));
  if (opts.includePaging !== false) {
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 20)));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    search.set('limit', String(limit));
    search.set('offset', String(offset));
  }
  return { ok: true, query: search.toString() };
}

export function formatAuditTimestamp(ts: number): string {
  return formatTimestamp(ts);
}

export function formatAuditRelative(ts: number, now: number): string {
  const diff = Math.max(0, now - ts);
  if (!Number.isFinite(ts) || !Number.isFinite(now)) return '';
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  return formatTimestamp(ts).slice(0, 10);
}

export function formatUtcOffset(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `UTC${sign}${hh}:${mm}`;
}

export function auditDayKey(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

export function auditDayLabel(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${auditDayKey(ts)} ${WEEKDAYS[d.getDay()]}`;
}
