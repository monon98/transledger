import type { DatabaseSync } from 'node:sqlite';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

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

export interface NodeService {
  upsert(n: NodeRecord): void;
  get(id: string): NodeRecord | undefined;
  list(): NodeRecord[];
  setEnabled(id: string, enabled: boolean): void;
  setCircuit(id: string, state: CircuitState, cooldownUntil?: number): void;
  recordFailure(id: string): void;
  recordSuccess(id: string): void;
}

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
    setCircuit() { /* persisted via audit; in-memory state in registry */ },
    recordFailure() {},
    recordSuccess() {},
  };
}
