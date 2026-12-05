/**
 * 应用层：节点服务，管理翻译节点的持久化、启用状态与熔断信息。
 */

import type { DatabaseSync } from 'node:sqlite';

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
  return {
    upsert(n) {
      db.prepare(`INSERT INTO nodes (id,type,enabled,priority,max_chars,batch,adult,config) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET type=excluded.type, enabled=excluded.enabled, priority=excluded.priority,
        max_chars=excluded.max_chars, batch=excluded.batch, adult=excluded.adult, config=excluded.config`)
        .run(n.id, n.type, n.enabled ? 1 : 0, n.priority, n.maxChars, n.batch ? 1 : 0, n.adult ? 1 : 0, JSON.stringify(n.config));
    },
    get(id) {
      const r = db.prepare('SELECT * FROM nodes WHERE id=?').get(id) as any;
      if (!r) return undefined;
      // 熔断状态在内存中维护，此处返回默认 CLOSED
      return { id: r.id, type: r.type, enabled: !!r.enabled, priority: r.priority, maxChars: r.max_chars,
        batch: !!r.batch, adult: !!r.adult, config: r.config ? JSON.parse(r.config) : {},
        circuit: 'CLOSED', cooldownUntil: 0, failureCount: 0 };
    },
    list() {
      return (db.prepare('SELECT * FROM nodes').all() as any[]).map(r => ({
        id: r.id, type: r.type, enabled: !!r.enabled, priority: r.priority, maxChars: r.max_chars,
        batch: !!r.batch, adult: !!r.adult, config: r.config ? JSON.parse(r.config) : {},
        circuit: 'CLOSED', cooldownUntil: 0, failureCount: 0,
      }));
    },
    setEnabled(id, enabled) {
      db.prepare('UPDATE nodes SET enabled=? WHERE id=?').run(enabled ? 1 : 0, id);
    },
    setCircuit() { /* 熔断状态由内存注册表维护，此处不持久化 */ },
    recordFailure() {},
    recordSuccess() {},
  };
}
