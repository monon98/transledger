import { describe, it, expect } from 'vitest';
import { matchIncremental, hashSource } from '../../../src/application/incremental/matcher.js';

describe('incremental matcher', () => {
  it('reuses unchanged, translates new, marks removed', () => {
    const old = [{ idx: 0, source: 'a', sourceHash: 'h1', target: 'A' }, { idx: 1, source: 'b', sourceHash: 'h2', target: 'B' }];
    const neu = [{ idx: 0, source: 'a', sourceHash: 'h1' }, { idx: 2, source: 'c', sourceHash: 'h3' }];
    const r = matchIncremental(old as any, neu as any);
    expect(r.reused.length).toBe(1);
    expect(r.toTranslate.length).toBe(1);
    expect(r.removed.length).toBe(1);
  });
  it('hashSource deterministic', () => {
    expect(hashSource('x')).toBe(hashSource('x'));
  });
});
