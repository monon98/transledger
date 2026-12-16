/**
 * 基础设施层：存储初始化与表结构迁移。
 */

import { openDb } from './db.js';
import { runMigrations } from './migrations.js';
import { logSwallowed } from '../logging/logger.js';


/** 存储句柄。 */
export interface Storage {
  db: ReturnType<typeof openDb>;
  close: () => void;
  /** 就绪探针：SQLite 可达性（SELECT 1）；连接关闭/损坏时返回 false 而不抛错。 */
  ping: () => boolean;
}

/**
 * 创建存储并执行迁移。
 * @param dbPath 数据库文件路径。
 * @returns 存储句柄。
 */

export function createStorage(dbPath: string): Storage {
  const db = openDb(dbPath);
  db.exec('BEGIN');
  try {
    runMigrations(db);
  db.exec('COMMIT');

  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e) { logSwallowed('storage.ts', e); }
    throw e;
  }
  let closed = false;
  const pingStmt = db.prepare('SELECT 1');
  return { db, ping: () => { try { pingStmt.get(); return true; } catch { return false; } }, close: () => {
    if (closed) return;
    closed = true;
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { logSwallowed('storage.ts', e); }
    try { db.exec('PRAGMA optimize'); } catch (e) { logSwallowed('storage.ts', e); }
    try { db.close(); } catch (e) { logSwallowed('storage.ts', e); }
  } };
}
