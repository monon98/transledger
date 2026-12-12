/**
 * 表示层（CLI）：将 ledger 合并为输出文件。
 * 用法：translate merge --db <sqlite> --task <taskId> --output <file>
 */
import { createStorage } from '../../infrastructure/storage/storage.js';
import { cachedAll } from '../../infrastructure/storage/statement-cache.js';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

async function main() {
  const args = process.argv.slice(2);
  if (args[0] !== 'merge') { console.error('Usage: translate merge --db <sqlite> --task <id> --output <file>'); process.exit(1); }
  const get = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const dbPath = get('--db') ?? 'data/translate.sqlite';
  const taskId = get('--task');
  const outputPath = get('--output') ?? 'out.txt';
  if (!taskId) { console.error('--task required'); process.exit(1); }

  const storage = createStorage(dbPath);
  const rows = cachedAll<{ target?: unknown; state?: unknown }>(storage.db, 'SELECT idx, target, state FROM ledger WHERE task_id=? ORDER BY idx', taskId);
  storage.close();

  if (rows.length === 0) { console.error('No ledger rows for task'); process.exit(1); }
  mkdirSync(dirname(outputPath), { recursive: true });
  const exportable = (r: { state?: unknown }) => r.state !== 'untranslated' && r.state !== 'failed';
  const out = rows.map(r => (exportable(r) ? String(r.target ?? '') : '')).join('\n');
  writeFileSync(outputPath, out + '\n');
  const okCount = rows.filter(exportable).length;
  console.log(`Merged ${rows.length} entries (${okCount} ok) -> ${outputPath}`);
}

main().catch(e => { console.error(e); process.exit(1); });