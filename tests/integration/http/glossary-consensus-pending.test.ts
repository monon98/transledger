import { describe, it, expect } from 'vitest';
import { createFakeTaskImportHarness, fakeReply } from '../../helpers/test-app.js';
import { insertGlossaryRow } from '../../../src/infrastructure/storage/repositories/glossary.js';
import { insertImportingTask } from '../../../src/infrastructure/storage/repositories/tasks.js';
import { registerGlossaryRoutes } from '../../../src/presentation/http/routes/glossary-routes.js';
import type { Storage } from '../../../src/infrastructure/storage/storage.js';
import type { TranslationNode } from '../../../src/domain/translation/node-port.js';

type RouteHandler = (req: any, reply: any) => any;

function captureGlossaryApp(storage: Storage, adapters: Map<string, TranslationNode>): Map<string, RouteHandler> {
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
  });
  return handlers;
}

function buildFakeAdapters(answer: (nodeId: string, term: string) => { ok: boolean; text?: string; error?: string }): Map<string, TranslationNode> {
  const map = new Map<string, TranslationNode>();
  for (const id of ['google-free', 'bing', 'google-internal']) {
    map.set(id, {
      id,
      type: 'free',
      enabled: true,
      maxChars: 1000,
      adult: true,
      translate: async (req) => answer(id, req.text),
    });
  }
  return map;
}

