/**
 * 基础设施层：SQL 语句缓存。
 */
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';

const cache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

export function cachedPrepare(db: DatabaseSync, sql: string): StatementSync {
  let perDb = cache.get(db);
  if (!perDb) {
    perDb = new Map<string, StatementSync>();
    cache.set(db, perDb);
  }
  let stmt = perDb.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    perDb.set(sql, stmt);
  }
  return stmt;
}

export function clearStatementCache(): void {
  // WeakMap 无法按条目清空；保留 API 兼容，实际回收随 DatabaseSync 被 GC。
}

// 唯一获准的类型逃逸点（Rule B storage 豁免区）：node:sqlite 的 .all()/.get() 无泛型，
// 由调用方声明行形状 T，逃逸收敛在此咽喉函数，业务层不再直接 as unknown as。
export function cachedAll<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] {
  return cachedPrepare(db, sql).all(...params) as unknown as T[];
}

export function cachedGet<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T | undefined {
  return cachedPrepare(db, sql).get(...params) as unknown as T | undefined;
}
