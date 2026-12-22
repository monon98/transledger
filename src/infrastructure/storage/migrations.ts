/**
 * 基础设施层：版本化迁移与基础 schema。
 */
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_NODES } from './seeds.js';
import { PragmaTableInfoRowSchema } from '../../domain/translation/api-schemas.js';
import { isNoTranslationText } from '../../domain/text/special.js';
import { logSwallowed } from '../logging/logger.js';
import { normalizeTermKey } from '../../domain/term/normalize.js';

export const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  profile TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  target_lang TEXT NOT NULL DEFAULT 'zh-CN'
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
  origin TEXT,
  node_id TEXT,
  attempts INTEGER DEFAULT 0,
  error TEXT,
  duration_ms INTEGER,
  state TEXT NOT NULL DEFAULT 'untranslated',
  state_reason TEXT,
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
CREATE INDEX IF NOT EXISTS idx_ledger_task_state ON ledger(task_id, state);
CREATE INDEX IF NOT EXISTS idx_ledger_task_state_done ON ledger(task_id, state, (target IS NOT NULL AND target != ''));
CREATE TABLE IF NOT EXISTS glossary (
  term TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT,
  task_id TEXT NOT NULL DEFAULT '',
  retranslate INTEGER NOT NULL DEFAULT 0,
  count INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'extracted',
  normalized_key TEXT,
  cluster_id TEXT,
  target_source TEXT NOT NULL DEFAULT 'auto',
  target_node_id TEXT,
  reviewed_at INTEGER,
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
  source_hash TEXT NOT NULL DEFAULT '',
  target TEXT,
  node_id TEXT,
  selected INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_versions_task_idx ON entry_versions(task_id, idx);
CREATE TABLE IF NOT EXISTS entry_backups (
  task_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  target TEXT NOT NULL,
  node_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, idx)
);
CREATE INDEX IF NOT EXISTS idx_entry_backups_task ON entry_backups(task_id);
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
CREATE INDEX IF NOT EXISTS idx_glossary_normalized_key ON glossary(normalized_key);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nodes_priority ON nodes(priority DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(ts);
CREATE TABLE IF NOT EXISTS glossary_translate_jobs (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  status TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  processed INTEGER NOT NULL DEFAULT 0,
  ok_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  reset_count INTEGER NOT NULL DEFAULT 0,
  skipped_manual INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  current_term TEXT,
  error TEXT,
  failures TEXT NOT NULL DEFAULT '[]',
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_glossary_translate_jobs_status ON glossary_translate_jobs(status, started_at DESC);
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
      const alter = (sql: string) => { try { db.exec(sql); } catch (e) { logSwallowed('migrations.ts', e); } };
      for (const col of ["circuit TEXT NOT NULL DEFAULT 'CLOSED'", 'cooldown_until INTEGER NOT NULL DEFAULT 0', 'failure_count INTEGER NOT NULL DEFAULT 0', 'max_concurrent INTEGER NOT NULL DEFAULT 5']) alter(`ALTER TABLE nodes ADD COLUMN ${col}`);
      alter('ALTER TABLE glossary ADD COLUMN task_id TEXT');
      upgradeGlossaryPk(db);
      alter('ALTER TABLE glossary ADD COLUMN count INTEGER NOT NULL DEFAULT 1');
      try { db.exec("UPDATE glossary SET task_id='' WHERE task_id IS NULL"); } catch (e) { logSwallowed('migrations.ts', e); }
      alter('ALTER TABLE glossary ADD COLUMN normalized_key TEXT');
      alter('ALTER TABLE glossary ADD COLUMN cluster_id TEXT');
      alter("ALTER TABLE glossary ADD COLUMN source TEXT NOT NULL DEFAULT 'extracted'");
      // 删除 v1 对 ledger retranslate/retranslated/retranslate_reason 的三条 ALTER（防新鲜库回加死列）
      alter('ALTER TABLE ledger ADD COLUMN source TEXT');
      alter('ALTER TABLE tasks ADD COLUMN delete_after INTEGER');
      alter('ALTER TABLE queue ADD COLUMN preferred_node TEXT');
      alter('ALTER TABLE queue ADD COLUMN priority INTEGER NOT NULL DEFAULT 0');
      alter('ALTER TABLE queue ADD COLUMN avoid_node TEXT');
      for (const col of ['upstream_subscription TEXT', 'ping_fail_count INTEGER NOT NULL DEFAULT 0', 'priority INTEGER NOT NULL DEFAULT 100', 'last_success_at INTEGER NOT NULL DEFAULT 0', 'username TEXT', 'password TEXT']) alter(`ALTER TABLE proxy_endpoints ADD COLUMN ${col}`);
      for (const col of ["fail_count INTEGER NOT NULL DEFAULT 0", "last_refresh_at INTEGER NOT NULL DEFAULT 0", "last_error TEXT", "status TEXT NOT NULL DEFAULT 'active'", "removed_at INTEGER"]) alter(`ALTER TABLE proxy_subscriptions ADD COLUMN ${col}`);
      alter('ALTER TABLE proxy_subscriptions ADD COLUMN id TEXT');
      alter('ALTER TABLE nodes ADD COLUMN last_failure_type TEXT');
      alter('ALTER TABLE tasks ADD COLUMN name TEXT');
      alter('ALTER TABLE tasks ADD COLUMN display_name TEXT');
      for (const col of ['task_name TEXT', 'source_file_name TEXT', 'target_lang TEXT', 'deleted_at INTEGER']) alter(`ALTER TABLE artifacts ADD COLUMN ${col}`);
      seedDefaults(db);
    },
  },
  {
    version: 2,
    up: (db) => {
      // v2 结构迁移：添加 state/state_reason 列与索引（幂等）
      const alter = (sql: string) => { try { db.exec(sql); } catch (e) { logSwallowed('migrations.ts', e); } };
      alter(`ALTER TABLE ledger ADD COLUMN state TEXT NOT NULL DEFAULT 'untranslated'`);
      alter(`ALTER TABLE ledger ADD COLUMN state_reason TEXT`);
      try { db.exec(`CREATE INDEX IF NOT EXISTS idx_ledger_task_state ON ledger(task_id, state)`); } catch (e) { logSwallowed('migrations.ts', e); }
      // 删除旧索引（结构变更、无数据依赖）
      try { db.exec(`DROP INDEX IF EXISTS idx_ledger_retranslate`); } catch (e) { logSwallowed('migrations.ts', e); }
    },
  },
  {
    version: 3,
    up: (db) => {
      // v3 状态拆分：过载的 untranslatable 按 state_reason 拆为 kept_original（保留原文）与 gate_failed（门禁未过）
      const run = (sql: string) => { try { db.exec(sql); } catch (e) { logSwallowed('migrations.ts', e); } };
      run("UPDATE ledger SET state='gate_failed' WHERE state='untranslatable' AND COALESCE(state_reason,'') <> 'keep_original'");
      run("UPDATE ledger SET state='kept_original' WHERE state='untranslatable'");
    },
  },
  {
    version: 4,
    up: (db) => {
      // v4 聚合覆盖索引：/tasks 的 GROUP BY 聚合（含译文非空 SUM）原需逐行回表判断 target，
      // 表达式索引让聚合可全程走索引（幂等，存量库在升级时补齐）。
      try { db.exec(`CREATE INDEX IF NOT EXISTS idx_ledger_task_state_done ON ledger(task_id, state, (target IS NOT NULL AND target != ''))`); } catch (e) { logSwallowed('migrations.ts', e); }
    },
  },
  {
    version: 5,
    up: (db) => {
      // v5 产物指纹列：导出端点按台账指纹命中已生成文件直接下载，跳过重复渲染（见 getLedgerExportFingerprint）。
      try { db.exec(`ALTER TABLE artifacts ADD COLUMN fingerprint TEXT`); } catch (e) { logSwallowed('migrations.ts', e); }
    },
  },
  {
    version: 6,
    up: (db) => {
      // v6 取消 gate_failed 终态：存量 gate_failed/retranslated（待选择）条目改回未翻译、清空翻译版本行、
      // 补队列行待重新领取（新流程下门禁失败会全节点串行遍历、全败统一待选择，存量不再保留旧候选）；受影响任务回 pending。
      const run = (sql: string) => { try { db.exec(sql); } catch (e) { logSwallowed('migrations.ts', e); } };
      run(`UPDATE tasks SET status='pending' WHERE status='done' AND id IN (SELECT task_id FROM ledger WHERE state IN ('gate_failed','retranslated'))`);
      run(`INSERT OR IGNORE INTO queue (task_id, idx, source_hash, status) SELECT task_id, idx, source_hash, 'pending' FROM ledger WHERE state IN ('gate_failed','retranslated')`);
      run(`DELETE FROM entry_versions WHERE (task_id, idx) IN (SELECT task_id, idx FROM ledger WHERE state IN ('gate_failed','retranslated'))`);
      run(`UPDATE ledger SET state='untranslated', state_reason=NULL, error=NULL, target='' WHERE state IN ('gate_failed','retranslated')`);
    },
  },
  {
    version: 7,
    up: (db) => {
      // v7 术语译文来源可追溯：normalized_key 存量补全；target_source 默认 'auto'（不猜测历史人工译文），
      // target_node_id/reviewed_at 由后续人工/自动写入维护。
      try {
        const rows = db.prepare("SELECT rowid AS rid, term FROM glossary WHERE normalized_key IS NULL OR TRIM(normalized_key)=''").all() as Array<{ rid?: unknown; term?: unknown }>;
        const upd = db.prepare('UPDATE glossary SET normalized_key=? WHERE rowid=?');
        for (const r of rows) {
          const key = normalizeTermKey(String(r.term ?? ''));
          if (key && r.rid != null) upd.run(key, Number(r.rid));
        }
      } catch (e) { logSwallowed('migrations.ts', e); }
    },
  },
  {
    version: 8,
    up: (db) => {
      // v8 审计日志筛选索引：按任务/动作筛选后按时间倒序、同毫秒 id 倒序翻页，避免全表排序。
      const run = (sql: string) => { try { db.exec(sql); } catch (e) { logSwallowed('migrations.ts', e); } };
      run(`CREATE INDEX IF NOT EXISTS idx_audit_task_ts ON audit_log(task_id, ts DESC, id DESC)`);
      run(`CREATE INDEX IF NOT EXISTS idx_audit_action_ts ON audit_log(action, ts DESC, id DESC)`);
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
    const cols = PragmaTableInfoRowSchema.array().parse(db.prepare('PRAGMA table_info(glossary)').all());
    const tk = cols.find((c) => String(c.name ?? '') === 'task_id');
    if (tk && tk.notnull === 0) {
      db.exec(`CREATE TABLE glossary_new (term TEXT NOT NULL, kind TEXT NOT NULL, target TEXT, task_id TEXT NOT NULL DEFAULT '', retranslate INTEGER NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'extracted', normalized_key TEXT, cluster_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (term, task_id))`);
      db.exec(`INSERT OR IGNORE INTO glossary_new (term, kind, target, task_id, retranslate, count, source, normalized_key, cluster_id, created_at) SELECT term, kind, target, COALESCE(task_id, ''), retranslate, count, COALESCE(source,'extracted'), normalized_key, cluster_id, created_at FROM glossary`);
      db.exec('DROP TABLE glossary');
      db.exec('ALTER TABLE glossary_new RENAME TO glossary');
      db.exec('CREATE INDEX IF NOT EXISTS idx_glossary_task_id ON glossary(task_id)');
    }
  } catch (e) { logSwallowed('migrations.ts', e); }
  try { db.exec("UPDATE glossary SET task_id='' WHERE task_id IS NULL"); } catch (e) { logSwallowed('migrations.ts', e); }
}

