import { api } from '../../api';
import { showToast } from '../../ui';
import { errorMessage, postJson } from '../ledger-shared';
import { buildValidateDetail, formatValidateProgress, parseValidateJob } from '../../view/review-state';
import type { ReviewValidateJob, ReviewValidateSummary } from '../../view/review-state';

interface ValidateRecord {
  text: string;
  kind: 'ok' | 'error' | 'muted';
}

interface ValidateWatch {
  jobId: string;
  taskId: string;
  lastJob: ReviewValidateJob | null;
  error: string | null;
  cancelRequested: boolean;
  polling: boolean;
}

export interface ReviewValidateControllerDeps {
  activeCtx: () => AppContext | null;
  selectedTid: () => string;
  scheduleRefresh: (delay?: number) => void;
}

export interface ReviewValidateController {
  bind(ctx: AppContext, tid: string): void;
  render(tid: string): void;
  updateControls(tid: string): void;
  resumePolling(): void;
  retry(): void;
  leave(): void;
}

/** 全量校验的启动、轮询、取消与摘要展示；状态跟随审校页单例。 */
export function createReviewValidateController(deps: ReviewValidateControllerDeps): ReviewValidateController {
  let validateWatch: ValidateWatch | null = null;
  let validatePollToken = 0;
  const validateRecords = new Map<string, ValidateRecord>();

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function validateJobLabel(watch: ValidateWatch): string {
    const job = watch.lastJob;
    if (watch.cancelRequested) return '正在取消任务 ' + watch.taskId + ' 的全量校验…';
    const text = job ? formatValidateProgress(job) : '全量校验中…';
    return '任务 ' + watch.taskId + ' · ' + text;
  }

  function renderValidateSummary(tid: string): void {
    if (!deps.activeCtx()) return;
    const el = document.getElementById('reviewValidateSummary');
    if (!el) return;
    let text = '';
    let kind: ValidateRecord['kind'] = 'muted';
    if (validateWatch) {
      if (validateWatch.error) {
        text = '任务 ' + validateWatch.taskId + ' · ' + validateWatch.error;
        kind = 'error';
      } else {
        text = validateJobLabel(validateWatch);
        kind = 'muted';
      }
    } else if (tid && validateRecords.has(tid)) {
      const rec = validateRecords.get(tid)!;
      text = rec.text;
      kind = rec.kind;
    }
    el.style.display = text ? '' : 'none';
    el.className = 'review-validate-summary' + (kind === 'error' ? ' is-error' : kind === 'ok' ? ' is-ok' : '');
    el.textContent = text;
    el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    const retryRow = document.getElementById('reviewValidateRetryRow');
    if (retryRow) retryRow.hidden = !validateWatch?.error;
  }

  function updateValidateControls(tid: string): void {
    const validateBtn = document.getElementById('reviewValidateBtn') as HTMLButtonElement | null;
    const cancelBtn = document.getElementById('reviewValidateCancelBtn') as HTMLButtonElement | null;
    const running = !!validateWatch;
    if (validateBtn) validateBtn.disabled = !tid || running || !deps.activeCtx();
    if (cancelBtn) {
      cancelBtn.style.display = running ? '' : 'none';
      cancelBtn.disabled = !running || !!validateWatch?.cancelRequested || !deps.activeCtx();
    }
  }

  function recordValidateResult(taskId: string, text: string, kind: ValidateRecord['kind']): void {
    if (taskId) validateRecords.set(taskId, { text, kind });
    if (deps.activeCtx()) {
      renderValidateSummary(deps.selectedTid() || taskId);
      updateValidateControls(deps.selectedTid());
    }
  }

  function finishValidateWatch(watch: ValidateWatch, job: ReviewValidateJob): void {
    if (validateWatch !== watch) return;
    validateWatch = null;
    const taskId = job.taskId || watch.taskId;
    if (job.status === 'done') {
      const text = '任务 ' + taskId + ' · ' + buildValidateDetail((job.summary || {}) as ReviewValidateSummary);
      recordValidateResult(taskId, text, 'ok');
      if (deps.activeCtx()) {
        showToast('全量校验完成，结果已更新', 'ok');
        deps.scheduleRefresh(0);
      }
    } else if (job.status === 'cancelled') {
      recordValidateResult(taskId, '任务 ' + taskId + ' · 全量校验已取消；已校验结果保留，未校验部分不变', 'muted');
      if (deps.activeCtx()) showToast('全量校验已取消', 'ok');
    } else {
      recordValidateResult(taskId, '任务 ' + taskId + ' · 全量校验失败：' + (job.error || '未知错误'), 'error');
      if (deps.activeCtx()) showToast('全量校验失败：' + (job.error || '未知错误'), 'error');
    }
  }

  async function pollValidateWatch(watch: ValidateWatch, token: number): Promise<void> {
    try {
      while (validateWatch === watch && validatePollToken === token && watch.polling && deps.activeCtx() !== null) {
        let raw: unknown;
        try {
          raw = await api('/ledger/validate-all/' + encodeURIComponent(watch.jobId), { timeoutMs: 12000 });
        } catch (e) {
          if (validateWatch !== watch) return;
          if (deps.activeCtx()) {
            watch.error = '校验进度获取失败：' + errorMessage(e);
            renderValidateSummary(deps.selectedTid());
            updateValidateControls(deps.selectedTid());
          }
          return;
        }
        if (validateWatch !== watch) return;
        const job = parseValidateJob(raw);
        if (!job) {
          if (deps.activeCtx()) {
            watch.error = '校验进度响应格式异常，请重试获取进度';
            renderValidateSummary(deps.selectedTid());
            updateValidateControls(deps.selectedTid());
          }
          return;
        }
        watch.lastJob = job;
        watch.error = null;
        if (job.status !== 'running') {
          finishValidateWatch(watch, job);
          return;
        }
        if (deps.activeCtx()) {
          renderValidateSummary(deps.selectedTid());
          updateValidateControls(deps.selectedTid());
        }
        await sleep(1500);
      }
    } finally {
      if (validateWatch === watch && token === validatePollToken) {
        watch.polling = false;
        if (deps.activeCtx()) updateValidateControls(deps.selectedTid());
      }
    }
  }

  function resumeValidatePolling(): void {
    const watch = validateWatch;
    if (!watch || watch.polling || !deps.activeCtx()) return;
    watch.polling = true;
    const token = ++validatePollToken;
    void pollValidateWatch(watch, token);
  }

  function bind(ctx: AppContext, tid: string): void {
    updateValidateControls(tid);
    const validateBtn = document.getElementById('reviewValidateBtn') as HTMLButtonElement | null;
    if (validateBtn) {
      validateBtn.onclick = async () => {
        const taskId = deps.selectedTid();
        if (!taskId || validateWatch) return;
        if (!confirm('将对当前任务全部词条执行全量校验（人工调整到最终状态的词条除外；未过检查的词条将设为需重译，复检通过的需重译词条恢复为翻译完成）；同时审校并纠正误保留原文、误判为无需翻译或误跳过的词条？')) return;
        validateBtn.disabled = true;
        try {
          const start = await postJson('/ledger/validate-all', { taskId, async: true });
          const started = parseValidateJob(start);
          if (!started) {
            const detail = start && typeof start === 'object' && start.error ? String(start.error) : '服务端未返回校验任务信息';
            recordValidateResult(taskId, '任务 ' + taskId + ' · 启动全量校验失败：' + detail, 'error');
            showToast('启动全量校验失败：' + detail, 'error');
            return;
          }
          if (started.status !== 'running') {
            const watch: ValidateWatch = { jobId: started.jobId, taskId: started.taskId || taskId, lastJob: started, error: null, cancelRequested: false, polling: false };
            validateWatch = watch;
            finishValidateWatch(watch, started);
            return;
          }
          validateWatch = { jobId: started.jobId, taskId: started.taskId || taskId, lastJob: started, error: null, cancelRequested: false, polling: false };
          if (ctx === deps.activeCtx()) {
            renderValidateSummary(deps.selectedTid());
            updateValidateControls(deps.selectedTid());
            resumeValidatePolling();
          }
        } catch (e) {
          const text = '启动全量校验失败：' + errorMessage(e);
          recordValidateResult(taskId, '任务 ' + taskId + ' · ' + text, 'error');
          showToast(text, 'error');
        } finally {
          if (!deps.activeCtx() || ctx === deps.activeCtx()) updateValidateControls(deps.selectedTid());
        }
      };
    }
    const cancelBtn = document.getElementById('reviewValidateCancelBtn') as HTMLButtonElement | null;
    if (cancelBtn) {
      cancelBtn.onclick = async () => {
        const watch = validateWatch;
        if (!watch || watch.cancelRequested) return;
        if (!confirm('取消正在运行的全量校验？已校验词条的结果保留，未校验部分不变。')) return;
        watch.cancelRequested = true;
        updateValidateControls(deps.selectedTid());
        renderValidateSummary(deps.selectedTid());
        try {
          const r = await postJson('/ledger/validate-all/' + encodeURIComponent(watch.jobId) + '/cancel', {});
          if (r && (r.error || r.ok === false)) throw new Error(String(r.error || r.message || '服务端拒绝取消'));
          showToast('已请求取消校验，等待后台停止', 'ok');
        } catch (e) {
          watch.cancelRequested = false;
          watch.error = '取消校验失败：' + errorMessage(e);
          if (deps.activeCtx()) {
            renderValidateSummary(deps.selectedTid());
            updateValidateControls(deps.selectedTid());
          }
          showToast(watch.error, 'error');
        }
      };
    }
  }

  function retry(): void {
    if (validateWatch) {
      validateWatch.error = null;
      resumeValidatePolling();
      renderValidateSummary(deps.selectedTid());
      updateValidateControls(deps.selectedTid());
    }
  }

  function leave(): void {
    validatePollToken++;
    if (validateWatch) validateWatch.polling = false;
  }

  return {
    bind,
    render: renderValidateSummary,
    updateControls: updateValidateControls,
    resumePolling: resumeValidatePolling,
    retry,
    leave,
  };
}
