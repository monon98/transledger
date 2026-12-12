/**
 * 表示层（CLI）：命令行翻译任务入口。
 */

import { createStorage } from '../../infrastructure/storage/storage.js';
import { cachedAll } from '../../infrastructure/storage/statement-cache.js';
import { createQueueService } from '../../application/queue/queue-service.js';
import { NodeRegistry } from '../../infrastructure/nodes/registry.js';
import { GoogleFreeNode } from '../../infrastructure/nodes/free/google-node.js';
import { loadProfile } from '../../config/profile-loader.js';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * CLI 主入口：解析参数，初始化存储/队列/节点，执行翻译并写出结果。
 */
async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (cmd !== 'run') { console.error('Usage: translate run --profile <path> --input <jsonl> --output <file> --db <sqlite>'); process.exit(1); }
  const get = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const profilePath = get('--profile');
  const inputPath = get('--input');
  const outputPath = get('--output') ?? 'out.txt';
  const dbPath = get('--db') ?? 'data/translate.sqlite';
  if (!inputPath) { console.error('--input required'); process.exit(1); }

  const profile = profilePath ? loadProfile(profilePath) : { name: 'default', targetLang: 'zh-CN', localEnabled: false, paidEnabled: false, batchEnabled: true };

  mkdirSync(dirname(dbPath), { recursive: true });
  const storage = createStorage(dbPath);
  const queue = createQueueService(storage.db);
  const registry = new NodeRegistry();
  registry.add(new GoogleFreeNode());

  const lines = readFileSync(inputPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  const entries = lines.map((l, i) => {
    const o = JSON.parse(l);
    return { idx: o.idx ?? i, source: o.source ?? o.text ?? '', sourceHash: String(o.idx ?? i) };
  });
  const taskId = `task-${Date.now()}`;
  storage.db.prepare('INSERT INTO tasks (id, profile, status, created_at, updated_at) VALUES (?,?,?,?,?)')
    .run(taskId, profile.name, 'running', Date.now(), Date.now());
  queue.enqueueAll(taskId, entries.map(e => ({ idx: e.idx, sourceHash: e.sourceHash })));

  const node = registry.enabled()[0];
  if (!node) { console.error('No enabled node'); process.exit(1); }
  let done = 0;
  while (await queue.processNext(taskId, async (idx, _hash) => {
    const e = entries.find(x => x.idx === idx)!;
    const t0 = Date.now();
    const r = await node.translate({ text: e.source, targetLang: profile.targetLang });
    return { ok: r.ok, target: r.text, channel: 'free', nodeId: node.id, error: r.error, attempts: 1, durationMs: Date.now() - t0, isRetranslation: false, hasHistoryVersions: false, termGateOk: true, qaStructureFailed: false, qaStructureExhausted: false, qaSemanticFailed: false, keepOriginalHit: false };
  })) { done++; process.stdout.write(`\r${done}/${entries.length}`); }
  process.stdout.write('\n');

  const results = cachedAll<{ target?: unknown }>(storage.db, 'SELECT idx, target FROM ledger WHERE task_id=? ORDER BY idx', taskId);
  const out = results.map(r => String(r.target ?? '')).join('\n');
  writeFileSync(outputPath, out + '\n');
  console.log(`Done. Output: ${outputPath}`);
  storage.close();
}

main().catch(e => { console.error(e); process.exit(1); });