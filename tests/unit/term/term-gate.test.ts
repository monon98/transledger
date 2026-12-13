import { describe, it, expect } from 'vitest';
import { checkTermGate, containsKeepTerm } from '../../../src/application/term/term-service.js';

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

describe('containsKeepTerm', () => {
  it('ASCII 词条用词边界匹配', () => {
    expect(containsKeepTerm('Add Mana now', 'Add')).toBe(true);
    expect(containsKeepTerm('Address book', 'Add')).toBe(false);
    expect(containsKeepTerm('使用 API 现在', 'API')).toBe(true);
    expect(containsKeepTerm('APIs are useful', 'API')).toBe(false);
    expect(containsKeepTerm('no hit here', 'Add')).toBe(false);
  });
  it('非纯 ASCII 词条退回子串包含', () => {
    expect(containsKeepTerm('打开主菜单', '主菜单')).toBe(true);
    expect(containsKeepTerm('New York City', 'New York')).toBe(true);
    expect(containsKeepTerm('anything', '')).toBe(false);
  });
});
