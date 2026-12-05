import { describe, it, expect } from 'vitest';
import { structureChecks, semanticChecks } from '../../../src/application/quality/qa-gate.js';

describe('qa gate', () => {
  it('passes valid translation', () => {
    const s = structureChecks('hello {n}', '你好 {n}');
    expect(s.every(c => c.passed)).toBe(true);
    const sem = semanticChecks('hello', '你好');
    expect(sem.every(c => c.passed)).toBe(true);
  });
  it('fails untranslated', () => {
    const sem = semanticChecks('hello', 'hello');
    expect(sem.some(c => !c.passed)).toBe(true);
  });
});
