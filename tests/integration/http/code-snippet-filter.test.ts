import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../../../src/runtime/daemon/server.js';
import { loginToken, authHeaders, fakeReply, createFakeTaskImportHarness, type FakeTaskImportHarness } from '../../helpers/test-app.js';
import { isCodeSnippetFilterEnabled, setCodeSnippetFilterEnabled } from '../../../src/infrastructure/storage/repositories/settings.js';
import { createQueueService } from '../../../src/application/queue/queue-service.js';

describe('code snippet filter setting endpoints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-code-filter-settings-'));
  const dbPath = join(dir, 'code-filter.db');

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to enabled, validates input, and persists the global switch', async () => {
    let app = await buildServer(dbPath);
    try {
      let headers = authHeaders(await loginToken(app));
      const initial = await app.inject({ headers, method: 'GET', url: '/settings/code-filter' });
      expect(initial.statusCode).toBe(200);
      expect(JSON.parse(initial.payload)).toEqual({ enabled: true });

      for (const payload of [{ enabled: 'no' }, { enabled: 1 }, { enabled: null }, {}, { enabled: true, extra: 1 }, [true]]) {
        const res = await app.inject({ headers, method: 'POST', url: '/settings/code-filter', payload });
        expect(res.statusCode).toBe(400);
      }
      const stillDefault = await app.inject({ headers, method: 'GET', url: '/settings/code-filter' });
      expect(JSON.parse(stillDefault.payload)).toEqual({ enabled: true });

      const saved = await app.inject({ headers, method: 'POST', url: '/settings/code-filter', payload: { enabled: false } });
      expect(saved.statusCode).toBe(200);
      expect(JSON.parse(saved.payload)).toEqual({ ok: true, enabled: false });
      const after = await app.inject({ headers, method: 'GET', url: '/settings/code-filter' });
      expect(JSON.parse(after.payload)).toEqual({ enabled: false });
    } finally {
      await app.close();
    }

    // 重启（重新打开同一 SQLite）后仍保持关闭状态
    app = await buildServer(dbPath);
    try {
      const headers = authHeaders(await loginToken(app));
      const reopened = await app.inject({ headers, method: 'GET', url: '/settings/code-filter' });
      expect(JSON.parse(reopened.payload)).toEqual({ enabled: false });
      const reenabled = await app.inject({ headers, method: 'POST', url: '/settings/code-filter', payload: { enabled: true } });
      expect(JSON.parse(reenabled.payload)).toEqual({ ok: true, enabled: true });
    } finally {
      await app.close();
    }
  }, 30000);
});

