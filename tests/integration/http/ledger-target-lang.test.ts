import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { createStorage } from '../../../src/infrastructure/storage/storage.js';
import { registerLedgerRoutes } from '../../../src/presentation/http/routes/ledger-routes.js';
import { insertImportingTask, setTaskTargetLang } from '../../../src/infrastructure/storage/repositories/tasks.js';
import type { TranslationNode } from '../../../src/domain/translation/node-port.js';

/**
 * 审校页候选译文必须跟随任务目标语言，不能写死 zh-CN；
 * 旧任务/非法存量值回退默认 zh-CN（与运行链路同一口径）。
 */
describe('ledger translate-candidates follows task target language', () => {
  let app: ReturnType<typeof Fastify>;
  let storage: ReturnType<typeof createStorage>;
  let tmpDir: string;
  const calls: Array<{ text: string; targetLang?: string }> = [];

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'ledger-target-lang-'));
    storage = createStorage(join(tmpDir, 'test.db'));
    const db = storage.db;
    const now = Date.now();
    insertImportingTask(db, { id: 'task-ja', profile: 'default', name: 'ja', now, targetLang: 'ja' });
    insertImportingTask(db, { id: 'task-legacy', profile: 'default', name: 'legacy', now, targetLang: 'zh-CN' });
    setTaskTargetLang(db, 'task-legacy', 'legacy-x');
    const ins = db.prepare('INSERT INTO ledger (task_id, idx, source_hash, source, target, origin, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run('task-ja', 0, 'h1', 'Hello', null, null, 'untranslated', now);
    ins.run('task-legacy', 0, 'h2', 'Thank you', null, null, 'untranslated', now);

    const adapter: TranslationNode = {
      id: 'google-free',
      type: 'free',
      enabled: true,
      maxChars: 1000,
      adult: true,
      translate: async (req) => {
        calls.push({ text: req.text, targetLang: req.targetLang });
        return { ok: true, text: `[${req.targetLang}] ${req.text}` };
      },
    };
    const adapters = new Map<string, TranslationNode>([['google-free', adapter]]);

    app = Fastify();
    registerLedgerRoutes({ app, storage, buildAdapters: () => adapters });
    await app.ready();
  });

  afterAll(async () => {
    try { await app.close(); } catch {}
    try { storage.close(); } catch {}
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it('passes the stored task language (ja) to every candidate node', async () => {
    calls.length = 0;
    const res = await app.inject({ method: 'POST', url: '/ledger/task-ja/0/translate-candidates' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ok: true,
      source: 'Hello',
      candidates: [{ nodeId: 'google-free', text: '[ja] Hello' }],
    });
    expect(calls).toEqual([{ text: 'Hello', targetLang: 'ja' }]);
  });

  it('falls back to zh-CN for legacy/unknown stored values', async () => {
    calls.length = 0;
    const res = await app.inject({ method: 'POST', url: '/ledger/task-legacy/0/translate-candidates' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ok: true,
      candidates: [{ nodeId: 'google-free', text: '[zh-CN] Thank you' }],
    });
    expect(calls).toEqual([{ text: 'Thank you', targetLang: 'zh-CN' }]);
  });
});
