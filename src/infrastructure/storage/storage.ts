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
  preferred_node TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  avoid_node TEXT,
  PRIMARY KEY (task_id, idx)
);
CREATE TABLE IF NOT EXISTS ledger (
  task_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  target TEXT,
  source TEXT,
  channel TEXT,
  node_id TEXT,
  attempts INTEGER DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  duration_ms INTEGER,
  retranslate INTEGER NOT NULL DEFAULT 0,
  retranslated INTEGER NOT NULL DEFAULT 0,
  retranslate_reason TEXT,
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
  max_concurrent INTEGER NOT NULL DEFAULT 5,
  batch INTEGER NOT NULL DEFAULT 1,
  adult INTEGER NOT NULL DEFAULT 0,
  config TEXT,
  circuit TEXT NOT NULL DEFAULT 'CLOSED',
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  last_failure_type TEXT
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
  term TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT,
  task_id TEXT NOT NULL DEFAULT '',
  retranslate INTEGER NOT NULL DEFAULT 0,
  count INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'extracted',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (term, task_id)
);
CREATE TABLE IF NOT EXISTS proxy_endpoints (
  id TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  protocol TEXT NOT NULL,
  healthy INTEGER NOT NULL DEFAULT 1,
  latency INTEGER NOT NULL DEFAULT -1,
  last_check INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 0,
  upstream_subscription TEXT,
  ping_fail_count INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 100,
  last_success_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS proxy_subscriptions (
  id TEXT,
  url TEXT PRIMARY KEY,
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_refresh_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  removed_at INTEGER
);
CREATE TABLE IF NOT EXISTS proxy_settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS entry_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  target TEXT,
  node_id TEXT,
  selected INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_versions_task_idx ON entry_versions(task_id, idx);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  task_name TEXT,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'final',
  target_lang TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  source_file_name TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_expires ON artifacts(expires_at);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_created_at ON tasks(created_at);
CREATE INDEX IF NOT EXISTS idx_glossary_task_id ON glossary(task_id);
CREATE INDEX IF NOT EXISTS idx_ledger_retranslate ON ledger(task_id, retranslate);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nodes_priority ON nodes(priority DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(ts);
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
/** 默认节点种子数据（在 nodes 表为空时插入）。 */
const DEFAULT_NODES: { id: string; type: string; enabled: number; priority: number; maxChars: number; batch: number; adult: number }[] = [
  { id: 'google-free', type: 'free', enabled: 1, priority: 10, maxChars: 2500, batch: 1, adult: 1 },
  { id: 'mymemory', type: 'free', enabled: 1, priority: 8, maxChars: 90, batch: 0, adult: 0 },
  { id: 'bing', type: 'free', enabled: 1, priority: 30, maxChars: 5000, batch: 1, adult: 1 },
  { id: 'bilibili', type: 'free', enabled: 0, priority: 4, maxChars: 450, batch: 0, adult: 0 },
  { id: 'alibaba', type: 'free', enabled: 0, priority: 5, maxChars: 500, batch: 0, adult: 0 },
  { id: 'lara', type: 'free', enabled: 0, priority: 5, maxChars: 500, batch: 0, adult: 0 },
  { id: 'lingvanex', type: 'free', enabled: 0, priority: 5, maxChars: 500, batch: 0, adult: 0 },
  { id: 'local-llama', type: 'local', enabled: 0, priority: 1, maxChars: 1000, batch: 0, adult: 1 },
  { id: 'paid-api', type: 'paid', enabled: 0, priority: 1, maxChars: 4000, batch: 1, adult: 1 },
  { id: 'google-internal', type: 'free', enabled: 1, priority: 20, maxChars: 4000, batch: 1, adult: 1 },
];

export function createStorage(dbPath: string): Storage {
  const db = openDb(dbPath);
  db.exec('BEGIN');
  try {
  db.exec(MIGRATION_SQL);
  // 兼容旧库：为 nodes 表补齐熔断相关列
  for (const col of ["circuit TEXT NOT NULL DEFAULT 'CLOSED'", 'cooldown_until INTEGER NOT NULL DEFAULT 0', 'failure_count INTEGER NOT NULL DEFAULT 0', 'max_concurrent INTEGER NOT NULL DEFAULT 5']) {
    try { db.exec(`ALTER TABLE nodes ADD COLUMN ${col}`); } catch {}
  }
  // 兼容旧库：术语表补齐 task_id（区分全局/单任务）
  try { db.exec('ALTER TABLE glossary ADD COLUMN task_id TEXT'); } catch {}
  // 兼容旧库：术语表主键升级为 (term, task_id)，支持范围隔离
  try {
    const cols = db.prepare('PRAGMA table_info(glossary)').all() as unknown as { name?: unknown; notnull?: unknown }[];
    const tk = cols.find((c) => String(c.name ?? '') === 'task_id');
    if (tk && tk.notnull === 0) {
      db.exec(`CREATE TABLE glossary_new (
        term TEXT NOT NULL,
        kind TEXT NOT NULL,
        target TEXT,
        task_id TEXT NOT NULL DEFAULT '',
        retranslate INTEGER NOT NULL DEFAULT 0,
        count INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (term, task_id)
      )`);
      db.exec(`INSERT OR IGNORE INTO glossary_new (term, kind, target, task_id, retranslate, count, created_at)
        SELECT term, kind, target, COALESCE(task_id, ''), retranslate, count, created_at FROM glossary`);
      db.exec('DROP TABLE glossary');
      db.exec('ALTER TABLE glossary_new RENAME TO glossary');
       // 升级后重建任务索引（DROP TABLE 会连带删除旧索引）
       db.exec('CREATE INDEX IF NOT EXISTS idx_glossary_task_id ON glossary(task_id)');
    }
  } catch {}
  // 兼容旧库：术语表补齐频次 count
  try { db.exec('ALTER TABLE glossary ADD COLUMN count INTEGER NOT NULL DEFAULT 1'); } catch {}
  // 兼容旧库：全局术语 task_id 从 NULL 规范为 ''
  try { db.exec("UPDATE glossary SET task_id='' WHERE task_id IS NULL"); } catch {}
  // 兼容旧库：术语表补齐归一化键与簇 ID（术语归一化/聚类）
  try { db.exec('ALTER TABLE glossary ADD COLUMN normalized_key TEXT'); } catch {}
  try { db.exec('ALTER TABLE glossary ADD COLUMN cluster_id TEXT'); } catch {}
  // 兼容旧库：术语表补齐来源列（手动添加标记 manual，批量删除低频时跳过）
  try { db.exec("ALTER TABLE glossary ADD COLUMN source TEXT NOT NULL DEFAULT 'extracted'"); } catch {}
  // 兼容旧库：账本补齐 retranslate 标记
  try { db.exec('ALTER TABLE ledger ADD COLUMN retranslate INTEGER NOT NULL DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE ledger ADD COLUMN retranslated INTEGER NOT NULL DEFAULT 0'); } catch {}
  // 兼容旧库：账本补齐原文 source
  try { db.exec('ALTER TABLE ledger ADD COLUMN source TEXT'); } catch {}
   // 兼容旧库：任务表补齐延迟删除时间点
   try { db.exec('ALTER TABLE tasks ADD COLUMN delete_after INTEGER'); } catch {}
   // 兼容旧库：队列补齐指定翻译节点
   try { db.exec('ALTER TABLE queue ADD COLUMN preferred_node TEXT'); } catch {}
   try { db.exec('ALTER TABLE queue ADD COLUMN priority INTEGER NOT NULL DEFAULT 0'); } catch {}
    try { db.exec('ALTER TABLE queue ADD COLUMN avoid_node TEXT'); } catch {}
    for (const col of ['upstream_subscription TEXT', 'ping_fail_count INTEGER NOT NULL DEFAULT 0', 'priority INTEGER NOT NULL DEFAULT 100', 'last_success_at INTEGER NOT NULL DEFAULT 0']) {
      try { db.exec(`ALTER TABLE proxy_endpoints ADD COLUMN ${col}`); } catch {}
    }
    for (const col of ["fail_count INTEGER NOT NULL DEFAULT 0", "last_refresh_at INTEGER NOT NULL DEFAULT 0", "last_error TEXT", "status TEXT NOT NULL DEFAULT 'active'", "removed_at INTEGER"]) {
      try { db.exec(`ALTER TABLE proxy_subscriptions ADD COLUMN ${col}`); } catch {}
    }
    try { db.exec('ALTER TABLE proxy_subscriptions ADD COLUMN id TEXT'); } catch {}
    try { db.exec('ALTER TABLE nodes ADD COLUMN last_failure_type TEXT'); } catch {}
    try { db.exec('ALTER TABLE tasks ADD COLUMN name TEXT'); } catch {}
    try { db.exec('ALTER TABLE tasks ADD COLUMN display_name TEXT'); } catch {}
    try { db.exec('ALTER TABLE ledger ADD COLUMN retranslate_reason TEXT'); } catch {}
    for (const col of ['task_name TEXT', 'source_file_name TEXT', 'target_lang TEXT', 'deleted_at INTEGER']) {
      try { db.exec(`ALTER TABLE artifacts ADD COLUMN ${col}`); } catch {}
    }
    try { db.prepare("INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?,?,?)").run('artifactRetentionDays', '7', Date.now()); } catch {}
    try { db.prepare("INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?,?,?)").run('logRetentionDays', '30', Date.now()); } catch {}
  // 种子：首次启动时写入默认节点，便于节点管理页面与调度器使用
  const count = Number((db.prepare('SELECT COUNT(*) AS c FROM nodes').get() as { c?: unknown } | undefined)?.c ?? 0);
  if (count === 0) {
    const stmt = db.prepare('INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES (?,?,?,?,?,?,?,?)');
    for (const n of DEFAULT_NODES) stmt.run(n.id, n.type, n.enabled, n.priority, n.maxChars, n.batch, n.adult, '{}');
  }
  // 记录 schema 版本（便于后续版本化迁移与诊断）：仅在未记录版本时写入
  const currentVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
  if (currentVersion === 0) db.exec('PRAGMA user_version = 1');
  db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
  let closed = false;
  return { db, close: () => {
    if (closed) return;
    closed = true;
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
    try { db.exec('PRAGMA optimize'); } catch {}
    try { db.close(); } catch {}
  } };
}
