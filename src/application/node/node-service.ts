/**
 * 应用层：节点服务，管理翻译节点的持久化、启用状态与熔断信息。
 */

import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { cachedAll, cachedGet } from '../../infrastructure/storage/statement-cache.js';

/** 熔断器状态。 */
export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

/** 节点记录。 */
export interface NodeRecord {
  id: string;
  type: string;
  enabled: boolean;
  priority: number;
  maxChars: number;
  batch: boolean;
  adult: boolean;
  config: Record<string, unknown>;
  circuit: CircuitState;
  cooldownUntil: number;
  failureCount: number;
}

/** 节点服务接口。 */
export interface NodeService {
  upsert(n: NodeRecord): void;
  get(id: string): NodeRecord | undefined;
  list(): NodeRecord[];
  setEnabled(id: string, enabled: boolean): void;
  setCircuit(id: string, state: CircuitState, cooldownUntil?: number): void;
  recordFailure(id: string): void;
  recordSuccess(id: string): void;
}

/**
 * 创建基于 SQLite 的节点服务。
 * @param db SQLite 数据库连接。
 * @returns 节点服务实例。
 */
export function createNodeService(db: DatabaseSync): NodeService {
  const rowToRecord = (r: { id: unknown; type: unknown; enabled: unknown; priority: unknown; max_chars: unknown; batch: unknown; adult: unknown; config: unknown; circuit?: unknown; cooldown_until?: unknown; failure_count?: unknown }): NodeRecord => ({
    id: String(r.id), type: String(r.type), enabled: !!r.enabled, priority: Number(r.priority ?? 0), maxChars: Number(r.max_chars ?? 0),
    batch: !!r.batch, adult: !!r.adult, config: r.config ? (() => { const p = z.record(z.unknown()).safeParse(JSON.parse(String(r.config))); return p.success ? p.data : {}; })() : {},
    circuit: (r.circuit as CircuitState | undefined) ?? 'CLOSED',
    cooldownUntil: Number(r.cooldown_until ?? 0),
    failureCount: Number(r.failure_count ?? 0),
  });
  return {
    upsert(n) {
      db.prepare(`INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config,circuit,cooldown_until,failure_count) VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET type=excluded.type, enabled=excluded.enabled, priority=excluded.priority,
        max_chars=excluded.max_chars, batch=excluded.batch, adult=excluded.adult, config=excluded.config,
        circuit=excluded.circuit, cooldown_until=excluded.cooldown_until, failure_count=excluded.failure_count`)
        .run(n.id, n.type, n.enabled ? 1 : 0, n.priority, n.maxChars, n.batch ? 1 : 0, n.adult ? 1 : 0, JSON.stringify(n.config), n.circuit, n.cooldownUntil, n.failureCount);
    },
    get(id) {
      const r = cachedGet<Parameters<typeof rowToRecord>[0]>(db, 'SELECT * FROM nodes WHERE id=?', id);
      if (!r) return undefined;
      return rowToRecord(r);
    },
    list() {
      return cachedAll<Parameters<typeof rowToRecord>[0]>(db, 'SELECT * FROM nodes').map(rowToRecord);
    },
    setEnabled(id, enabled) {
      db.prepare('UPDATE nodes SET enabled=? WHERE id=?').run(enabled ? 1 : 0, id);
    },
    setCircuit(id, state, cooldownUntil = 0) {
      db.prepare('UPDATE nodes SET circuit=?, cooldown_until=? WHERE id=?').run(state, cooldownUntil, id);
    },
    recordFailure(id) {
      db.prepare('UPDATE nodes SET failure_count = failure_count + 1, circuit = CASE WHEN failure_count + 1 >= 3 THEN ? ELSE circuit END WHERE id=?').run('OPEN', id);
    },
    recordSuccess(id) {
      db.prepare('UPDATE nodes SET failure_count = 0, circuit = ? WHERE id=?').run('CLOSED', id);
    },
  };
}
