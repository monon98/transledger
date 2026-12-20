import { describe, it, expect } from 'vitest';
import { createFakeTaskImportHarness, fakeReply } from '../../helpers/test-app.js';
import { insertGlossaryRow } from '../../../src/infrastructure/storage/repositories/glossary.js';
import { upsertGlossaryTranslateJob } from '../../../src/infrastructure/storage/repositories/glossary-jobs.js';
import { registerGlossaryRoutes } from '../../../src/presentation/http/routes/glossary-routes.js';
import type { DatabaseSync } from 'node:sqlite';
import type { Storage } from '../../../src/infrastructure/storage/storage.js';
import type { TranslationNode } from '../../../src/domain/translation/node-port.js';

type RouteHandler = (req: any, reply: any) => any;
type ExtraDeps = { termTranslateTimeoutMs?: number; termTranslateMaxAttempts?: number };
type FakeResult = { ok: boolean; text?: string; error?: string };

function captureGlossaryApp(storage: Storage, adapters: Map<string, TranslationNode>, extra: ExtraDeps = {}): Map<string, RouteHandler> {
  const handlers = new Map<string, RouteHandler>();
  const app: any = {
    get(path: string, a: any, b?: any) { handlers.set('GET ' + path, typeof a === 'function' ? a : b); },
    post(path: string, a: any, b?: any) { handlers.set('POST ' + path, typeof a === 'function' ? a : b); },
    delete(path: string, a: any, b?: any) { handlers.set('DELETE ' + path, typeof a === 'function' ? a : b); },
  };
  registerGlossaryRoutes({
    app,
    storage,
    broadcast: () => {},
    runInTransaction: <T>(fn: () => T): T => fn(),
    yieldToLoop: async () => {},
    buildAdapters: () => adapters,
    ...extra,
  });
  return handlers;
}

function makeAdapter(id: string, translate: TranslationNode['translate']): TranslationNode {
  return { id, type: 'free', enabled: true, maxChars: 1000, adult: true, translate };
}

function buildFakeAdapters(answer: (nodeId: string, term: string) => FakeResult): Map<string, TranslationNode> {
  const map = new Map<string, TranslationNode>();
  for (const id of ['google-free', 'bing', 'google-internal']) {
    map.set(id, makeAdapter(id, async (req) => answer(id, req.text)));
  }
  return map;
}

