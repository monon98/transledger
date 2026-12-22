import { api } from '../../api';
import { esc } from '../../utils';
import { showToast } from '../../ui';
import { errorMessage, ledgerEntryPath, postJson } from '../ledger-shared';
import { reviewActionOutcome } from '../../view/review-state';

interface EditCandidate {
  nodeId: string;
  text: string;
}

interface EditState {
  ctx: AppContext;
  tid: string;
  idx: string;
  source: string;
  originalText: string;
  currentText: string;
  mode: 'edit' | 'candidates';
  candidates: EditCandidate[];
  missingNodes: string[];
  dirty: boolean;
  applying: boolean;
  returnFocus: HTMLElement | null;
}

export interface ReviewEditDialogDeps {
  activeCtx: () => AppContext | null;
  scheduleRefresh: (delay?: number) => void;
  clearRefreshTimer: () => void;
  refreshViews: (ctx: AppContext, tid: string) => Promise<void>;
  clearAlert: () => void;
}

export interface ReviewEditDialogController {
  bind(): void;
  openEdit(ctx: AppContext, row: Record<string, unknown>, tid: string, idx: string): void;
  openCandidates(ctx: AppContext, row: Record<string, unknown>, tid: string, idx: string, button: HTMLButtonElement): Promise<void>;
  close(force?: boolean): void;
  isDirty(): boolean;
  leave(): void;
}

