/**
 * 基础设施层：存储初始化与表结构迁移。
 */

import { openDb } from './db.js';

const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  profile TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS queue (
  task_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  failed_source TEXT,
  PRIMARY KEY (task_id, idx)
);
CREATE TABLE IF NOT EXISTS ledger (
  task_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  target TEXT,
  channel TEXT,
  node_id TEXT,
  attempts INTEGER DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  duration_ms INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, idx)
);
CREATE TABLE IF NOT EXISTS checkpoint (
  task_id TEXT PRIMARY KEY,
  stage TEXT NOT NULL,
  data TEXT NOT NULL,
  checksum TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 0,
  max_chars INTEGER NOT NULL DEFAULT 500,
  batch INTEGER NOT NULL DEFAULT 1,
  adult INTEGER NOT NULL DEFAULT 0,
  config TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  result TEXT,
  ts INTEGER NOT NULL,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS idx_ledger_task_idx ON ledger(task_id, idx);
CREATE INDEX IF NOT EXISTS idx_ledger_task_hash ON ledger(task_id, source_hash);
CREATE INDEX IF NOT EXISTS idx_queue_task_status ON queue(task_id, status);
CREATE TABLE IF NOT EXISTS glossary (
  term TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target TEXT,
  retranslate INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
`;

/** 存储句柄。 */
export interface Storage {
  db: ReturnType<typeof openDb>;
  close: () => void;
}

/**
 * 创建存储并执行迁移。
 * @param dbPath 数据库文件路径。
 * @returns 存储句柄。
 */
export function createStorage(dbPath: string): Storage {
  const db = openDb(dbPath);
  db.exec(MIGRATION_SQL);
  return { db, close: () => db.close() };
}
