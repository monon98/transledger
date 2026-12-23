/**
 * 基础设施层：SQLite 事务边界辅助，业务层不直接书写事务 SQL。
 */
import type { DatabaseSync } from 'node:sqlite';
import { logSwallowed } from '../logging/logger.js';

export function beginTransaction(db: DatabaseSync): void {
  db.exec('BEGIN');
}

export function beginImmediateTransaction(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
}

export function commitTransaction(db: DatabaseSync): void {
  db.exec('COMMIT');
}

export function rollbackTransaction(db: DatabaseSync): void {
  db.exec('ROLLBACK');
}

/** 在单个事务中执行同步函数：成功提交，异常回滚后原样抛出。 */
export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  beginTransaction(db);
  try {
    const result = fn();
    commitTransaction(db);
    return result;
  } catch (e) {
    try { rollbackTransaction(db); } catch (e2) { logSwallowed('storage/transactions.ts', e2); }
    throw e;
  }
}