/** 译文编辑与候选选择弹窗；请求取消和刷新定时仍归审校页统一管理。 */
export function createReviewEditDialog(deps: ReviewEditDialogDeps): ReviewEditDialogController {
  const REFRESH_MS = 5000;
  let dialogInitialized = false;
  let editState: EditState | null = null;
  let candidateAbort: AbortController | null = null;

  function cancelCandidateLookup(): void {
    if (candidateAbort) {
      candidateAbort.abort();
      candidateAbort = null;
    }
  }

  function readCurrentTarget(row: Record<string, unknown>): string {
    return row.target == null ? '' : String(row.target);
  }

  function dialogEls() {
    return {
      box: document.getElementById('reviewEditDialog') as HTMLElement | null,
      title: document.getElementById('reviewEditTitle') as HTMLElement | null,
      textarea: document.getElementById('reviewEditText') as HTMLTextAreaElement | null,
      candidateBox: document.getElementById('reviewCandidateList') as HTMLElement | null,
      missing: document.getElementById('reviewCandidateMissing') as HTMLElement | null,
      error: document.getElementById('reviewEditError') as HTMLElement | null,
      save: document.getElementById('reviewEditSave') as HTMLButtonElement | null,
      cancel: document.getElementById('reviewEditCancel') as HTMLButtonElement | null,
    };
  }

  function setEditError(message: string | null): void {
    const el = dialogEls().error;
    if (!el) return;
    el.hidden = !message;
    el.textContent = message || '';
  }

  function closeEditDialog(force = false): void {
    const st = editState;
    if (st?.applying && !force) return;
    const box = dialogEls().box;
    if (box) box.hidden = true;
    editState = null;
    setEditError(null);
    if (!force && deps.activeCtx()) {
      deps.clearRefreshTimer();
      deps.scheduleRefresh(0);
    }
    if (st?.returnFocus?.isConnected) st.returnFocus.focus();
  }

  function renderEditDialog(): void {
    const st = editState;
    const els = dialogEls();
    if (!st || !els.box) return;
    els.box.hidden = false;
    if (els.title) els.title.textContent = st.mode === 'edit' ? `修改译文 · 词条 #${st.idx}` : `选择翻译候选 · 词条 #${st.idx}`;
    if (els.textarea) {
      els.textarea.hidden = st.mode !== 'edit';
      els.textarea.disabled = st.applying;
      if (st.mode === 'edit' && els.textarea.value !== st.currentText) els.textarea.value = st.currentText;
      els.textarea.setAttribute('aria-label', '译文内容');
    }
    if (els.candidateBox) {
      els.candidateBox.hidden = st.mode !== 'candidates';
      if (st.mode === 'candidates') {
        els.candidateBox.innerHTML = '';
        st.candidates.forEach((c, i) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'candidate-item';
          btn.disabled = st.applying;
          btn.dataset.candidate = String(i);
          btn.innerHTML = `<span class="candidate-node">${esc(c.nodeId)}</span><span class="candidate-text">${esc(c.text)}</span>`;
          els.candidateBox!.appendChild(btn);
        });
      }
    }
    if (els.missing) {
      els.missing.hidden = !st.missingNodes.length;
      els.missing.textContent = st.missingNodes.length ? '以下翻译节点未返回有效候选（未修改词条）：' + st.missingNodes.join('、') : '';
    }
    if (els.save) {
      els.save.hidden = st.mode !== 'edit';
      els.save.disabled = st.applying || !st.currentText.trim();
      els.save.textContent = st.applying ? '保存中…' : '保存译文';
    }
    if (els.cancel) {
      els.cancel.disabled = st.applying;
      els.cancel.textContent = st.mode === 'edit' ? '取消' : '不采用，关闭';
    }
    if (st.mode === 'edit' && document.activeElement !== els.textarea) els.textarea?.focus();
    if (st.mode === 'candidates' && !st.applying) (els.candidateBox?.querySelector('button') as HTMLButtonElement | null)?.focus();
  }

  function openEditDialog(ctx: AppContext, row: Record<string, unknown>, tid: string, idx: string): void {
    cancelCandidateLookup();
    const originalText = readCurrentTarget(row);
    const st: EditState = {
      ctx,
      tid,
      idx,
      source: String(row.source || ''),
      originalText,
      currentText: originalText,
      mode: 'edit',
      candidates: [],
      missingNodes: [],
      dirty: false,
      applying: false,
      returnFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    };
    editState = st;
    setEditError(null);
    renderEditDialog();
  }

  function openCandidatesDialog(ctx: AppContext, row: Record<string, unknown>, tid: string, idx: string, candidates: EditCandidate[], missing: string[], returnFocus: HTMLElement | null): void {
    editState = {
      ctx, tid, idx, source: String(row.source || ''), originalText: readCurrentTarget(row), currentText: readCurrentTarget(row), mode: 'candidates', candidates, missingNodes: missing,
      dirty: false, applying: false, returnFocus,
    };
    setEditError(null);
    renderEditDialog();
  }

  async function applyEdit(ctx: AppContext, st: EditState, text: string, nodeId?: string): Promise<void> {
    if (st.applying) return;
    st.applying = true;
    setEditError(null);
    renderEditDialog();
    try {
      const payload: Record<string, unknown> = { text };
      if (nodeId) payload.nodeId = nodeId;
      const raw = await postJson(ledgerEntryPath(st.tid, st.idx, 'apply-translation'), payload);
      const out = reviewActionOutcome('apply', raw);
      if (!out.ok) {
        st.applying = false;
        if (deps.activeCtx() === ctx && editState === st) {
          setEditError(out.message);
          renderEditDialog();
        }
        return;
      }
      st.applying = false;
      if (editState === st) closeEditDialog(true);
      if (deps.activeCtx() !== ctx) return;
      showToast(out.message, 'ok');
      await deps.refreshViews(ctx, st.tid);
    } catch (e) {
      st.applying = false;
      if (deps.activeCtx() === ctx && editState === st) {
        setEditError('保存译文失败：' + errorMessage(e));
        renderEditDialog();
      }
    }
  }

  async function openCandidates(ctx: AppContext, row: Record<string, unknown>, taskId: string, idxText: string, button: HTMLButtonElement): Promise<void> {
    const returnFocus = button;
    const originalText = button.textContent || '翻译';
    button.disabled = true;
    button.textContent = '翻译中…';
    deps.clearAlert();
    cancelCandidateLookup();
    const ctrl = new AbortController();
    candidateAbort = ctrl;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, 26000);
    try {
      const raw = await api(ledgerEntryPath(taskId, idxText, 'translate-candidates'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: ctrl.signal,
      });
      if (deps.activeCtx() !== ctx) return;
      const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
      if (!obj || obj.error || obj.ok === false) throw new Error(String(obj?.error || obj?.message || '服务端未返回候选'));
      const candidates: EditCandidate[] = [];
      if (Array.isArray(obj.candidates)) {
        for (const item of obj.candidates) {
          if (!item || typeof item !== 'object') continue;
          const c = item as Record<string, unknown>;
          if (c.text && String(c.text).trim()) candidates.push({ nodeId: String(c.nodeId ?? ''), text: String(c.text) });
        }
      }
      const missing = Array.isArray(obj.missingNodes) ? obj.missingNodes.map(String) : [];
      if (!candidates.length) {
        showToast('没有可用的翻译候选：' + (missing.length ? '以下节点未返回有效译文：' + missing.join('、') : '请确认翻译节点可用'), 'error');
        return;
      }
      openCandidatesDialog(ctx, row, taskId, idxText, candidates, missing, returnFocus);
    } catch (e) {
      if (deps.activeCtx() === ctx && candidateAbort === ctrl) showToast(timedOut ? '翻译失败：请求超时，请重试' : '翻译失败：' + errorMessage(e), 'error');
    } finally {
      clearTimeout(timer);
      if (candidateAbort === ctrl) candidateAbort = null;
      if (button.isConnected) {
        button.disabled = false;
        button.textContent = originalText;
      }
    }
  }

  function bind(): void {
    if (dialogInitialized) return;
    dialogInitialized = true;
    const els = dialogEls();
    els.textarea?.addEventListener('input', () => {
      if (!editState) return;
      editState.currentText = els.textarea!.value;
      editState.dirty = editState.currentText !== editState.originalText;
      setEditError(null);
      if (els.save) els.save.disabled = editState.applying || !editState.currentText.trim();
      if (!editState.dirty) deps.scheduleRefresh(REFRESH_MS);
    });
    els.save?.addEventListener('click', () => {
      const st = editState;
      if (!st || st.mode !== 'edit' || st.applying) return;
      const text = st.currentText.trim();
      if (!text) {
        setEditError('译文不能为空');
        return;
      }
      if (text === st.originalText) {
        setEditError('译文未变化，未提交保存');
        return;
      }
      void applyEdit(st.ctx, st, text);
    });
    els.cancel?.addEventListener('click', () => closeEditDialog());
    els.box?.addEventListener('click', (event) => {
      const st = editState;
      if (!st) return;
      const target = event.target;
      if (target === els.box) {
        if (!st.applying) closeEditDialog();
        return;
      }
      if (!(target instanceof Element)) return;
      const btn = target.closest('button[data-candidate]') as HTMLButtonElement | null;
      if (!btn || !els.candidateBox?.contains(btn) || st.applying) return;
      const candidate = st.candidates[Number(btn.dataset.candidate)];
      if (!candidate) return;
      if (!confirm('采用翻译节点 ' + candidate.nodeId + ' 的候选译文并覆盖当前译文？')) return;
      void applyEdit(st.ctx, st, candidate.text, candidate.nodeId);
    });
    els.box?.addEventListener('keydown', (event) => {
      const st = editState;
      if (!st) return;
      if (event.key === 'Escape' && !st.applying) {
        event.preventDefault();
        closeEditDialog();
      }
      if (event.key === 'Tab' && els.box) {
        const focusables = Array.from(els.box.querySelectorAll('button:not([disabled]):not([hidden]), textarea:not([disabled]):not([hidden])')) as HTMLElement[];
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    });
  }

  function leave(): void {
    cancelCandidateLookup();
    closeEditDialog(true);
  }

  return {
    bind,
    openEdit: openEditDialog,
    openCandidates,
    close: closeEditDialog,
    isDirty: () => !!editState?.dirty,
    leave,
  };
}
