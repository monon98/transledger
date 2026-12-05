import { describe, bench } from 'vitest';
import { createHash } from 'node:crypto';

describe('perf hash (WP5.3)', () => {
  bench('hashSource 1e4', () => {
    for (let i = 0; i < 10000; i++) createHash('sha256').update(`text-${i}`).digest('hex');
  });
});