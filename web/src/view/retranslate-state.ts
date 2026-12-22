/**
 * 重译管理的纯数据与操作结果解释（无 DOM）：分页响应校验、动作成败/备份状态识别。
 * 后端业务失败使用 HTTP 200 + {ok:false,error}，不能只依赖 api() 的 2xx 判断。
 */

export interface RetranslateVersion extends Record<string, unknown> {
  id: string;
  target: string;
  node_id: string;
}

export interface RetranslateEntry extends Record<string, unknown> {
  idx: number;
  state: 'retranslated' | 'needs_retranslate';
  source: string;
  currentTarget: string;
  versions: RetranslateVersion[];
  backupTarget: string;
}

export interface RetranslatePage {
  entries: RetranslateEntry[];
  total: number;
  page: number;
  pageSize: number;
  selectionCount: number;
  retranslateCount: number;
}

function count(value: unknown, label: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) throw new Error(label + '数据无效');
  return n;
}

function text(value: unknown): string {
  return value == null ? '' : String(value);
}

export function parseRetranslatePage(raw: unknown): RetranslatePage {
  if (!raw || typeof raw !== 'object') throw new Error('服务返回了无法识别的重译列表');
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.entries) || !obj.stateCounts || typeof obj.stateCounts !== 'object') throw new Error('重译列表缺少分页或分组统计字段');
  const counts = obj.stateCounts as Record<string, unknown>;
  const selectionCount = count(counts.retranslated ?? 0, '待选择数量');
  const retranslateCount = count(counts.needs_retranslate ?? 0, '需重译数量');
  const total = count(obj.total, '总数');
  if (total !== selectionCount + retranslateCount) throw new Error('重译列表总数与分组统计不一致');
  const entries: RetranslateEntry[] = [];
  for (const item of obj.entries) {
    if (!item || typeof item !== 'object') throw new Error('重译列表包含无效词条');
    const row = item as Record<string, unknown>;
    const state = row.state;
    if (state !== 'retranslated' && state !== 'needs_retranslate') continue;
    const idx = Number(row.idx);
    if (!Number.isFinite(idx)) throw new Error('重译列表词条缺少序号');
    const versions: RetranslateVersion[] = [];
    for (const version of Array.isArray(row.versions) ? row.versions : []) {
      if (!version || typeof version !== 'object') continue;
      const v = version as Record<string, unknown>;
      if (v.id == null) continue;
      versions.push({ ...v, id: String(v.id), target: text(v.target), node_id: text(v.node_id ?? v.nodeId) });
    }
    entries.push({
      ...row,
      idx,
      state,
      source: text(row.source),
      currentTarget: text(row.currentTarget),
      versions,
      backupTarget: text(row.backupTarget),
    });
  }
  const page = Math.max(1, count(obj.page, '页码'));
  const pageSize = Math.max(1, count(obj.pageSize, '每页条数'));
  return { entries, total, page, pageSize, selectionCount, retranslateCount };
}

export type RetranslateAction = 'select-version' | 'mark-retranslate' | 'keep-original' | 'restore-backup' | 'retranslate-marked' | 'run-task';

export interface ActionSuccess {
  ok: true;
  action: RetranslateAction;
  noop: boolean;
  backupSaved: boolean;
  backupTarget: string;
  changed: number;
  skipped: boolean;
  count: number;
  raw: Record<string, unknown>;
}

export interface ActionFailure {
  ok: false;
  action: RetranslateAction;
  code: string;
  message: string;
  raw: Record<string, unknown>;
}

export type ActionOutcome = ActionSuccess | ActionFailure;

/** 严格解释业务响应：缺 ok/明确成功标记、ok:false、error 均视为失败；保留原始 code 供 importing 等分支。 */
export function interpretRetranslateResponse(action: RetranslateAction, raw: unknown): ActionOutcome {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, action, code: 'invalid-response', message: '服务返回了无法识别的数据', raw: {} };
  }
  const obj = raw as Record<string, unknown>;
  const code = obj.error != null ? String(obj.error) : '';
  if (code || obj.ok === false) {
    return {
      ok: false,
      action,
      code: code || 'failed',
      message: String(obj.message || code || '操作失败'),
      raw: obj,
    };
  }
  const explicitSuccess = obj.ok === true || (action === 'run-task' && (obj.ok === true || obj.started === true || obj.task !== undefined));
  if (!explicitSuccess) {
    return { ok: false, action, code: 'invalid-response', message: '服务未确认操作成功', raw: obj };
  }
  const changed = Number(obj.changed ?? 0);
  const countValue = Number(obj.count ?? 0);
  return {
    ok: true,
    action,
    noop: (action === 'mark-retranslate' && Number.isFinite(changed) && changed <= 0) || obj.skipped === true,
    backupSaved: obj.backupSaved === true,
    backupTarget: text(obj.backupTarget),
    changed: Number.isFinite(changed) ? changed : 0,
    skipped: obj.skipped === true,
    count: Number.isFinite(countValue) ? countValue : 0,
    raw: obj,
  };
}

export function clampPage(page: number, total: number, pageSize: number): { page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(Math.max(0, total) / Math.max(1, pageSize)));
  return { page: Math.max(1, Math.min(Math.max(1, Number(page) || 1), pages)), pages };
}