function insertTerm(db: DatabaseSync, term: string, kind: 'keep' | 'fixed', target: string | null, taskId = ''): void {
  insertGlossaryRow(db, { term, kind, target, taskId, retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
}

function targetOf(db: DatabaseSync, term: string, taskId: string): string | null | undefined {
  const row = (taskId
    ? db.prepare('SELECT target FROM glossary WHERE term=? AND task_id=?').get(term, taskId)
    : db.prepare("SELECT target FROM glossary WHERE term=? AND (task_id IS NULL OR task_id='')").get(term)) as { target: string | null } | undefined;
  return row?.target;
}

describe('术语翻译作用域收口、超时重试与补译任务持久化', () => {
  it('translate-single 只读写当前作用域 fixed 行并写作用域审计', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      insertTerm(db, 'ScopeTerm', 'fixed', '任务A旧', 'task-a');
      insertTerm(db, 'ScopeTerm', 'fixed', '任务B旧', 'task-b');
      insertTerm(db, 'ScopeTerm', 'fixed', '全局旧', '');
      insertTerm(db, 'KeepTerm', 'keep', null, '');
      insertTerm(db, 'TaskOnly', 'fixed', '任务旧', 'task-a');
      insertTerm(db, 'MixedKeep', 'keep', null, 'task-a');
      insertTerm(db, 'MixedKeep', 'fixed', '任务B固定', 'task-b');
      const adapters = buildFakeAdapters(() => ({ ok: true, text: '新译' }));
      const handlers = captureGlossaryApp(h.storage, adapters);
      const single = handlers.get('POST /glossary/:term/translate-single')!;
      const call = (term: string, body: Record<string, unknown>) => single({ params: { term }, body }, fakeReply());

      const res = await call('ScopeTerm', { nodeId: 'bing', taskId: 'task-a' });
      expect(res).toMatchObject({ ok: true, translated: '新译', nodeId: 'bing', resolvedNodeId: 'bing', fallback: false });
      expect(targetOf(db, 'ScopeTerm', 'task-a')).toBe('新译');
      expect(targetOf(db, 'ScopeTerm', 'task-b')).toBe('任务B旧');
      expect(targetOf(db, 'ScopeTerm', '')).toBe('全局旧');
      const audit = db.prepare("SELECT task_id, meta FROM audit_log WHERE action='glossary.translate-single' AND target='ScopeTerm'").get() as { task_id: string; meta: string };
      expect(audit.task_id).toBe('task-a');
      const meta = JSON.parse(audit.meta) as Record<string, unknown>;
      expect(meta).toMatchObject({ scope: 'task-a', nodeId: 'bing', resolvedNodeId: 'bing', fallback: false });
      expect(meta.allFixedScopes).toBeUndefined();

      const keep = await call('KeepTerm', { nodeId: 'bing' });
      expect(keep).toMatchObject({ ok: false });
      expect(String(keep.error)).toContain('keep term');

      const mixed = await call('MixedKeep', { nodeId: 'bing', taskId: 'task-a' });
      expect(mixed).toMatchObject({ ok: false });
      expect(String(mixed.error)).toContain('keep term');

      expect(await call('TaskOnly', { nodeId: 'bing' })).toMatchObject({ ok: false, error: 'term not found in scope' });
      expect(await call('NoSuchTerm', { nodeId: 'bing', taskId: 'task-a' })).toMatchObject({ ok: false, error: 'term not found in scope' });

      const created = await call('BrandNew', { nodeId: 'bing' });
      expect(created).toMatchObject({ ok: true, translated: '新译' });
      expect(targetOf(db, 'BrandNew', '')).toBe('新译');

      const fallbackAdapters = new Map<string, TranslationNode>();
      fallbackAdapters.set('google-free', makeAdapter('google-free', async () => ({ ok: true, text: '回退译' })));
      const fbHandlers = captureGlossaryApp(h.storage, fallbackAdapters);
      const fb = await fbHandlers.get('POST /glossary/:term/translate-single')!({ params: { term: 'TaskOnly' }, body: { nodeId: 'missing-node', taskId: 'task-a' } }, fakeReply());
      expect(fb).toMatchObject({ ok: true, translated: '回退译', resolvedNodeId: 'google-free', fallback: true });
      expect(targetOf(db, 'TaskOnly', 'task-a')).toBe('回退译');
    } finally {
      h.cleanup();
    }
  });

  it('节点调用带超时与有限重试，无效译文不重试', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const calls: Record<string, Record<string, number>> = {};
      const adapters = new Map<string, TranslationNode>();
      for (const id of ['google-free', 'bing', 'google-internal']) {
        adapters.set(id, makeAdapter(id, async (req) => {
          const term = req.text;
          calls[term] ??= {};
          calls[term][id] = (calls[term][id] ?? 0) + 1;
          if (term === 'HangTerm') {
            if (id === 'google-internal') return { ok: true, text: '超时译' };
            return await new Promise<never>(() => {});
          }
          if (term === 'RetryTerm') {
            if (id === 'google-free' && calls[term][id] === 1) return { ok: false, error: 'flaky' };
            return id === 'google-free' ? { ok: true, text: '重试译' } : { ok: false, error: 'down' };
          }
          if (term === 'InvalidTerm') return { ok: true, text: term };
          return { ok: true, text: '普通译' };
        }));
      }
      const handlers = captureGlossaryApp(h.storage, adapters, { termTranslateTimeoutMs: 30, termTranslateMaxAttempts: 2 });
      const postTerm = handlers.get('POST /glossary/:term')!;
      const addFixed = (term: string) => postTerm({ params: { term }, body: { kind: 'fixed', target: null, source: 'manual', confirmLowFrequency: true } }, fakeReply());

      const t0 = Date.now();
      const hang = await addFixed('HangTerm');
      const elapsed = Date.now() - t0;
      expect(hang).toMatchObject({ ok: true, translated: '超时译', autoTranslated: true });
      expect(hang.sampled).toBe(1);
      expect(elapsed).toBeLessThan(1000);
      expect(calls.HangTerm.bing).toBe(2);
      expect(calls.HangTerm['google-internal']).toBe(1);

      const retry = await addFixed('RetryTerm');
      expect(retry).toMatchObject({ ok: true, translated: '重试译', autoTranslated: true });
      expect(calls.RetryTerm['google-free']).toBe(2);
      expect(calls.RetryTerm.bing).toBe(2);

      const invalid = await addFixed('InvalidTerm');
      expect(invalid).toMatchObject({ ok: true, pendingTranslation: true });
      expect(calls.InvalidTerm['google-free']).toBe(1);
      expect(calls.InvalidTerm.bing).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('节点失败时默认最多尝试 5 次（含首次）', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const calls: Record<string, number> = {};
      const adapters = new Map<string, TranslationNode>();
      for (const id of ['google-free', 'bing', 'google-internal']) {
        adapters.set(id, makeAdapter(id, async (req) => {
          const key = `${req.text}:${id}`;
          calls[key] = (calls[key] ?? 0) + 1;
          if (id === 'google-free') {
            return calls[key]! >= 5
              ? { ok: true, text: '第五次译' }
              : { ok: false, error: 'flaky' };
          }
          return { ok: false, error: 'down' };
        }));
      }
      const handlers = captureGlossaryApp(h.storage, adapters);
      const postTerm = handlers.get('POST /glossary/:term')!;
      const res = await postTerm(
        { params: { term: 'FiveAttemptTerm' }, body: { kind: 'fixed', target: null, source: 'manual', confirmLowFrequency: true } },
        fakeReply(),
      );
      expect(res).toMatchObject({ ok: true, translated: '第五次译', autoTranslated: true });
      expect(calls['FiveAttemptTerm:google-free']).toBe(5);
      expect(calls['FiveAttemptTerm:bing']).toBe(5);
      expect(calls['FiveAttemptTerm:google-internal']).toBe(5);
    } finally {
      h.cleanup();
    }
  });

  it('补译任务持久化、重启中断标记与取消', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      insertTerm(db, 'P1', 'fixed', '');
      insertTerm(db, 'P2', 'fixed', '');
      const fastAdapters = buildFakeAdapters((_id, term) => ({ ok: true, text: '译-' + term }));
      const handlers = captureGlossaryApp(h.storage, fastAdapters);
      const start = await handlers.get('POST /glossary/translate-pending')!({ body: { scope: 'global' } }, fakeReply());
      expect(start.ok).toBe(true);
      expect(start.total).toBe(2);
      let job: any = null;
      for (let i = 0; i < 100; i++) {
        const res = await handlers.get('GET /glossary/translate-jobs/:jobId')!({ params: { jobId: start.jobId } }, fakeReply());
        job = res.job;
        if (job.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(job.status).toBe('done');
      expect(job.processed).toBe(2);
      const row = db.prepare('SELECT * FROM glossary_translate_jobs WHERE id=?').get(start.jobId) as Record<string, unknown>;
      expect(row).toMatchObject({ status: 'done', total: 2, processed: 2, ok_count: 2, fail_count: 0 });

      // 重新注册路由模拟重启：已结束任务可从 DB 查询
      const restarted = captureGlossaryApp(h.storage, fastAdapters);
      const hist = await restarted.get('GET /glossary/translate-jobs/:jobId')!({ params: { jobId: start.jobId } }, fakeReply());
      expect(hist.ok).toBe(true);
      expect(hist.job).toMatchObject({ status: 'done', processed: 2, okCount: 2 });

      // 遗留 running 任务在注册时标记为 failed
      upsertGlossaryTranslateJob(db, {
        id: 'term-zombie', scope: 'global', status: 'running', total: 1, processed: 0, ok_count: 0, fail_count: 0, reset_count: 0, skipped_manual: 0,
        started_at: Date.now(), finished_at: null, current_term: 'Z', error: null, failures: '[]', cancel_requested: 0, updated_at: Date.now(),
      });
      const restarted2 = captureGlossaryApp(h.storage, fastAdapters);
      const zombie = await restarted2.get('GET /glossary/translate-jobs/:jobId')!({ params: { jobId: 'term-zombie' } }, fakeReply());
      expect(zombie.ok).toBe(true);
      expect(zombie.job).toMatchObject({ status: 'failed', error: '服务重启中断' });
      const zombieRow = db.prepare('SELECT status, error FROM glossary_translate_jobs WHERE id=?').get('term-zombie') as Record<string, unknown>;
      expect(zombieRow).toMatchObject({ status: 'failed', error: '服务重启中断' });

      // 取消运行中任务：当前词结束后不再继续，已成功处理的条目保留
      insertTerm(db, 'C1', 'fixed', '');
      insertTerm(db, 'C2', 'fixed', '');
      const resolvers: Array<() => void> = [];
      const slowAdapters = new Map<string, TranslationNode>();
      for (const id of ['google-free', 'bing', 'google-internal']) {
        slowAdapters.set(id, makeAdapter(id, async (req) => {
          await new Promise<void>((resolve) => { resolvers.push(resolve); });
          return { ok: true, text: '慢译-' + req.text };
        }));
      }
      const cancelHandlers = captureGlossaryApp(h.storage, slowAdapters);
      const cstart = await cancelHandlers.get('POST /glossary/translate-pending')!({ body: { scope: 'global' } }, fakeReply());
      expect(cstart.ok).toBe(true);
      expect(cstart.jobId).toBeTruthy();
      for (let i = 0; i < 100 && resolvers.length < 3; i++) await new Promise((r) => setTimeout(r, 5));
      expect(resolvers.length).toBeGreaterThanOrEqual(3);
      const cancel = await cancelHandlers.get('POST /glossary/translate-jobs/:jobId/cancel')!({ params: { jobId: cstart.jobId } }, fakeReply());
      expect(cancel.ok).toBe(true);
      const cancelRow = db.prepare('SELECT cancel_requested FROM glossary_translate_jobs WHERE id=?').get(cstart.jobId) as Record<string, unknown>;
      expect(cancelRow.cancel_requested).toBe(1);
      for (const r of resolvers) r();
      let cjob: any = null;
      for (let i = 0; i < 100; i++) {
        const res = await cancelHandlers.get('GET /glossary/translate-jobs/:jobId')!({ params: { jobId: cstart.jobId } }, fakeReply());
        cjob = res.job;
        if (cjob.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(cjob.status).toBe('cancelled');
      expect(cjob.processed).toBe(0);
      expect(cjob.okCount).toBe(0);
      expect(targetOf(db, 'C1', '')).toBe('');
      expect(targetOf(db, 'C2', '')).toBe('');
      const crow = db.prepare('SELECT status, cancel_requested FROM glossary_translate_jobs WHERE id=?').get(cstart.jobId) as Record<string, unknown>;
      expect(crow).toMatchObject({ status: 'cancelled', cancel_requested: 1 });
    } finally {
      h.cleanup();
    }
  });

  it('translate-all 跳过人工译文术语，并把联动重置跳过的人工台账数累计到任务', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      insertGlossaryRow(db, { term: 'JobTermA', kind: 'fixed', target: '旧A', taskId: '', retranslate: 0, count: 10, createdAt: 1, source: 'extracted', targetSource: 'auto' });
      insertGlossaryRow(db, { term: 'JobTermB', kind: 'fixed', target: '旧B', taskId: '', retranslate: 0, count: 10, createdAt: 1, source: 'extracted', targetSource: 'auto' });
      insertGlossaryRow(db, { term: 'SkippedTerm', kind: 'fixed', target: '人工译', taskId: '', retranslate: 0, count: 10, createdAt: 1, source: 'manual', targetSource: 'manual' });
      const now = Date.now();
      const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, state_reason, created_at) VALUES (?,?,?,?,?,?,?,?,?)');
      ins.run('JT', 1, 'h1', 'JobTermA here', '旧A人工', 'manual', 'translated', null, now);
      ins.run('JT', 2, 'h2', 'JobTermA here', '旧A自动', 'free', 'translated', null, now);
      ins.run('JT', 3, 'h3', 'JobTermB here', '旧B自动', 'free', 'translated', null, now);
      const adapters = buildFakeAdapters(() => ({ ok: true, text: '新译' }));
      const handlers = captureGlossaryApp(h.storage, adapters);

      const start = await handlers.get('POST /glossary/translate-all')!({ body: { scope: 'global' } }, fakeReply());
      expect(start).toMatchObject({ ok: true, total: 2, skippedManual: 1 });
      expect(start.jobId).toBeTruthy();
      let job: any = null;
      for (let i = 0; i < 100; i++) {
        const res = await handlers.get('GET /glossary/translate-jobs/:jobId')!({ params: { jobId: start.jobId } }, fakeReply());
        job = res.job;
        if (job.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(job).toMatchObject({ status: 'done', okCount: 2, reset: 2, skippedManual: 1 });
      expect(targetOf(db, 'SkippedTerm', '')).toBe('人工译');
      expect(targetOf(db, 'JobTermA', '')).toBe('新译');
      expect(db.prepare("SELECT state FROM ledger WHERE task_id='JT' AND idx=1").get()).toEqual({ state: 'translated' });
      expect(db.prepare("SELECT state FROM ledger WHERE task_id='JT' AND idx=2").get()).toEqual({ state: 'needs_retranslate' });
      expect(db.prepare("SELECT state FROM ledger WHERE task_id='JT' AND idx=3").get()).toEqual({ state: 'needs_retranslate' });
    } finally {
      h.cleanup();
    }
  });

  it('候选选择凭一次性令牌直接应用首次候选，不再重新调用翻译节点', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      insertTerm(db, 'TokenTerm', 'fixed', '旧译', 'task-a');
      let calls = 0;
      const adapters = buildFakeAdapters((id) => {
        calls++;
        return { ok: true, text: `${id}的候选` };
      });
      const handlers = captureGlossaryApp(h.storage, adapters);
      const single = handlers.get('POST /glossary/:term/translate-single')!;
      const call = (body: Record<string, unknown>, term = 'TokenTerm') => single({ params: { term }, body }, fakeReply());

      const sampled = await call({ taskId: 'task-a' });
      expect(sampled).toMatchObject({ ok: true, needsSelection: true });
      expect(typeof sampled.selectionToken).toBe('string');
      expect(sampled.selectionExpiresAt).toBeGreaterThan(Date.now());
      expect(sampled.candidates.length).toBeGreaterThan(1);
      const picked = sampled.candidates[0] as { nodeId: string; translated: string };
      const callsBeforeApply = calls;
      const applied = await call({ nodeId: picked.nodeId, selectionToken: sampled.selectionToken, taskId: 'task-a' });
      expect(applied).toMatchObject({ ok: true, translated: picked.translated, nodeId: picked.nodeId, fallback: false });
      expect(calls).toBe(callsBeforeApply);
      expect(targetOf(db, 'TokenTerm', 'task-a')).toBe(picked.translated);

      const replayed = await call({ nodeId: picked.nodeId, selectionToken: sampled.selectionToken, taskId: 'task-a' });
      expect(replayed).toMatchObject({ ok: false });
      expect(String(replayed.error)).toContain('已失效');
      expect(calls).toBe(callsBeforeApply);
    } finally {
      h.cleanup();
    }
  });

  it('同范围批量任务运行中拒绝单条翻译并返回任务 ID', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      insertTerm(db, 'BusyStep', 'fixed', '', 'task-a');
      insertTerm(db, 'SingleTerm', 'fixed', '旧译', 'task-a');
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const adapters = new Map<string, TranslationNode>();
      adapters.set('gate-node', makeAdapter('gate-node', async () => {
        await gate;
        return { ok: true, text: '批量译' };
      }));
      const handlers = captureGlossaryApp(h.storage, adapters);
      const start = await handlers.get('POST /glossary/translate-pending')!({ body: { taskId: 'task-a' } }, fakeReply());
      expect(start.ok).toBe(true);
      expect(start.jobId).toBeTruthy();

      const blocked = await handlers.get('POST /glossary/:term/translate-single')!({ params: { term: 'SingleTerm' }, body: { nodeId: 'gate-node', taskId: 'task-a' } }, fakeReply());
      expect(blocked).toMatchObject({ ok: false, busy: true, jobId: start.jobId });
      expect(String(blocked.error)).toContain('批量翻译');
      release();
      let status = 'running';
      for (let i = 0; i < 100 && status === 'running'; i++) {
        const res = await handlers.get('GET /glossary/translate-jobs/:jobId')!({ params: { jobId: start.jobId } }, fakeReply());
        status = String(res.job?.status ?? '');
        if (status === 'running') await new Promise((r) => setTimeout(r, 10));
      }
      expect(status).toBe('done');
      expect(targetOf(db, 'SingleTerm', 'task-a')).toBe('旧译');
    } finally {
      h.cleanup();
    }
  });
});
