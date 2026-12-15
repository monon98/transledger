/**
 * 基础设施层：SQLite 数据库打开与 PRAGMA 配置。
 */

import { DatabaseSync } from 'node:sqlite';

/**
 * 打开 SQLite 数据库并设置 WAL/超时/外键。
 * @param path 数据库文件路径。
 * @returns 数据库连接。
 */
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  // Best-practice pragmas for SQLite + WAL.
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA cache_size = -65536'); // ~64MB
  db.exec('PRAGMA temp_store = MEMORY');
  return db;
}

/** WAL 检查点结果（busy=仍有读者未放行、log=WAL 总页数、checkpointed=本次回写页数）。 */
export interface WalCheckpointResult { busy: number; log: number; checkpointed: number; }

/**
 * 被动 WAL 检查点：把已提交帧回写主库以收敛 WAL 文件；不阻塞读者，失败静默返回 null。
 * 长运行后调用可观测 WAL 是否持续膨胀（log 长期大且 checkpointed==0 多为长读事务未释放）。
 */
export function checkpointWal(db: DatabaseSync): WalCheckpointResult | null {
  try {
    const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as { busy?: unknown; log?: unknown; checkpointed?: unknown } | undefined;
    return { busy: Number(row?.busy ?? 0) || 0, log: Number(row?.log ?? 0) || 0, checkpointed: Number(row?.checkpointed ?? 0) || 0 };
  } catch { return null; }
}
