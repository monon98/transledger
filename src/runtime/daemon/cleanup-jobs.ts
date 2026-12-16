import { createReadStream, createWriteStream } from 'node:fs';
import { readdir, rm, stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { env } from '../../config/env.js';
import { listExpiredPendingDeleteTaskIds, listRunningTaskIds, taskExists, deleteTask, setTaskStatus } from '../../infrastructure/storage/repositories/tasks.js';
import { deleteQueueByTask, resetClaimedQueue } from '../../infrastructure/storage/repositories/queue.js';
import { deleteLedgerByTask } from '../../infrastructure/storage/repositories/ledger.js';
import { deleteCheckpointByTask } from '../../infrastructure/storage/repositories/checkpoint.js';
import { deleteEntryVersionsByTask } from '../../infrastructure/storage/repositories/versions.js';
import { deleteEntryBackupsByTask, deleteOrphanEntryBackups } from '../../infrastructure/storage/repositories/entry-backups.js';
import { deleteGlossaryByTask, deleteOrphanGlossary } from '../../infrastructure/storage/repositories/glossary.js';
import { listExpiredOrDeletedArtifacts, deleteArtifactById, countArtifactsByTask } from '../../infrastructure/storage/repositories/artifacts.js';
import { deleteAuditOlderThan } from '../../infrastructure/storage/repositories/audit.js';
import { getSetting as repoGetSetting } from '../../infrastructure/storage/repositories/settings.js';
import type { Storage } from '../../infrastructure/storage/storage.js';
import { logSwallowed } from '../../infrastructure/logging/logger.js';

export async function runCleanup(storage: Storage, broadcast: (msg: unknown) => void, log: (msg: string) => void): Promise<void> {
  try {
    const expiredIds = listExpiredPendingDeleteTaskIds(storage.db, Date.now());
    for (const id of expiredIds) {
      try { deleteTask(storage.db, id); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      try { deleteQueueByTask(storage.db, id); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      try { deleteLedgerByTask(storage.db, id); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      try { deleteCheckpointByTask(storage.db, id); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      try { deleteEntryVersionsByTask(storage.db, id); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      try { deleteEntryBackupsByTask(storage.db, id); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      try { deleteGlossaryByTask(storage.db, id); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      // clean task files and exported output
      try {
        for (const pp of [`data/tasks/${id}.json`, `data/output/${id}.json`]) {
          try { await unlink(pp); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
        }
        const workDir = `data/work/${id}`;
        try { await rm(workDir, { recursive: true, force: true }); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      try { broadcast({ type: 'task-deleted', id }); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
    }
  } catch (e) { logSwallowed('cleanup-jobs.ts', e); }

  // 孤儿旧译文备份清理：任务已不存在的备份行（任务删除中途崩溃等）兜底清理
  try {
    const removed = deleteOrphanEntryBackups(storage.db);
    if (removed > 0) log(`orphan entry backup cleanup: removed ${removed} row(s)`);
  } catch (e) { logSwallowed('cleanup-jobs.ts', e); }

  // 孤儿术语清理：删除任务已不存在的任务级术语行，保留全局行（task_id=''）
  try {
    const removed = deleteOrphanGlossary(storage.db);
    if (removed > 0) log(`orphan glossary cleanup: removed ${removed} row(s)`);
  } catch (e) { logSwallowed('cleanup-jobs.ts', e); }

  // 崩溃恢复：将上次异常退出时遗留的 running 任务标记为 pending（可重新运行）
  try {
    const running = listRunningTaskIds(storage.db).map((id) => ({ id }));
    for (const r of running) {
      try { setTaskStatus(storage.db, r.id, 'pending', Date.now()); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      // 队列 claimed 残留一并回滚 pending，否则崩溃时在途批次永远不会被重新认领
      try { resetClaimedQueue(storage.db, r.id); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      log(`crash recovery: task ${r.id} reset from running to pending`);
    }
  } catch (e) { logSwallowed('cleanup-jobs.ts', e); }

  // 孤儿文件清理：删除 data/tasks/ 和 data/output/ 中无对应 DB 记录的文件
  try {
    for (const dir of ['data/tasks', 'data/output']) {
      let files: string[];
      try { files = await readdir(dir); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const id = f.replace(/\.json$/, '');
        const exists = taskExists(storage.db, id);
        if (!exists) {
          try { await unlink(join(dir, f)); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
        }
      }
    }
  } catch (e) { logSwallowed('cleanup-jobs.ts', e); }

  // 产物保留期清理：删除过期/已删除登记的产物文件与记录
  try {
    const now = Date.now();
    const base = resolve(process.cwd(), 'data/output');
    const safeArtifactPath = (input: unknown): string | null => {
      if (input == null) return null;
      let s = String(input);
      s = s.replace(/^\.?[\\\/]/, '');
      if (/^data[\\\/]output[\\\/]/i.test(s)) s = s.replace(/^data[\\\/]output[\\\/]/i, '');
      const r = isAbsolute(s) ? resolve(s) : resolve(base, s);
      if (r === base || r.startsWith(base + sep)) return r;
      return null;
    };
    const rows = listExpiredOrDeletedArtifacts(storage.db, now, (() => { const v = repoGetSetting(storage.db, 'artifactRetentionDays'); const n = v != null ? Number(v) : 7; return Number.isFinite(n) && n > 0 ? Math.floor(n) : 7; })());
    for (const r of rows) {
      const fp = safeArtifactPath(r.file_path ?? r.file_name);
      if (fp) { try { await unlink(fp); } catch (e) { logSwallowed('cleanup-jobs.ts', e); } }
      try { deleteArtifactById(storage.db, r.id); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      // 原始产物（导入模板）保留至最终产物一并删除：该任务无剩余产物记录时删除原始模板文件
      try {
        const tid = r.task_id ? String(r.task_id).replace(/[\\/]/g, '') : '';
        if (tid && countArtifactsByTask(storage.db, tid) === 0) {
          const tasksBase = resolve(process.cwd(), 'data/tasks');
          for (const fn of [`${tid}.rvpacker.json`, `${tid}.json`]) {
            const ofp = resolve(tasksBase, fn);
            if (ofp.startsWith(tasksBase + sep)) { try { await unlink(ofp); } catch (e) { logSwallowed('cleanup-jobs.ts', e); } }
          }
          // zip 任务：清单与每文件模板/骨架目录一并删除
          const manifestDir = resolve(tasksBase, tid);
          if (manifestDir.startsWith(tasksBase + sep)) { try { await rm(manifestDir, { recursive: true, force: true }); } catch (e) { logSwallowed('cleanup-jobs.ts', e); } }
        }
      } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
    }
  } catch (e) { logSwallowed('cleanup-jobs.ts', e); }

  // 审计日志保留期清理（默认30天，可配置）
  try {
    const getSetting = (key: string): string | null => {
      try { return repoGetSetting(storage.db, key) ?? null; } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      return null;
    };
    const v = getSetting('logRetentionDays');
    const n = v != null ? Number(v) : 30;
    const days = Number.isFinite(n) && n > 0 ? n : 30;
    const cutoff = Date.now() - days * 86400000;
    try { deleteAuditOlderThan(storage.db, cutoff); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
  } catch (e) { logSwallowed('cleanup-jobs.ts', e); }

  // 轮转日志保留：logger 的同步轮转流负责切分（写前检查大小、先关句柄再改名），
  // 这里只处理已切分并关闭的旧文件：超过保留期（logRetentionDays，默认30天）删除，
  // 超过 1 小时的未压缩文件异步 gzip 后删原文件。当前日志文件本身永不在此处理。
  try {
    const logPath = env.LOG_PATH;
    const dir = dirname(logPath);
    const base = basename(logPath);
    const v = (() => { try { return repoGetSetting(storage.db, 'logRetentionDays'); } catch { return null; } })();
    const daysN = v != null ? Number(v) : 30;
    const days = Number.isFinite(daysN) && daysN > 0 ? daysN : 30;
    const cutoff = Date.now() - days * 86400000;
    const compressCutoff = Date.now() - 3600000;
    let names: string[] = [];
    try { names = await readdir(dir); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
    for (const name of names) {
      if (!name.startsWith(`${base}.`)) continue;
      const fp = join(dir, name);
      let st;
      try { st = await stat(fp); } catch { continue; }
      if (st.mtimeMs < cutoff) { try { await unlink(fp); } catch (e) { logSwallowed('cleanup-jobs.ts', e); } continue; }
      if (!name.endsWith('.gz') && st.size > 0 && st.mtimeMs < compressCutoff) {
        const gzPath = `${fp}.gz`;
        try {
          try { await unlink(gzPath); } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
          await pipeline(createReadStream(fp), createGzip(), createWriteStream(gzPath));
          await unlink(fp);
        } catch (e) { logSwallowed('cleanup-jobs.ts', e); }
      }
    }
  } catch (e) { logSwallowed('cleanup-jobs.ts', e); }

}