describe('术语批量补译队列、空 fixed 自动补译与多节点优选', () => {
  it('POST /glossary/translate-pending 异步补译空 fixed 并按多数票落库，失败项保留待补译', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      for (const term of ['Alpha', 'Beta', 'Gamma']) {
        insertGlossaryRow(db, { term, kind: 'fixed', target: '', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      }
      insertGlossaryRow(db, { term: 'Delta', kind: 'keep', target: '', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      const adapters = buildFakeAdapters((node, term) => {
        if (term === 'Alpha') return node === 'bing' ? { ok: true, text: '阿尔法B' } : { ok: true, text: '阿尔法A' };
        if (term === 'Beta') return node === 'google-internal' ? { ok: false, error: 'down' } : { ok: true, text: '贝塔' };
        if (term === 'Gamma') return { ok: false, error: 'down' };
        if (term === 'Epsilon') return node === 'google-internal' ? { ok: true, text: '艾普西隆2' } : { ok: true, text: '艾普西隆' };
        if (term === 'Eta') return node === 'google-internal' ? { ok: true, text: '伊塔2' } : { ok: true, text: '伊塔' };
        return { ok: true, text: '译-' + term };
      });
      const handlers = captureGlossaryApp(h.storage, adapters);

      const start = await handlers.get('POST /glossary/translate-pending')!({ body: { scope: 'global' } }, fakeReply());
      expect(start.ok).toBe(true);
      expect(start.total).toBe(3);
      expect(start.jobId).toBeTruthy();

      let job: any = null;
      for (let i = 0; i < 100; i++) {
        const res = await handlers.get('GET /glossary/translate-jobs/:jobId')!({ params: { jobId: start.jobId } }, fakeReply());
        expect(res.ok).toBe(true);
        job = res.job;
        if (job.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(job.status).toBe('done');
      expect(job.total).toBe(3);
      expect(job.processed).toBe(3);
      expect(job.okCount).toBe(2);
      expect(job.failCount).toBe(1);
      expect(job.failures[0].term).toBe('Gamma');

      const rows = db.prepare("SELECT term, target FROM glossary WHERE task_id=''").all() as Array<{ term: string; target: string | null }>;
      const byTerm = Object.fromEntries(rows.map((r) => [r.term, r.target]));
      expect(byTerm.Alpha).toBe('阿尔法A');
      expect(byTerm.Beta).toBe('贝塔');
      expect(String(byTerm.Gamma ?? '')).toBe('');
      expect(String(byTerm.Delta ?? '')).toBe('');

      // 空 fixed 新增时保存即自动补译：2/3 同译文胜出并返回票数
      const saved = await handlers.get('POST /glossary/:term')!({ params: { term: 'Epsilon' }, body: { kind: 'fixed', target: null, source: 'manual', confirmLowFrequency: true } }, fakeReply());
      expect(saved.ok).toBe(true);
      expect(saved.translated).toBe('艾普西隆');
      expect(saved.votes).toBe(2);
      expect(saved.sampled).toBe(3);
      const epsRow = db.prepare("SELECT target FROM glossary WHERE term='Epsilon' AND task_id=''").get() as { target: string } | undefined;
      expect(epsRow?.target).toBe('艾普西隆');

      // translate-single 未指定节点：最多 3 节点聚合，返回带票候选与推荐
      const single = await handlers.get('POST /glossary/:term/translate-single')!({ params: { term: 'Eta' }, body: {} }, fakeReply());
      expect(single.ok).toBe(true);
      expect(single.needsSelection).toBe(true);
      expect(single.recommended).toBe('伊塔');
      expect(single.votes).toBe(2);
      expect(single.candidates[0]).toMatchObject({ translated: '伊塔', votes: 2 });
    } finally {
      h.cleanup();
    }
  });

  it('translate-single 同一作用域+术语并发请求单飞，完成后释放', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      insertGlossaryRow(db, { term: 'GateTerm', kind: 'fixed', target: '旧译', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let calls = 0;
      const adapters = new Map<string, TranslationNode>();
      adapters.set('node-a', {
        id: 'node-a',
        type: 'free',
        enabled: true,
        maxChars: 1000,
        adult: true,
        translate: async () => {
          calls++;
          await gate;
          return { ok: true, text: '闸门译' };
        },
      });
      const handlers = captureGlossaryApp(h.storage, adapters);
      const single = handlers.get('POST /glossary/:term/translate-single')!;
      const req = () => ({ params: { term: 'GateTerm' }, body: { nodeId: 'node-a' } });

      const firstPromise = single(req(), fakeReply());
      for (let i = 0; i < 100 && calls === 0; i++) await new Promise((r) => setTimeout(r, 2));
      expect(calls).toBe(1);

      const second = await single(req(), fakeReply());
      expect(second).toMatchObject({ ok: false, busy: true, error: '该术语正在翻译中，请稍后再试' });
      expect(calls).toBe(1);

      release();
      const first = await firstPromise;
      expect(first).toMatchObject({ ok: true, translated: '闸门译', nodeId: 'node-a' });

      const third = await single(req(), fakeReply());
      expect(third).toMatchObject({ ok: true, translated: '闸门译' });
      expect(calls).toBe(2);
    } finally {
      h.cleanup();
    }
  });

  it('translate-single 返回尝试节点与失败明细，单候选时能区分节点失败与一致共识', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const adapters = buildFakeAdapters((node, term) => {
        if (term === 'Partial') {
          if (node === 'bing') return { ok: true, text: '部分' };
          return { ok: false, error: 'HTTP 429' };
        }
        return { ok: true, text: '译-' + term };
      });
      const handlers = captureGlossaryApp(h.storage, adapters);
      const res = await handlers.get('POST /glossary/:term/translate-single')!({ params: { term: 'Partial' }, body: {} }, fakeReply());
      expect(res.ok).toBe(true);
      expect(res.candidates).toEqual([{ nodeId: 'bing', translated: '部分', votes: 1 }]);
      expect(res.sampled).toBe(1);
      expect(res.attempted).toHaveLength(3);
      expect(res.attempted).toContain('bing');
      expect(res.errors).toHaveLength(2);
      expect(res.errors.join(' | ')).toContain('HTTP 429');
    } finally {
      h.cleanup();
    }
  });
});

describe('术语待补译筛选与冲突检测路由', () => {
  it('GET /glossary?pending=1 仅返回空 fixed；GET /glossary/conflicts 返回大小写变体提醒', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      insertGlossaryRow(db, { term: 'FixedEmpty', kind: 'fixed', target: '', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: 'Keep0', kind: 'keep', target: '', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: 'Filled', kind: 'fixed', target: '已填', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: 'Riley', kind: 'fixed', target: '莱利', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: 'riley', kind: 'fixed', target: '蕾莉', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });

      const glossaryHandler = h.handlers.get('GET /glossary');
      const pending = await glossaryHandler({ query: { scope: 'global', kind: 'all', pending: '1', page: '1', pageSize: '50' } }, fakeReply());
      expect(pending.total).toBe(1);
      expect(pending.rows.map((r: any) => r.term)).toEqual(['FixedEmpty']);

      const all = await glossaryHandler({ query: { scope: 'global', kind: 'all', page: '1', pageSize: '50' } }, fakeReply());
      expect(all.total).toBe(5);

      const conflictHandler = h.handlers.get('GET /glossary/conflicts');
      const cres = await conflictHandler({ query: { scope: 'global' } }, fakeReply());
      expect(cres.ok).toBe(true);
      expect(cres.conflicts.some((c: any) => c.type === 'case' && c.terms.includes('Riley') && c.terms.includes('riley'))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('GET /glossary?targetSource= 筛选译文来源并排除空译文；全部/任务范围均生效', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      insertImportingTask(db, { id: 'task-a', profile: 'default', name: 'task-a', now: 1 });
      insertGlossaryRow(db, { term: 'ManualFilled', kind: 'fixed', target: '人工译', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual', targetSource: 'manual', reviewedAt: 10 });
      insertGlossaryRow(db, { term: 'AutoFilled', kind: 'fixed', target: '自动译', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'extracted', targetSource: 'auto' });
      insertGlossaryRow(db, { term: 'DefaultAuto', kind: 'fixed', target: '默认自动', taskId: 'task-a', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: 'ManualEmpty', kind: 'fixed', target: '', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual', targetSource: 'manual' });
      insertGlossaryRow(db, { term: 'AutoEmpty', kind: 'fixed', target: '', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'extracted', targetSource: 'auto' });
      const handler = h.handlers.get('GET /glossary');

      const manual = await handler({ query: { scope: 'global', kind: 'all', targetSource: 'manual', page: '1', pageSize: '50' } }, fakeReply());
      expect(manual.total).toBe(1);
      expect(manual.rows.map((r: any) => r.term)).toEqual(['ManualFilled']);

      const auto = await handler({ query: { scope: 'all', kind: 'all', targetSource: 'auto', page: '1', pageSize: '50' } }, fakeReply());
      expect(auto.total).toBe(2);
      expect(auto.rows.map((r: any) => r.term).sort()).toEqual(['AutoFilled', 'DefaultAuto']);

      const all = await handler({ query: { scope: 'all', kind: 'all', page: '1', pageSize: '50' } }, fakeReply());
      expect(all.total).toBe(5);

      const taskAuto = await handler({ query: { scope: 'task-a', kind: 'all', targetSource: 'auto', page: '1', pageSize: '50' } }, fakeReply());
      expect(taskAuto.total).toBe(1);
      expect(taskAuto.rows.map((r: any) => r.term)).toEqual(['DefaultAuto']);
      const taskManual = await handler({ query: { scope: 'task-a', kind: 'all', targetSource: 'manual', page: '1', pageSize: '50' } }, fakeReply());
      expect(taskManual.total).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});

describe('术语管理关键词搜索过滤', () => {
  it('GET /glossary?q= 按术语或译文过滤（大小写不敏感、LIKE 元字符按字面量），可与范围/类型/待补译/分页组合', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      insertGlossaryRow(db, { term: 'Alpha', kind: 'fixed', target: '阿尔法', taskId: '', retranslate: 0, count: 3, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: 'alphabet', kind: 'keep', target: '', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'extracted' });
      insertGlossaryRow(db, { term: 'Beta', kind: 'fixed', target: '', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: '100%_done', kind: 'fixed', target: '百分百', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: 'Scoped', kind: 'fixed', target: '范围译文', taskId: 'task-a', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      const handler = h.handlers.get('GET /glossary');

      const byTerm = await handler({ query: { scope: 'global', kind: 'all', q: 'ALP', page: '1', pageSize: '50' } }, fakeReply());
      expect(byTerm.total).toBe(2);
      expect(byTerm.rows.map((r: any) => r.term).sort()).toEqual(['Alpha', 'alphabet']);

      const byTarget = await handler({ query: { scope: 'global', kind: 'all', q: '阿尔', page: '1', pageSize: '50' } }, fakeReply());
      expect(byTarget.total).toBe(1);
      expect(byTarget.rows[0].term).toBe('Alpha');

      // % 与 _ 按字面量匹配，不能退化成通配符
      const literalPercent = await handler({ query: { scope: 'global', kind: 'all', q: '%', page: '1', pageSize: '50' } }, fakeReply());
      expect(literalPercent.total).toBe(1);
      expect(literalPercent.rows[0].term).toBe('100%_done');
      const literalUnderscore = await handler({ query: { scope: 'global', kind: 'all', q: '_', page: '1', pageSize: '50' } }, fakeReply());
      expect(literalUnderscore.total).toBe(1);
      expect(literalUnderscore.rows[0].term).toBe('100%_done');

      const pendingWithKeyword = await handler({ query: { scope: 'global', kind: 'all', pending: '1', q: 'Beta', page: '1', pageSize: '50' } }, fakeReply());
      expect(pendingWithKeyword.total).toBe(1);
      expect(pendingWithKeyword.rows[0].term).toBe('Beta');
      const filledFixedNotPending = await handler({ query: { scope: 'global', kind: 'all', pending: '1', q: 'Alpha', page: '1', pageSize: '50' } }, fakeReply());
      expect(filledFixedNotPending.total).toBe(0);

      const taskScoped = await handler({ query: { scope: 'task-a', kind: 'all', q: '范围', page: '1', pageSize: '50' } }, fakeReply());
      expect(taskScoped.total).toBe(1);
      expect(taskScoped.rows[0].term).toBe('Scoped');
      const isolated = await handler({ query: { scope: 'global', kind: 'all', q: 'Scoped', page: '1', pageSize: '50' } }, fakeReply());
      expect(isolated.total).toBe(0);

      const blankKeyword = await handler({ query: { scope: 'global', kind: 'all', q: '   ', page: '1', pageSize: '50' } }, fakeReply());
      expect(blankKeyword.total).toBe(4);

      const dedupScope = await handler({ query: { scope: 'all', kind: 'all', q: '阿尔', page: '1', pageSize: '50' } }, fakeReply());
      expect(dedupScope.total).toBe(1);
      expect(dedupScope.rows[0].term).toBe('Alpha');
    } finally {
      h.cleanup();
    }
  });
});

describe('任务级术语不自动提升为全局', () => {
  it('任务级新增、空 fixed 自动补译与批量补译均不创建全局行', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      // 同一术语已存在于两个任务，模拟原先会触发自动提升的条件
      insertGlossaryRow(db, { term: 'Shared', kind: 'keep', target: '', taskId: 'task-a', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: 'Shared', kind: 'fixed', target: '共享', taskId: 'task-b', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: 'TaskEmpty', kind: 'fixed', target: '', taskId: 'task-a', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      const adapters = buildFakeAdapters(() => ({ ok: true, text: '任务译文' }));
      const handlers = captureGlossaryApp(h.storage, adapters);
      const globalCount = (term: string) => Number((db.prepare("SELECT COUNT(*) c FROM glossary WHERE term=? AND (task_id IS NULL OR task_id='')").get(term) as { c: number }).c);

      // 任务级新增空 fixed：自动补译只回填任务行，不提升全局行
      const added = await handlers.get('POST /glossary/:term')!({ params: { term: 'TaskOnly' }, body: { kind: 'fixed', target: null, taskId: 'task-a', source: 'manual', confirmLowFrequency: true } }, fakeReply());
      expect(added.ok).toBe(true);
      expect(added.translated).toBe('任务译文');
      expect(globalCount('TaskOnly')).toBe(0);

      // 即使同名术语已分布在多个任务，任务级保存该术语也不产生全局行
      const shared = await handlers.get('POST /glossary/:term')!({ params: { term: 'Shared' }, body: { kind: 'fixed', target: null, taskId: 'task-c', source: 'manual', confirmLowFrequency: true } }, fakeReply());
      expect(shared.ok).toBe(true);
      expect(globalCount('Shared')).toBe(0);

      // 任务级批量补译同样不提升全局行
      const start = await handlers.get('POST /glossary/translate-pending')!({ body: { scope: 'task-a' } }, fakeReply());
      expect(start.ok).toBe(true);
      expect(start.total).toBe(1);
      for (let i = 0; i < 100; i++) {
        const res = await handlers.get('GET /glossary/translate-jobs/:jobId')!({ params: { jobId: start.jobId } }, fakeReply());
        if (res.job.status !== 'running') {
          expect(res.job.status).toBe('done');
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      const taskEmpty = db.prepare("SELECT target FROM glossary WHERE term='TaskEmpty' AND task_id='task-a'").get() as { target: string } | undefined;
      expect(taskEmpty?.target).toBe('任务译文');
      expect(globalCount('TaskEmpty')).toBe(0);
      expect(globalCount('Shared')).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});

describe('术语一键翻译异步进度', () => {
  it('POST /glossary/translate-all 异步执行、轮询进度并仅处理当前作用域 fixed', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      insertGlossaryRow(db, { term: 'GlobalGood', kind: 'fixed', target: '旧全局', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: 'GlobalBad', kind: 'fixed', target: '', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: 'GlobalKeep', kind: 'keep', target: '', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      insertGlossaryRow(db, { term: 'TaskFixed', kind: 'fixed', target: '旧任务', taskId: 'task-a', retranslate: 0, count: 1, createdAt: 1, source: 'manual' });
      const seen: string[] = [];
      const adapters = buildFakeAdapters((_node, term) => {
        seen.push(term);
        if (term === 'GlobalGood') return { ok: true, text: '全局好译' };
        if (term === 'GlobalBad') return { ok: false, error: 'down' };
        return { ok: true, text: '任务新译' };
      });
      const handlers = captureGlossaryApp(h.storage, adapters);
      const targetOf = (term: string, taskId: string) => {
        const rows = db.prepare('SELECT term, task_id, target FROM glossary').all() as Array<{ term: string; task_id: string; target: string | null }>;
        return rows.find((r) => r.term === term && r.task_id === taskId)?.target ?? null;
      };

      const start = await handlers.get('POST /glossary/translate-all')!({ body: { taskId: null } }, fakeReply());
      expect(start.ok).toBe(true);
      expect(start.jobId).toMatch(/^term-all-/);
      expect(start.total).toBe(2);
      expect(start.job.processed).toBe(0);
      let job: any = null;
      for (let i = 0; i < 100; i++) {
        const res = await handlers.get('GET /glossary/translate-jobs/:jobId')!({ params: { jobId: start.jobId } }, fakeReply());
        expect(res.ok).toBe(true);
        job = res.job;
        if (job.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(job.status).toBe('done');
      expect(job.total).toBe(2);
      expect(job.processed).toBe(2);
      expect(job.okCount).toBe(1);
      expect(job.failCount).toBe(1);
      expect(job.failures[0]).toMatchObject({ term: 'GlobalBad', scope: 'global' });
      expect(seen).not.toContain('GlobalKeep');
      expect(seen).not.toContain('TaskFixed');
      expect(targetOf('GlobalGood', '')).toBe('全局好译');
      expect(targetOf('GlobalBad', '')).toBe('');
      expect(targetOf('TaskFixed', 'task-a')).toBe('旧任务');

      // 任务作用域：只处理该任务 fixed，不触碰全局行
      seen.length = 0;
      const taskStart = await handlers.get('POST /glossary/translate-all')!({ body: { taskId: 'task-a' } }, fakeReply());
      expect(taskStart.ok).toBe(true);
      expect(taskStart.jobId).toMatch(/^term-all-/);
      expect(taskStart.total).toBe(1);
      let tjob: any = null;
      for (let i = 0; i < 100; i++) {
        const res = await handlers.get('GET /glossary/translate-jobs/:jobId')!({ params: { jobId: taskStart.jobId } }, fakeReply());
        tjob = res.job;
        if (tjob.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(tjob.status).toBe('done');
      expect(tjob.processed).toBe(1);
      expect(targetOf('TaskFixed', 'task-a')).toBe('任务新译');
      expect(targetOf('GlobalGood', '')).toBe('全局好译');
      expect(seen).toContain('TaskFixed');
      expect(seen).not.toContain('GlobalGood');
    } finally {
      h.cleanup();
    }
  });
});

describe('人工译文保护与来源可追溯', () => {
  it('translate-all 默认跳过 manual 译文，显式 overwriteManual 才覆盖', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      insertGlossaryRow(db, { term: 'ManualTerm', kind: 'fixed', target: '人工译', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'manual', targetSource: 'manual', targetNodeId: 'bing', reviewedAt: 1 });
      insertGlossaryRow(db, { term: 'AutoTerm', kind: 'fixed', target: '旧自动', taskId: '', retranslate: 0, count: 1, createdAt: 1, source: 'extracted' });
      const seen: string[] = [];
      const adapters = buildFakeAdapters((_node, term) => {
        seen.push(term);
        return { ok: true, text: term === 'ManualTerm' ? '人工新译' : '自动新译' };
      });
      const handlers = captureGlossaryApp(h.storage, adapters);
      const waitDone = async (jobId: string) => {
        for (let i = 0; i < 100; i++) {
          const res = await handlers.get('GET /glossary/translate-jobs/:jobId')!({ params: { jobId } }, fakeReply());
          if (res.job.status !== 'running') return res.job;
          await new Promise((r) => setTimeout(r, 15));
        }
        return null;
      };

      const first = await handlers.get('POST /glossary/translate-all')!({ body: { taskId: null } }, fakeReply());
      expect(first).toMatchObject({ ok: true, total: 1, skippedManual: 1 });
      const firstJob = await waitDone(first.jobId);
      expect(firstJob).toMatchObject({ status: 'done', okCount: 1 });
      expect(seen).not.toContain('ManualTerm');
      expect(db.prepare("SELECT target, target_source, target_node_id FROM glossary WHERE term='ManualTerm'").get()).toMatchObject({ target: '人工译', target_source: 'manual', target_node_id: 'bing' });
      expect(db.prepare("SELECT target, target_source, target_node_id FROM glossary WHERE term='AutoTerm'").get()).toMatchObject({ target: '自动新译', target_source: 'auto' });

      seen.length = 0;
      const second = await handlers.get('POST /glossary/translate-all')!({ body: { taskId: null, overwriteManual: true } }, fakeReply());
      expect(second).toMatchObject({ ok: true, total: 2, skippedManual: 0 });
      const secondJob = await waitDone(second.jobId);
      expect(secondJob).toMatchObject({ status: 'done', okCount: 2 });
      expect(seen).toContain('ManualTerm');
      expect(db.prepare("SELECT target, target_source FROM glossary WHERE term='ManualTerm'").get()).toMatchObject({ target: '人工新译', target_source: 'auto' });
    } finally {
      h.cleanup();
    }
  });

  it('空 fixed 自动补译标记 auto/真实节点，显式人工译文标记 manual', async () => {
    const h = createFakeTaskImportHarness();
    try {
      const db = h.storage.db;
      const adapters = buildFakeAdapters((_node, term) => ({ ok: true, text: term === 'EmptyTerm' ? '空位译' : '其他译' }));
      const handlers = captureGlossaryApp(h.storage, adapters);
      const autoSaved = await handlers.get('POST /glossary/:term')!({ params: { term: 'EmptyTerm' }, body: { kind: 'fixed', target: null, source: 'manual', confirmLowFrequency: true } }, fakeReply());
      expect(autoSaved).toMatchObject({ ok: true, translated: '空位译' });
      const autoRow = db.prepare("SELECT target, source, target_source, target_node_id, reviewed_at FROM glossary WHERE term='EmptyTerm'").get() as { target: string; source: string; target_source: string; target_node_id: string | null; reviewed_at: number | null };
      expect(autoRow).toMatchObject({ target: '空位译', source: 'manual', target_source: 'auto', reviewed_at: null });
      expect(autoRow.target_node_id).toBeTruthy();

      const manualSaved = await handlers.get('POST /glossary/:term')!({ params: { term: 'DirectTerm' }, body: { kind: 'fixed', target: '人工直译', source: 'manual', confirmLowFrequency: true } }, fakeReply());
      expect(manualSaved).toMatchObject({ ok: true });
      const manualRow = db.prepare("SELECT target, target_source, target_node_id, reviewed_at FROM glossary WHERE term='DirectTerm'").get() as { target: string; target_source: string; target_node_id: string | null; reviewed_at: number | null };
      expect(manualRow).toMatchObject({ target: '人工直译', target_source: 'manual', target_node_id: null });
      expect(manualRow.reviewed_at).toBeGreaterThan(0);
    } finally {
      h.cleanup();
    }
  });
});
