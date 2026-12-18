import { describe, it, expect } from 'vitest';
import { checkNameZh, formatCheckCounts, formatCheckErrorList } from '../../../web/src/utils.js';

describe('validation check labels', () => {
  it('maps known and parameterized check names to readable text', () => {
    expect(checkNameZh('term-gate')).toBe('术语门禁未过');
    expect(checkNameZh('translated')).toBe('译文未完成');
    expect(checkNameZh('english-residue')).toBe('残留英文过多');
    expect(checkNameZh('contains-fixed-Mar')).toBe('固定术语「Mar」未保留');
    expect(checkNameZh('no-untranslated-TODO')).toBe('残留未翻译标记「TODO」');
    expect(checkNameZh('unknown-check')).toBe('其他校验项');
    expect(checkNameZh('')).toBe('');
  });

  it('formats byCheck counts without exposing code keys', () => {
    const text = formatCheckCounts({
      'term-gate': 627,
      'contains-fixed-Mar': 118,
      translated: 18,
      'english-residue': 16,
      'no-untranslated-TODO': 2,
      ignored: 0,
    });
    expect(text).toBe('术语门禁未过 627 次、固定术语「Mar」未保留 118 次、译文未完成 18 次、残留英文过多 16 次、残留未翻译标记「TODO」 2 次');
    expect(text).not.toContain('term-gate');
    expect(text).not.toContain('contains-fixed');
  });

  it('formats comma-separated row errors and collapses duplicates', () => {
    expect(formatCheckErrorList('term-gate,contains-fixed-Mar,term-gate')).toBe('术语门禁未过 2 次、固定术语「Mar」未保留');
    expect(formatCheckErrorList('')).toBe('');
  });
});
