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