function seedDefaults(db: DatabaseSync): void {
  // 默认设置与种子节点。幂等（INSERT OR IGNORE / 空表才播种），任何 user_version 下都执行，
  // 使已盖戳的旧库也能补齐种子（此前仅 v1 门控执行，盖戳旧库 nodes 为空）。
  try { db.prepare("INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?,?,?)").run('artifactRetentionDays', '7', Date.now()); } catch (e) { logSwallowed('migrations.ts', e); }
  try { db.prepare("INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?,?,?)").run('logRetentionDays', '30', Date.now()); } catch (e) { logSwallowed('migrations.ts', e); }
  try {
    const count = Number((db.prepare('SELECT COUNT(*) AS c FROM nodes').get() as { c?: unknown } | undefined)?.c ?? 0);
    if (count === 0) {
      const stmt = db.prepare('INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES (?,?,?,?,?,?,?,?)');
      for (const n of DEFAULT_NODES) stmt.run(n.id, n.type, n.enabled, n.priority, n.maxChars, n.batch, n.adult, '{}');
    }
  } catch (e) { logSwallowed('migrations.ts', e); }
}

function ensureColumns(db: DatabaseSync): void {
  // 完整列清单愈合（t23）：旧库（user_version=1，Round-1 时代盖戳）跳过门控 v1 时，
  // 非索引列（tasks.name/display_name/delete_after 等）此前仍缺失、DB 实际不可用。
  // 列定义取 MIGRATION_SQL 全量 schema + v1 历史 ALTER；NOT NULL 列给默认值以便对存量行 ALTER。
  // 在 MIGRATION_SQL 执行前后各跑一次：前一次补齐存量旧表（索引依赖列须先于 CREATE INDEX），
  // 后一次补齐由 MIGRATION_SQL 基础 CREATE 建出的表所缺的 v1 后加列。幂等 PRAGMA 门控。
  const specs: Record<string, string[]> = {
    tasks: ['id TEXT', "profile TEXT NOT NULL DEFAULT ''", "status TEXT NOT NULL DEFAULT 'pending'", 'created_at INTEGER NOT NULL DEFAULT 0', 'updated_at INTEGER NOT NULL DEFAULT 0', 'name TEXT', 'display_name TEXT', 'delete_after INTEGER', 'run_started_at INTEGER', 'run_finished_at INTEGER', "target_lang TEXT NOT NULL DEFAULT 'zh-CN'"],
    queue: ["task_id TEXT NOT NULL DEFAULT ''", 'idx INTEGER NOT NULL DEFAULT 0', "source_hash TEXT NOT NULL DEFAULT ''", "status TEXT NOT NULL DEFAULT 'pending'", 'failed_source TEXT', 'preferred_node TEXT', 'priority INTEGER NOT NULL DEFAULT 0', 'avoid_node TEXT'],
    ledger: ["task_id TEXT NOT NULL DEFAULT ''", 'idx INTEGER NOT NULL DEFAULT 0', "source_hash TEXT NOT NULL DEFAULT ''", 'target TEXT', 'source TEXT', 'origin TEXT', 'node_id TEXT', 'attempts INTEGER DEFAULT 0', 'error TEXT', 'duration_ms INTEGER', "state TEXT NOT NULL DEFAULT 'untranslated'", 'state_reason TEXT', 'created_at INTEGER NOT NULL DEFAULT 0', "validate_sig TEXT NOT NULL DEFAULT ''"],
    checkpoint: ["task_id TEXT NOT NULL DEFAULT ''", "stage TEXT NOT NULL DEFAULT ''", "data TEXT NOT NULL DEFAULT ''", "checksum TEXT NOT NULL DEFAULT ''", 'updated_at INTEGER NOT NULL DEFAULT 0'],
    nodes: ['id TEXT', "type TEXT NOT NULL DEFAULT ''", 'enabled INTEGER NOT NULL DEFAULT 0', 'priority INTEGER NOT NULL DEFAULT 0', 'max_chars INTEGER NOT NULL DEFAULT 500', 'max_concurrent INTEGER NOT NULL DEFAULT 5', 'batch INTEGER NOT NULL DEFAULT 1', 'adult INTEGER NOT NULL DEFAULT 0', 'config TEXT', "circuit TEXT NOT NULL DEFAULT 'CLOSED'", 'cooldown_until INTEGER NOT NULL DEFAULT 0', 'failure_count INTEGER NOT NULL DEFAULT 0', 'last_failure_type TEXT'],
    audit_log: ['id TEXT', 'task_id TEXT', "actor TEXT NOT NULL DEFAULT ''", "action TEXT NOT NULL DEFAULT ''", 'target TEXT', 'result TEXT', 'ts INTEGER NOT NULL DEFAULT 0', 'meta TEXT'],
    // glossary.task_id 故意可空添加：触发 upgradeGlossaryPk 的 notnull=0 判定并升级复合主键
    glossary: ["term TEXT NOT NULL DEFAULT ''", "kind TEXT NOT NULL DEFAULT ''", 'target TEXT', 'task_id TEXT', 'retranslate INTEGER NOT NULL DEFAULT 0', 'count INTEGER NOT NULL DEFAULT 1', "source TEXT NOT NULL DEFAULT 'extracted'", 'normalized_key TEXT', 'cluster_id TEXT', "target_source TEXT NOT NULL DEFAULT 'auto'", 'target_node_id TEXT', 'reviewed_at INTEGER', 'created_at INTEGER NOT NULL DEFAULT 0'],
    proxy_endpoints: ['id TEXT', "host TEXT NOT NULL DEFAULT ''", 'port INTEGER NOT NULL DEFAULT 0', "protocol TEXT NOT NULL DEFAULT ''", 'healthy INTEGER NOT NULL DEFAULT 1', 'latency INTEGER NOT NULL DEFAULT -1', 'last_check INTEGER NOT NULL DEFAULT 0', 'fail_count INTEGER NOT NULL DEFAULT 0', 'active INTEGER NOT NULL DEFAULT 0', 'upstream_subscription TEXT', 'ping_fail_count INTEGER NOT NULL DEFAULT 0', 'priority INTEGER NOT NULL DEFAULT 100', 'last_success_at INTEGER NOT NULL DEFAULT 0', 'username TEXT', 'password TEXT'],
    proxy_subscriptions: ['id TEXT', "url TEXT NOT NULL DEFAULT ''", 'fail_count INTEGER NOT NULL DEFAULT 0', 'last_refresh_at INTEGER NOT NULL DEFAULT 0', 'last_error TEXT', "status TEXT NOT NULL DEFAULT 'active'", 'removed_at INTEGER'],
    proxy_settings: ['key TEXT', "value TEXT NOT NULL DEFAULT ''", 'updated_at INTEGER NOT NULL DEFAULT 0'],
    entry_versions: ['id INTEGER', "task_id TEXT NOT NULL DEFAULT ''", 'idx INTEGER NOT NULL DEFAULT 0', 'target TEXT', 'node_id TEXT', 'selected INTEGER NOT NULL DEFAULT 0', 'created_at INTEGER NOT NULL DEFAULT 0', "source_hash TEXT NOT NULL DEFAULT ''"],
    entry_backups: ["task_id TEXT NOT NULL DEFAULT ''", 'idx INTEGER NOT NULL DEFAULT 0', "target TEXT NOT NULL DEFAULT ''", 'node_id TEXT', 'created_at INTEGER NOT NULL DEFAULT 0'],
    artifacts: ['id TEXT', 'task_id TEXT', 'task_name TEXT', "file_name TEXT NOT NULL DEFAULT ''", "file_path TEXT NOT NULL DEFAULT ''", "kind TEXT NOT NULL DEFAULT 'final'", 'target_lang TEXT', 'size_bytes INTEGER NOT NULL DEFAULT 0', 'source_file_name TEXT', 'created_at INTEGER NOT NULL DEFAULT 0', 'expires_at INTEGER NOT NULL DEFAULT 0', 'deleted_at INTEGER', 'fingerprint TEXT'],
    app_settings: ['key TEXT', "value TEXT NOT NULL DEFAULT ''", 'updated_at INTEGER NOT NULL DEFAULT 0'],
    glossary_translate_jobs: ['id TEXT', "scope TEXT NOT NULL DEFAULT ''", "status TEXT NOT NULL DEFAULT 'done'", 'total INTEGER NOT NULL DEFAULT 0', 'processed INTEGER NOT NULL DEFAULT 0', 'ok_count INTEGER NOT NULL DEFAULT 0', 'fail_count INTEGER NOT NULL DEFAULT 0', 'reset_count INTEGER NOT NULL DEFAULT 0', 'skipped_manual INTEGER NOT NULL DEFAULT 0', 'started_at INTEGER NOT NULL DEFAULT 0', 'finished_at INTEGER', 'current_term TEXT', 'error TEXT', "failures TEXT NOT NULL DEFAULT '[]'", 'cancel_requested INTEGER NOT NULL DEFAULT 0', 'updated_at INTEGER NOT NULL DEFAULT 0'],
  };
  for (const [table, cols] of Object.entries(specs)) {
    if (!tableExists(db, table)) continue;
    let existing = new Set<string>();
    try {
      const rows = PragmaTableInfoRowSchema.array().parse(db.prepare(`PRAGMA table_info(${table})`).all());
      existing = new Set(rows.map((r) => String(r.name ?? '')));
    } catch (e) { logSwallowed('migrations.ts', e); }
    for (const col of cols) {
      const name = col.split(/\s+/)[0] ?? '';
      if (!name || existing.has(name)) continue;
      try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`); } catch (e) { logSwallowed('migrations.ts', e); }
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

export interface BackfillReport {
  skipped: boolean;
  ruleCounts: Record<string, number>;
  finalStates: Record<string, number>;
  targetBackfilled: number;
  errorCleared: number;
  channelPendingCleared: number;
  selectedCleared: number;
  queueDeletedTerminal: number;
  queueClaimedToPending: number;
  queueDeletedPendingTerminal: number;
}

/**
 * 一次性回填：按设计 §5 映射表把旧列 (ok/retranslate/retranslated/retranslate_reason/旧 channel)
 * 推导为统一 state/state_reason，并做附带清理（error、queue、channel='pending'、selected 多选）。
 * 仅供停机一次性脚本与 fixture 测试调用，不在启动路径自动执行；旧列不存在时守卫跳过。
 * 已回填行（state 非默认 untranslated）跳过，重复运行幂等。
 */
export function backfillLedgerState(db: DatabaseSync, opts?: { dryRun?: boolean }): BackfillReport {
  const report: BackfillReport = {
    skipped: false,
    ruleCounts: {},
    finalStates: {},
    targetBackfilled: 0,
    errorCleared: 0,
    channelPendingCleared: 0,
    selectedCleared: 0,
    queueDeletedTerminal: 0,
    queueClaimedToPending: 0,
    queueDeletedPendingTerminal: 0,
  };
  const cols = new Set<string>();
  try {
    for (const r of db.prepare('PRAGMA table_info(ledger)').all() as Array<{ name?: unknown }>) cols.add(String(r.name ?? ''));
  } catch { report.skipped = true; return report; }
  const required = ['state', 'state_reason', 'ok', 'retranslate', 'retranslated', 'retranslate_reason', 'target', 'error', 'attempts', 'source'];
  if (required.some((c) => !cols.has(c))) { report.skipped = true; return report; }
  const originCol = cols.has('origin') ? 'origin' : (cols.has('channel') ? 'channel' : '');
  if (!originCol) { report.skipped = true; return report; }

  const key = (taskId: unknown, idx: unknown) => String(taskId ?? '') + '|' + String(Number(idx ?? 0));
  type OldRow = { task_id?: unknown; idx?: unknown; source?: unknown; target?: unknown; channel?: unknown; ok?: unknown; retranslate?: unknown; retranslated?: unknown; retranslate_reason?: unknown; error?: unknown; attempts?: unknown; state?: unknown };
  const rows = db.prepare(`SELECT task_id, idx, source, target, ${originCol} AS channel, ok, retranslate, retranslated, retranslate_reason, error, attempts, state FROM ledger`).all() as OldRow[];

  const queueFailed = new Set<string>();
  const queueRows = (db.prepare('SELECT task_id, idx, status FROM queue').all() as Array<{ task_id?: unknown; idx?: unknown; status?: unknown }>);
  for (const q of queueRows) if (String(q.status ?? '') === 'failed') queueFailed.add(key(q.task_id, q.idx));

  const toSql = (v: unknown): string | number | null => (v == null ? null : (typeof v === 'number' ? v : String(v)));
  // selected 收敛：每 (task,idx) 仅保留 created_at 最新（并列取 id 最大）一行；收敛后映射供规则 8 回填
  type VerRow = { id?: unknown; task_id?: unknown; idx?: unknown; target?: unknown; selected?: unknown; created_at?: unknown };
  let verRows: VerRow[] = [];
  try { verRows = db.prepare('SELECT id, task_id, idx, target, selected, created_at FROM entry_versions').all() as VerRow[]; } catch { verRows = []; }
  const selectedGroups = new Map<string, VerRow[]>();
  for (const v of verRows) {
    if (Number(v.selected ?? 0) !== 1) continue;
    const k = key(v.task_id, v.idx);
    const arr = selectedGroups.get(k) ?? [];
    arr.push(v);
    selectedGroups.set(k, arr);
  }
  const clearIds: Array<number | string> = [];
  const selectedTargetByKey = new Map<string, string>();
  for (const [k, arr] of selectedGroups) {
    const sorted = [...arr].sort((a, b) => (Number(a.created_at ?? 0) - Number(b.created_at ?? 0)) || (Number(a.id ?? 0) - Number(b.id ?? 0)));
    const kept = sorted[sorted.length - 1];
    for (const v of sorted.slice(0, -1)) clearIds.push(toSql(v.id) ?? 0);
    if (kept?.target != null && String(kept.target) !== '') selectedTargetByKey.set(k, String(kept.target));
  }
  report.selectedCleared = clearIds.length;

  const nonEmpty = (v: unknown) => v != null && String(v) !== '';
  const reasonOf = (v: unknown): string => {
    const s = v != null ? String(v) : '';
    return s === '' || s === 'none' ? 'manual' : s;
  };
  type Planned = { taskId: string; idx: number; state: string; reason: string | null; target: string | number | null; channel: string | number | null; error: string | number | null };
  const planned: Planned[] = [];
  const stateByKey = new Map<string, string>();

  for (const r of rows) {
    // 已回填行跳过（state 非迁移默认值的视为已结算，重复运行幂等；规则9 行保持 untranslated 重算结果不变）
    if (String(r.state ?? 'untranslated') !== 'untranslated') {
      const keptState = String(r.state);
      stateByKey.set(key(r.task_id, r.idx), keptState);
      report.finalStates[keptState] = (report.finalStates[keptState] ?? 0) + 1;
      continue;
    }
    const taskId = String(r.task_id ?? '');
    const idx = Number(r.idx ?? 0);
    const k = key(taskId, idx);
    const target = r.target ?? null;
    let state: string;
    let reason: string | null = null;
    let finalTarget: unknown = target;
    let rule = 9;
    if (String(r.channel ?? '') === 'no-translation') {
      if (isNoTranslationText(String(r.source ?? ''))) { state = 'no_translation'; reason = 'numeric'; rule = 1; }
      else { state = 'kept_original'; reason = 'keep_original'; rule = 2; }
    } else if (Number(r.retranslated ?? 0) === 1 && Number(r.retranslate ?? 0) === 0 && Number(r.ok ?? 0) === 1 && nonEmpty(target)) {
      state = 'retranslated'; rule = 3;
    } else if (Number(r.retranslate ?? 0) === 1 && Number(r.retranslated ?? 0) === 0) {
      state = 'needs_retranslate'; reason = reasonOf(r.retranslate_reason); rule = 4;
    } else if (Number(r.retranslate ?? 0) === 1 && Number(r.retranslated ?? 0) === 1) {
      state = 'needs_retranslate'; reason = reasonOf(r.retranslate_reason); rule = 5;
    } else if (Number(r.ok ?? 0) === 0 && (Number(r.attempts ?? 0) > 0 || nonEmpty(r.error) || queueFailed.has(k))) {
      state = 'failed'; rule = 6;
    } else if (Number(r.ok ?? 0) === 1 && nonEmpty(target)) {
      state = 'translated'; rule = 7;
    } else if (Number(r.ok ?? 0) === 1 && !nonEmpty(target) && selectedTargetByKey.has(k)) {
      state = 'translated'; rule = 8; finalTarget = selectedTargetByKey.get(k);
      report.targetBackfilled++;
    } else {
      state = 'untranslated'; rule = 9;
    }
    report.ruleCounts[String(rule)] = (report.ruleCounts[String(rule)] ?? 0) + 1;
    report.finalStates[state] = (report.finalStates[state] ?? 0) + 1;
    stateByKey.set(k, state);
    let finalChannel: unknown = r.channel ?? null;
    if (finalChannel === 'pending') { finalChannel = null; report.channelPendingCleared++; }
    let finalError: unknown = r.error ?? null;
    if (state !== 'failed' && state !== 'kept_original' && finalError != null) { finalError = null; report.errorCleared++; }
    planned.push({ taskId, idx, state, reason, target: toSql(finalTarget), channel: toSql(finalChannel), error: toSql(finalError) });
  }

  const retainedStates = new Set(['untranslated', 'needs_retranslate']);
  for (const q of queueRows) {
    const st = String(q.status ?? '');
    if (st === 'done' || st === 'failed') report.queueDeletedTerminal++;
    else if (st === 'claimed') report.queueClaimedToPending++;
    else if (st === 'pending') {
      const ls = stateByKey.get(key(q.task_id, q.idx));
      if (!ls || !retainedStates.has(ls)) report.queueDeletedPendingTerminal++;
    }
  }

  if (opts?.dryRun) return report;

  const hasOrigin = cols.has('origin'); const hasLegacy = cols.has('channel');
  const upd = hasOrigin && hasLegacy
    ? db.prepare('UPDATE ledger SET state=?, state_reason=?, target=?, channel=?, origin=?, error=? WHERE task_id=? AND idx=?')
    : hasOrigin
      ? db.prepare('UPDATE ledger SET state=?, state_reason=?, target=?, origin=?, error=? WHERE task_id=? AND idx=?')
      : db.prepare('UPDATE ledger SET state=?, state_reason=?, target=?, channel=?, error=? WHERE task_id=? AND idx=?');
  const clearSel = db.prepare('UPDATE entry_versions SET selected=0 WHERE id=?');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const p of planned) { if (hasOrigin && hasLegacy) upd.run(p.state, p.reason, p.target, p.channel, p.channel, p.error, p.taskId, p.idx); else upd.run(p.state, p.reason, p.target, p.channel, p.error, p.taskId, p.idx); }
    for (const id of clearIds) clearSel.run(id);
    db.prepare("DELETE FROM queue WHERE status IN ('done','failed')").run();
    db.prepare("UPDATE queue SET status='pending' WHERE status='claimed'").run();
    const pend = db.prepare("SELECT task_id, idx FROM queue WHERE status='pending'").all() as Array<{ task_id?: unknown; idx?: unknown }>; 
    const delPend = db.prepare('DELETE FROM queue WHERE task_id=? AND idx=?');
    for (const q of pend) {
      const ls = stateByKey.get(key(q.task_id, q.idx));
      if (!ls || !retainedStates.has(ls)) delPend.run(toSql(q.task_id), toSql(q.idx));
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (e) { logSwallowed('migrations.ts', e); }
    throw err;
  }
  return report;
}
