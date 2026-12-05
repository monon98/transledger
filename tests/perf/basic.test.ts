import { describe, it, expect } from 'vitest';
import { hashSource } from '../../src/application/incremental/matcher.js';
import { normalizeText } from '../../src/domain/text/special.js';

describe('perf smoke', () => {
  it('hashes 10000 strings under 1s', () => {
    const t0 = Date.now();
    for (let i = 0; i < 10000; i++) hashSource(`text-${i}`);
    const dt = Date.now() - t0;
    expect(dt).toBeLessThan(1000);
  });
  it('hashes 100000 strings under 5s', () => {
    const t0 = Date.now();
    for (let i = 0; i < 100000; i++) hashSource(`text-${i}`);
    const dt = Date.now() - t0;
    expect(dt).toBeLessThan(5000);
  });
  it('hashes 1000000 strings under 60s', () => {
    const t0 = Date.now();
    for (let i = 0; i < 1000000; i++) hashSource(`text-${i}`);
    const dt = Date.now() - t0;
    expect(dt).toBeLessThan(60000);
  });
  it('normalizes 10000 strings under 1s', () => {
    const t0 = Date.now();
    for (let i = 0; i < 10000; i++) normalizeText(`hello ${i} world`);
    const dt = Date.now() - t0;
    expect(dt).toBeLessThan(1000);
  });
});
