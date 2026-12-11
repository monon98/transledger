/**
 * 基础设施层：版本化迁移与基础 schema。
 */
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_NODES } from './seeds.js';

export const MIGRATION_SQL = `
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

export interface Migration {
  version: number;
  up: (db: DatabaseSync) => void;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: (db) => {
      // 兼容旧库：补齐各表列（幂等，已存在则忽略）
      const alter = (sql: string) => { try { db.exec(sql); } catch {} };
      for (const col of ["circuit TEXT NOT NULL DEFAULT 'CLOSED'", 'cooldown_until INTEGER NOT NULL DEFAULT 0', 'failure_count INTEGER NOT NULL DEFAULT 0', 'max_concurrent INTEGER NOT NULL DEFAULT 5']) alter(`ALTER TABLE nodes ADD COLUMN ${col}`);
      alter('ALTER TABLE glossary ADD COLUMN task_id TEXT');
      upgradeGlossaryPk(db);
      alter('ALTER TABLE glossary ADD COLUMN count INTEGER NOT NULL DEFAULT 1');
      try { db.exec("UPDATE glossary SET task_id='' WHERE task_id IS NULL"); } catch {}
      alter('ALTER TABLE glossary ADD COLUMN normalized_key TEXT');
      alter('ALTER TABLE glossary ADD COLUMN cluster_id TEXT');
      alter("ALTER TABLE glossary ADD COLUMN source TEXT NOT NULL DEFAULT 'extracted'");
      alter('ALTER TABLE ledger ADD COLUMN retranslate INTEGER NOT NULL DEFAULT 0');
      alter('ALTER TABLE ledger ADD COLUMN retranslated INTEGER NOT NULL DEFAULT 0');
      alter('ALTER TABLE ledger ADD COLUMN source TEXT');
      alter('ALTER TABLE tasks ADD COLUMN delete_after INTEGER');
      alter('ALTER TABLE queue ADD COLUMN preferred_node TEXT');
      alter('ALTER TABLE queue ADD COLUMN priority INTEGER NOT NULL DEFAULT 0');
      alter('ALTER TABLE queue ADD COLUMN avoid_node TEXT');
      for (const col of ['upstream_subscription TEXT', 'ping_fail_count INTEGER NOT NULL DEFAULT 0', 'priority INTEGER NOT NULL DEFAULT 100', 'last_success_at INTEGER NOT NULL DEFAULT 0']) alter(`ALTER TABLE proxy_endpoints ADD COLUMN ${col}`);
      for (const col of ["fail_count INTEGER NOT NULL DEFAULT 0", "last_refresh_at INTEGER NOT NULL DEFAULT 0", "last_error TEXT", "status TEXT NOT NULL DEFAULT 'active'", "removed_at INTEGER"]) alter(`ALTER TABLE proxy_subscriptions ADD COLUMN ${col}`);
      alter('ALTER TABLE proxy_subscriptions ADD COLUMN id TEXT');
      alter('ALTER TABLE nodes ADD COLUMN last_failure_type TEXT');
      alter('ALTER TABLE tasks ADD COLUMN name TEXT');
      alter('ALTER TABLE tasks ADD COLUMN display_name TEXT');
      alter('ALTER TABLE ledger ADD COLUMN retranslate_reason TEXT');
      for (const col of ['task_name TEXT', 'source_file_name TEXT', 'target_lang TEXT', 'deleted_at INTEGER']) alter(`ALTER TABLE artifacts ADD COLUMN ${col}`);
      seedDefaults(db);
    },
  },
];

function tableExists(db: DatabaseSync, table: string): boolean {
  try {
    const r = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) as { 1?: unknown } | undefined;
    return !!r;
  } catch {
    return false;
  }
}

function upgradeGlossaryPk(db: DatabaseSync): void {
  // glossary 主键升级：旧库 task_id 可空（单主键）→ (term, task_id) 复合主键。幂等：已升级则跳过。
  try {
    const cols = db.prepare('PRAGMA table_info(glossary)').all() as unknown as { name?: unknown; notnull?: unknown }[];
    const tk = cols.find((c) => String(c.name ?? '') === 'task_id');
    if (tk && tk.notnull === 0) {
      db.exec(`CREATE TABLE glossary_new (term TEXT NOT NULL, kind TEXT NOT NULL, target TEXT, task_id TEXT NOT NULL DEFAULT '', retranslate INTEGER NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'extracted', normalized_key TEXT, cluster_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (term, task_id))`);
      db.exec(`INSERT OR IGNORE INTO glossary_new (term, kind, target, task_id, retranslate, count, source, normalized_key, cluster_id, created_at) SELECT term, kind, target, COALESCE(task_id, ''), retranslate, count, COALESCE(source,'extracted'), normalized_key, cluster_id, created_at FROM glossary`);
      db.exec('DROP TABLE glossary');
      db.exec('ALTER TABLE glossary_new RENAME TO glossary');
      db.exec('CREATE INDEX IF NOT EXISTS idx_glossary_task_id ON glossary(task_id)');
    }
  } catch {}
  try { db.exec("UPDATE glossary SET task_id='' WHERE task_id IS NULL"); } catch {}
}

function seedDefaults(db: DatabaseSync): void {
  // 默认设置与种子节点。幂等（INSERT OR IGNORE / 空表才播种），任何 user_version 下都执行，
  // 使已盖戳的旧库也能补齐种子（此前仅 v1 门控执行，盖戳旧库 nodes 为空）。
  try { db.prepare("INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?,?,?)").run('artifactRetentionDays', '7', Date.now()); } catch {}
  try { db.prepare("INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?,?,?)").run('logRetentionDays', '30', Date.now()); } catch {}
  try {
    const count = Number((db.prepare('SELECT COUNT(*) AS c FROM nodes').get() as { c?: unknown } | undefined)?.c ?? 0);
    if (count === 0) {
      const stmt = db.prepare('INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES (?,?,?,?,?,?,?,?)');
      for (const n of DEFAULT_NODES) stmt.run(n.id, n.type, n.enabled, n.priority, n.maxChars, n.batch, n.adult, '{}');
    }
  } catch {}
}

function ensureColumns(db: DatabaseSync): void {
  // 完整列清单愈合（t23）：旧库（user_version=1，Round-1 时代盖戳）跳过门控 v1 时，
  // 非索引列（tasks.name/display_name/delete_after 等）此前仍缺失、DB 实际不可用。
  // 列定义取 MIGRATION_SQL 全量 schema + v1 历史 ALTER；NOT NULL 列给默认值以便对存量行 ALTER。
  // 在 MIGRATION_SQL 执行前后各跑一次：前一次补齐存量旧表（索引依赖列须先于 CREATE INDEX），
  // 后一次补齐由 MIGRATION_SQL 基础 CREATE 建出的表所缺的 v1 后加列。幂等 PRAGMA 门控。
  const specs: Record<string, string[]> = {
    tasks: ['id TEXT', "profile TEXT NOT NULL DEFAULT ''", "status TEXT NOT NULL DEFAULT 'pending'", 'created_at INTEGER NOT NULL DEFAULT 0', 'updated_at INTEGER NOT NULL DEFAULT 0', 'name TEXT', 'display_name TEXT', 'delete_after INTEGER'],
    queue: ["task_id TEXT NOT NULL DEFAULT ''", 'idx INTEGER NOT NULL DEFAULT 0', "source_hash TEXT NOT NULL DEFAULT ''", "status TEXT NOT NULL DEFAULT 'pending'", 'failed_source TEXT', 'preferred_node TEXT', 'priority INTEGER NOT NULL DEFAULT 0', 'avoid_node TEXT'],
    ledger: ["task_id TEXT NOT NULL DEFAULT ''", 'idx INTEGER NOT NULL DEFAULT 0', "source_hash TEXT NOT NULL DEFAULT ''", 'target TEXT', 'source TEXT', 'channel TEXT', 'node_id TEXT', 'attempts INTEGER DEFAULT 0', 'ok INTEGER NOT NULL DEFAULT 0', 'error TEXT', 'duration_ms INTEGER', 'retranslate INTEGER NOT NULL DEFAULT 0', 'retranslated INTEGER NOT NULL DEFAULT 0', 'retranslate_reason TEXT', 'created_at INTEGER NOT NULL DEFAULT 0'],
    checkpoint: ["task_id TEXT NOT NULL DEFAULT ''", "stage TEXT NOT NULL DEFAULT ''", "data TEXT NOT NULL DEFAULT ''", "checksum TEXT NOT NULL DEFAULT ''", 'updated_at INTEGER NOT NULL DEFAULT 0'],
    nodes: ['id TEXT', "type TEXT NOT NULL DEFAULT ''", 'enabled INTEGER NOT NULL DEFAULT 0', 'priority INTEGER NOT NULL DEFAULT 0', 'max_chars INTEGER NOT NULL DEFAULT 500', 'max_concurrent INTEGER NOT NULL DEFAULT 5', 'batch INTEGER NOT NULL DEFAULT 1', 'adult INTEGER NOT NULL DEFAULT 0', 'config TEXT', "circuit TEXT NOT NULL DEFAULT 'CLOSED'", 'cooldown_until INTEGER NOT NULL DEFAULT 0', 'failure_count INTEGER NOT NULL DEFAULT 0', 'last_failure_type TEXT'],
    audit_log: ['id TEXT', 'task_id TEXT', "actor TEXT NOT NULL DEFAULT ''", "action TEXT NOT NULL DEFAULT ''", 'target TEXT', 'result TEXT', 'ts INTEGER NOT NULL DEFAULT 0', 'meta TEXT'],
    // glossary.task_id 故意可空添加：触发 upgradeGlossaryPk 的 notnull=0 判定并升级复合主键
    glossary: ["term TEXT NOT NULL DEFAULT ''", "kind TEXT NOT NULL DEFAULT ''", 'target TEXT', 'task_id TEXT', 'retranslate INTEGER NOT NULL DEFAULT 0', 'count INTEGER NOT NULL DEFAULT 1', "source TEXT NOT NULL DEFAULT 'extracted'", 'normalized_key TEXT', 'cluster_id TEXT', 'created_at INTEGER NOT NULL DEFAULT 0'],
    proxy_endpoints: ['id TEXT', "host TEXT NOT NULL DEFAULT ''", 'port INTEGER NOT NULL DEFAULT 0', "protocol TEXT NOT NULL DEFAULT ''", 'healthy INTEGER NOT NULL DEFAULT 1', 'latency INTEGER NOT NULL DEFAULT -1', 'last_check INTEGER NOT NULL DEFAULT 0', 'fail_count INTEGER NOT NULL DEFAULT 0', 'active INTEGER NOT NULL DEFAULT 0', 'upstream_subscription TEXT', 'ping_fail_count INTEGER NOT NULL DEFAULT 0', 'priority INTEGER NOT NULL DEFAULT 100', 'last_success_at INTEGER NOT NULL DEFAULT 0'],
    proxy_subscriptions: ['id TEXT', "url TEXT NOT NULL DEFAULT ''", 'fail_count INTEGER NOT NULL DEFAULT 0', 'last_refresh_at INTEGER NOT NULL DEFAULT 0', 'last_error TEXT', "status TEXT NOT NULL DEFAULT 'active'", 'removed_at INTEGER'],
    proxy_settings: ['key TEXT', 'value TEXT'],
    entry_versions: ['id INTEGER', "task_id TEXT NOT NULL DEFAULT ''", 'idx INTEGER NOT NULL DEFAULT 0', 'target TEXT', 'node_id TEXT', 'selected INTEGER NOT NULL DEFAULT 0', 'created_at INTEGER NOT NULL DEFAULT 0'],
    artifacts: ['id TEXT', 'task_id TEXT', 'task_name TEXT', "file_name TEXT NOT NULL DEFAULT ''", "file_path TEXT NOT NULL DEFAULT ''", "kind TEXT NOT NULL DEFAULT 'final'", 'target_lang TEXT', 'size_bytes INTEGER NOT NULL DEFAULT 0', 'source_file_name TEXT', 'created_at INTEGER NOT NULL DEFAULT 0', 'expires_at INTEGER NOT NULL DEFAULT 0', 'deleted_at INTEGER'],
    app_settings: ['key TEXT', "value TEXT NOT NULL DEFAULT ''", 'updated_at INTEGER NOT NULL DEFAULT 0'],
  };
  for (const [table, cols] of Object.entries(specs)) {
    if (!tableExists(db, table)) continue;
    let existing = new Set<string>();
    try {
      const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name?: unknown }[];
      existing = new Set(rows.map((r) => String(r.name ?? '')));
    } catch {}
    for (const col of cols) {
      const name = col.split(/\s+/)[0] ?? '';
      if (!name || existing.has(name)) continue;
      try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`); } catch {}
      existing.add(name);
    }
  }
  if (tableExists(db, 'glossary')) upgradeGlossaryPk(db);
}
export function runMigrations(db: DatabaseSync): void {
  ensureColumns(db);
  db.exec(MIGRATION_SQL);
  ensureColumns(db);
  seedDefaults(db);
  const currentVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
  for (const m of MIGRATIONS) {
    if (m.version > currentVersion) m.up(db);
  }
  const latest = MIGRATIONS.reduce((a, m) => Math.max(a, m.version), 0);
  if (latest > currentVersion) db.exec(`PRAGMA user_version = ${latest}`);
}