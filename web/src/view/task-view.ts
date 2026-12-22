// 任务列表页的纯展示策略：筛选、排序、状态文案与操作可用性。
// 不访问 DOM，便于在 Node 单元测试中覆盖，不改变后端的权威状态。
import { statusZh } from '../utils';

export interface TaskRecord {
  id?: unknown;
  name?: unknown;
  display_name?: unknown;
  status?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  runDurationMs?: unknown;
  stateCounts?: Record<string, unknown>;
  pendingSelection?: unknown;
  needsRetranslate?: unknown;
  retranslateDone?: unknown;
  inFlight?: unknown;
  cap?: unknown;
  activeNodes?: unknown;
  nodeCounts?: Record<string, unknown>;
  progress?: unknown;
  [key: string]: unknown;
}

export type TaskSortKey = 'created-desc' | 'created-asc' | 'status' | 'name-asc';

export const TASK_SORT_OPTIONS: ReadonlyArray<{ value: TaskSortKey; label: string }> = [
  { value: 'created-desc', label: '最近创建优先' },
  { value: 'created-asc', label: '最早创建优先' },
  { value: 'status', label: '按状态排序' },
  { value: 'name-asc', label: '按名称排序' },
];

const STATUS_RANK: Record<string, number> = {
  running: 0,
  importing: 1,
  paused: 2,
  pending: 3,
  failed: 4,
  done: 5,
  pending_delete: 6,
  cancelled: 7,
  deleted: 8,
};

export function taskIdOf(task: TaskRecord): string {
  return String(task?.id ?? '');
}

export function taskDisplayName(task: TaskRecord): string {
  const id = taskIdOf(task);
  return String(task?.display_name || task?.name || id);
}

export function normalizeTaskRows(input: unknown): TaskRecord[] {
  const rows = Array.isArray(input) ? input : [];
  const seen = new Set<string>();
  const out: TaskRecord[] = [];
  for (const value of rows) {
    if (!value || typeof value !== 'object') continue;
    const task = value as TaskRecord;
    const id = taskIdOf(task);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(task);
  }
  return out;
}

export function taskStatusLabel(status: unknown): string {
  return String(statusZh(String(status ?? '')) || '未知状态');
}

/** 搜索匹配任务 ID、名称、展示名、原始状态及中文状态；空白关键词不筛选。 */
export function taskMatchesFilter(task: TaskRecord, keyword: string, status: string): boolean {
  const rawStatus = String(task?.status ?? '');
  if (status && rawStatus !== status) return false;
  const kw = keyword.trim().toLowerCase();
  if (!kw) return true;
  const haystack = [taskIdOf(task), task?.name, task?.display_name, rawStatus, taskStatusLabel(rawStatus)]
    .map((v) => String(v ?? '').toLowerCase());
  return haystack.some((text) => text.includes(kw));
}

function createdMs(task: TaskRecord): number {
  const raw = task?.created_at;
  const numeric = typeof raw === 'number' ? raw : Number(raw);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(String(raw ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function sortTaskRows(tasks: readonly TaskRecord[], sort: TaskSortKey): TaskRecord[] {
  const byCreatedDesc = (a: TaskRecord, b: TaskRecord) =>
    createdMs(b) - createdMs(a) || taskIdOf(b).localeCompare(taskIdOf(a), 'zh-CN', { numeric: true });
  const byName = (a: TaskRecord, b: TaskRecord) =>
    taskDisplayName(a).localeCompare(taskDisplayName(b), 'zh-CN', { numeric: true, sensitivity: 'base' });
  return [...tasks].sort((a, b) => {
    if (sort === 'created-asc') {
      return createdMs(a) - createdMs(b) || taskIdOf(a).localeCompare(taskIdOf(b), 'zh-CN', { numeric: true });
    }
    if (sort === 'status') {
      const ar = STATUS_RANK[String(a?.status ?? '')] ?? 99;
      const br = STATUS_RANK[String(b?.status ?? '')] ?? 99;
      return ar - br || byCreatedDesc(a, b);
    }
    if (sort === 'name-asc') return byName(a, b) || byCreatedDesc(a, b);
    return byCreatedDesc(a, b);
  });
}

export function parseTaskSort(value: unknown): TaskSortKey {
  const key = String(value ?? '');
  return TASK_SORT_OPTIONS.some((o) => o.value === key) ? key as TaskSortKey : 'created-desc';
}

export interface TaskActionState {
  canInspect: boolean;
  canRun: boolean;
  canPause: boolean;
  canDelete: boolean;
  canDownload: boolean;
  runLabel: string;
  runHint: string;
  deleteHint: string;
}

/** 只按服务端状态决定按钮可用性；正在执行的请求另由页面 busy 集合锁定。 */
export function taskActionState(task: TaskRecord): TaskActionState {
  const status = String(task?.status ?? '');
  const runnable = ['pending', 'paused', 'failed', 'done'].includes(status);
  const canInspect = status !== 'pending_delete' && status !== 'deleted';
  const canDownload = !['pending_delete', 'deleted', 'importing', 'cancelled'].includes(status);
  const runLabel = status === 'paused' || status === 'failed'
    ? '继续翻译'
    : status === 'done' ? '重新翻译' : '开始翻译';
  let runHint = '';
  if (status === 'running') runHint = '任务正在运行，不能重复启动';
  else if (status === 'importing') runHint = '任务正在导入，导入完成后可开始翻译';
  else if (status === 'pending_delete') runHint = '任务已加入删除队列，不能再次启动';
  else if (status === 'cancelled') runHint = '已取消的任务不能启动';
  else if (status === 'deleted') runHint = '任务已删除';
  else if (!runnable) runHint = '当前状态不能启动翻译';
  let deleteHint = '';
  if (status === 'running') deleteHint = '请先暂停并等待当前批次停止，再删除任务';
  else if (status === 'pending_delete') deleteHint = '任务正在等待后台清理';
  else if (status === 'deleted') deleteHint = '任务已删除';
  return {
    canInspect,
    canRun: runnable,
    canPause: status === 'running',
    canDelete: status !== 'running' && status !== 'pending_delete' && status !== 'deleted',
    canDownload,
    runLabel,
    runHint,
    deleteHint,
  };
}

export function taskDeleteConfirmText(task: TaskRecord): string {
  const status = String(task?.status ?? '');
  if (status === 'importing') return '该任务正在导入。确认取消导入并立即删除任务？导入中已写入的数据也会被清理。';
  if (status === 'pending') {
    return '确认删除该待翻译任务？未开始翻译时立即删除；若已写入译文，则先生成下载产物，再在约 5 分钟后清理。此操作不可撤销。';
  }
  return '确认删除该任务？为避免丢失译文，系统会先生成下载产物并登记到「产物管理」，再在约 5 分钟后清理任务数据。此操作不可撤销。';
}

export function taskErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  return '未知错误';
}
