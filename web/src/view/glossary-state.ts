/** 术语页的纯状态规则：范围载荷、分页夹紧、响应错误与后台任务说明，供页面和单测共用。 */
export interface GlossaryListData {
  rows: unknown[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface GlossaryJobView {
  id?: string;
  status?: string;
  processed?: number;
  total?: number;
  okCount?: number;
  failCount?: number;
  reset?: number;
  skippedManual?: number;
  currentTerm?: string | null;
  error?: string;
  failures?: Array<{ term?: unknown; scope?: unknown; error?: unknown }>;
}

export function glossaryScopeParam(scope: string | null | undefined): string {
  const value = String(scope ?? '').trim();
  return value === 'all' || value === 'global' ? '' : value;
}

export function glossaryScopePayload(scope: string | null | undefined): { taskId?: string } {
  const taskId = glossaryScopeParam(scope);
  return taskId ? { taskId } : {};
}

export function glossaryScopeLabel(scope: string | null | undefined, tasks: Array<Record<string, unknown>> = []): string {
  const taskId = glossaryScopeParam(scope);
  if (!taskId) return '全局范围';
  const task = tasks.find((item) => String(item.id ?? '') === taskId);
  const name = task?.name != null ? String(task.name).trim() : '';
  return name ? `任务 ${taskId}（${name}）` : `任务 ${taskId}`;
}

/** 区分「接口失败」与「合法空列表」；响应畸形时明确报错，不再伪装成暂无术语。 */
export function parseGlossaryListResponse(raw: unknown, requestedPage: number, fallbackPageSize: number): { ok: true; data: GlossaryListData } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: '术语列表响应格式无效' };
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.rows)) return { ok: false, error: '术语列表缺少 rows 数组' };
  const total = Number(obj.total);
  if (!Number.isFinite(total) || total < 0 || Math.floor(total) !== total) return { ok: false, error: '术语列表 total 无效' };
  const rawSize = Number(obj.pageSize ?? fallbackPageSize);
  const pageSize = Number.isFinite(rawSize) && rawSize >= 1 ? Math.floor(rawSize) : Math.max(1, Math.floor(fallbackPageSize));
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const wanted = Number(requestedPage);
  const page = Math.min(Math.max(1, Number.isFinite(wanted) ? Math.floor(wanted) : 1), totalPages);
  return { ok: true, data: { rows: obj.rows, total, page, pageSize, totalPages } };
}

/** 业务接口习惯以 HTTP 200 + { ok:false, error } 报告失败；调用方必须显式转成错误。 */
export function glossaryResponseError(raw: unknown, fallback = '操作失败'): string {
  if (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === false) {
    const obj = raw as { error?: unknown; message?: unknown };
    const detail = obj.error != null && String(obj.error) ? String(obj.error) : '';
    const message = obj.message != null && String(obj.message) ? String(obj.message) : '';
    return message || detail || fallback;
  }
  return '';
}

export function glossaryErrorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (message) return String(message);
  }
  return String(error ?? '未知错误');
}

export function isGlossaryJobTerminal(job: GlossaryJobView | null | undefined): boolean {
  return !!job && job.status !== 'running';
}

/** 服务端任务状态的行级说明：成功、部分失败、取消、失败都保留失败明细。 */
export function formatGlossaryJobStatus(label: string, job: GlossaryJobView, scopeText = ''): { text: string; failures: string[] } {
  const total = Math.max(0, Number(job.total) || 0);
  const processed = Math.max(0, Number(job.processed) || 0);
  const okCount = Math.max(0, Number(job.okCount) || 0);
  const failCount = Math.max(0, Number(job.failCount) || 0);
  const reset = Math.max(0, Number(job.reset) || 0);
  const skipped = Math.max(0, Number(job.skippedManual) || 0);
  const scope = scopeText ? `${scopeText} · ` : '';
  const failures = (Array.isArray(job.failures) ? job.failures : []).slice(0, 3).map((item) => {
    const term = String(item.term ?? '未知术语');
    const detail = String(item.error ?? '未知错误');
    return `${term}：${detail.length > 120 ? detail.slice(0, 120) + '…' : detail}`;
  });
  const current = job.currentTerm ? ` · 当前：${job.currentTerm}` : '';
  let text: string;
  if (job.status === 'running') {
    text = `${label}进行中 · ${scope}${processed}/${total} · 成功 ${okCount}，失败 ${failCount}${current}`;
  } else if (job.status === 'done' && failCount === 0) {
    text = `${label}完成 · ${scope}成功 ${okCount}/${total}，失败 0，联动设为需重译 ${reset}，跳过人工词条 ${skipped}`;
  } else if (job.status === 'done') {
    text = `${label}部分失败 · ${scope}成功 ${okCount}，失败 ${failCount}，联动设为需重译 ${reset}，跳过人工词条 ${skipped}`;
  } else if (job.status === 'cancelled') {
    text = `${label}已取消 · ${scope}已处理 ${processed}/${total}，成功 ${okCount}，失败 ${failCount}，跳过人工词条 ${skipped}`;
  } else {
    text = `${label}失败 · ${scope}${String(job.error || '未知错误')} · 已处理 ${processed}/${total}，成功 ${okCount}，失败 ${failCount}`;
  }
  if (failures.length) text += `。失败明细：${failures.join('；')}${failCount > failures.length ? `；其余 ${failCount - failures.length} 条失败` : ''}`;
  return { text, failures };
}