describe('code snippet filter in import / queue', () => {
  let h: FakeTaskImportHarness;
  const ids: string[] = [];

  beforeAll(() => {
    h = createFakeTaskImportHarness();
  });

  afterAll(() => {
    for (const id of ids) {
      try { h.trackFile(id); } catch { /* 清理失败不影响断言结果 */ }
    }
    h.cleanup();
  });

  async function call(method: 'GET' | 'POST', url: string, body?: unknown) {
    const reply = fakeReply();
    const req: Record<string, unknown> = {};
    if (body !== undefined) req.body = body;
    const res = await h.handlers.get(`${method} ${url}`)(req, reply);
    return { status: reply.status as number, body: res === reply ? reply.payload : res } as { status: number; body: any };
  }

  async function importTask(id: string, body: Record<string, unknown>) {
    ids.push(id);
    await h.callPost({ id, skipTermAnalysis: true, ...body });
    await h.ctx.whenImportSettled(id);
    return id;
  }

  const ledgerOf = (taskId: string) => h.storage.db.prepare('SELECT idx, target, state, state_reason FROM ledger WHERE task_id=? ORDER BY idx').all(taskId) as Array<{ idx: number; target: string | null; state: string; state_reason: string | null }>;
  const queueIdxOf = (taskId: string) => (h.storage.db.prepare("SELECT idx FROM queue WHERE task_id=? AND status='pending' ORDER BY idx").all(taskId) as Array<{ idx: number }>).map((r) => r.idx);

  it('defaults to skipping code-class entries on import and leaves them unqueued', async () => {
    expect(isCodeSnippetFilterEnabled(h.storage.db)).toBe(true);
    const id = await importTask('csf-default', { entries: [
      { idx: 0, source: 'Hello, traveler.' },
      { idx: 1, source: 'const x = 1;' },
      { idx: 2, source: '12345' },
      { idx: 3, source: 'EV001' },
      { idx: 4, source: 'ShowMessage' },
    ] });
    const byIdx = new Map(ledgerOf(id).map((r) => [r.idx, r]));
    expect(byIdx.get(0)).toMatchObject({ state: 'untranslated', target: null });
    expect(byIdx.get(1)).toMatchObject({ state: 'no_translation', state_reason: 'code' });
    expect(byIdx.get(2)).toMatchObject({ state: 'no_translation', state_reason: 'numeric' });
    expect(byIdx.get(3)).toMatchObject({ state: 'no_translation', state_reason: 'id' });
    expect(byIdx.get(4)).toMatchObject({ state: 'no_translation', state_reason: 'command' });
    expect(queueIdxOf(id)).toEqual([0]);
  });

  it('when disabled, translates code-class entries but still skips numeric / id / command', async () => {
    const off = await call('POST', '/settings/code-filter', { enabled: false });
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ ok: true, enabled: false });
    const id = await importTask('csf-off', { entries: [
      { idx: 0, source: 'const x = 1;' },
      { idx: 1, source: '$gameVariables.value' },
      { idx: 2, source: '12345' },
      { idx: 3, source: 'EV001' },
      { idx: 4, source: 'ShowMessage' },
      { idx: 5, source: 'Hello, traveler.' },
    ] });
    const byIdx = new Map(ledgerOf(id).map((r) => [r.idx, r]));
    expect(byIdx.get(0)).toMatchObject({ state: 'untranslated', state_reason: null, target: null });
    expect(byIdx.get(1)).toMatchObject({ state: 'untranslated', state_reason: null, target: null });
    expect(byIdx.get(2)).toMatchObject({ state: 'no_translation', state_reason: 'numeric' });
    expect(byIdx.get(3)).toMatchObject({ state: 'no_translation', state_reason: 'id' });
    expect(byIdx.get(4)).toMatchObject({ state: 'no_translation', state_reason: 'command' });
    expect(byIdx.get(5)).toMatchObject({ state: 'untranslated', state_reason: null });
    expect(queueIdxOf(id)).toEqual([0, 1, 5]);

    // 队列服务入口与导入口径一致：关闭时放行 code 类、仍跳过 numeric
    const q = createQueueService(h.storage.db);
    q.enqueueAll('csf-queue', [
      { idx: 0, sourceHash: 'h0', source: 'const z = 3;' },
      { idx: 1, sourceHash: 'h1', source: '999' },
    ]);
    expect(queueIdxOf('csf-queue')).toEqual([0]);
  });

  it('releases inherited code-class no_translation rows when importing again with the filter off', async () => {
    await call('POST', '/settings/code-filter', { enabled: true });
    const baseId = await importTask('csf-base', { entries: [
      { idx: 0, source: 'Hello, traveler.' },
      { idx: 1, source: 'const x = 1;' },
    ] });
    h.storage.db.prepare("UPDATE ledger SET target='你好，旅行者。', state='translated', state_reason=NULL WHERE task_id=? AND idx=0").run(baseId);
    expect(ledgerOf(baseId).find((r) => r.idx === 1)).toMatchObject({ state: 'no_translation', state_reason: 'code' });

    const off = await call('POST', '/settings/code-filter', { enabled: false });
    expect(off.body).toEqual({ ok: true, enabled: false });
    const id = await importTask('csf-inherit', { baseTaskId: baseId, entries: [
      { idx: 0, source: 'Hello, traveler.' },
      { idx: 1, source: 'const x = 1;' },
    ] });
    const byIdx = new Map(ledgerOf(id).map((r) => [r.idx, r]));
    expect(byIdx.get(0)).toMatchObject({ state: 'translated', target: '你好，旅行者。' });
    expect(byIdx.get(1)).toMatchObject({ state: 'untranslated', state_reason: null, target: null });
    expect(queueIdxOf(id)).toEqual([1]);

    // 切回开启：code 类存量终态保持 no_translation（默认行为不变）
    setCodeSnippetFilterEnabled(h.storage.db, true);
    const onId = await importTask('csf-inherit-on', { baseTaskId: baseId, entries: [
      { idx: 0, source: 'Hello, traveler.' },
      { idx: 1, source: 'const x = 1;' },
    ] });
    expect(ledgerOf(onId).find((r) => r.idx === 1)).toMatchObject({ state: 'no_translation', state_reason: 'code' });
    expect(queueIdxOf(onId)).toEqual([]);
  });
});
