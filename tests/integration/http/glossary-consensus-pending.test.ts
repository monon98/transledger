import { describe, it, expect } from 'vitest';
import { createFakeTaskImportHarness, fakeReply } from '../../helpers/test-app.js';
import { insertGlossaryRow } from '../../../src/infrastructure/storage/repositories/glossary.js';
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
});
