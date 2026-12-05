import { describe, it, expect } from 'vitest';
import { exportTranslated } from '../../../src/application/incremental/export.js';
import { matchIncremental } from '../../../src/application/incremental/matcher.js';

describe('scenario 2/3 incremental (WP3.2)', () => {
  it('exports translated then reuses on new task', () => {
    const oldEntries = [
      { idx: 0, source: 'Hello', sourceHash: 'h0', target: '你好' },
      { idx: 1, source: 'World', sourceHash: 'h1', target: undefined },
    ];
    const exported = exportTranslated(oldEntries as any);
    expect(exported.length).toBe(1);
    expect(exported[0].target).toBe('你好');

    // new task entries include old + new
    const newEntries = [
      { idx: 0, source: 'Hello', sourceHash: 'h0' },
      { idx: 1, source: 'World', sourceHash: 'h1' },
      { idx: 2, source: 'New text', sourceHash: 'h2' },
    ];
    const oldForMatch = exported.map(e => ({ idx: e.idx, source: e.source, sourceHash: e.sourceHash, target: e.target }));
    const r = matchIncremental(oldForMatch as any, newEntries as any);
    expect(r.reused.length).toBe(1);
    expect(r.toTranslate.length).toBe(2);
  });
});