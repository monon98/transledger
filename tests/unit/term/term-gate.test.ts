import { describe, it, expect } from 'vitest';
import { checkTermGate } from '../../../src/application/term/term-service.js';

describe('term gate', () => {
  it('passes when keep terms preserved', () => {
    const terms = [{ term: 'API', translation: 'API', kind: 'keep' as const }];
    const r = checkTermGate('use API now', '使用 API 现在', terms);
    expect(r.ok).toBe(true);
  });
  it('fails when keep term missing', () => {
    const terms = [{ term: 'API', translation: 'API', kind: 'keep' as const }];
    const r = checkTermGate('use API now', '使用 现在', terms);
    expect(r.ok).toBe(false);
    expect(r.violations.length).toBe(1);
  });
});
