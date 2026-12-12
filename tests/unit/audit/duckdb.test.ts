import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportLedgerForDuckDb } from '../../../src/application/audit/duckdb-export.js';

describe('duckdb export (WP5.4)', () => {
  it('writes jsonl + sql', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const out = join(dir, 'out');
    const r = exportLedgerForDuckDb({ taskId: 't1', rows: [{ idx: 0, sourceHash: 'h', target: 'hi', state: 'translated', nodeId: 'google', attempts: 1, durationMs: 10 }], outDir: out });
    expect(existsSync(r.jsonlPath)).toBe(true);
    expect(existsSync(r.sqlPath)).toBe(true);
    expect(readFileSync(r.jsonlPath, 'utf8')).toContain('"state":"translated"');
    rmSync(dir, { recursive: true, force: true });
  });
});
