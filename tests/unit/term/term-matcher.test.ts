import { describe, it, expect } from 'vitest';
import { containsTerm, replaceTermMatches, termMatchRegex } from '../../../src/domain/term/term-matcher.js';

describe('unified case-sensitive term matcher', () => {
  it('matches case-sensitively', () => {
    expect(containsTerm('Riley smiled', 'Riley')).toBe(true);
    expect(containsTerm('riley smiled', 'Riley')).toBe(false);
    expect(containsTerm('用 US 表示', 'us')).toBe(false);
  });

  it('uses ASCII word boundaries only on ASCII word-char edges', () => {
    expect(containsTerm("Robert's book", 'Robert')).toBe(true);
    expect(containsTerm('Professor Roberts', 'Robert')).toBe(false);
    expect(containsTerm('Tiffany', 'Tiff')).toBe(false);
    expect(containsTerm('New York City', 'New York')).toBe(true);
    expect(containsTerm('打开主菜单页面', '主菜单')).toBe(true);
    expect(containsTerm('Nice to meet you Mariana', 'Maria')).toBe(false);
  });

  it('treats regex metacharacters literally', () => {
    expect(containsTerm('value is a.b', 'a.b')).toBe(true);
    expect(containsTerm('value is axb', 'a.b')).toBe(false);
    expect(containsTerm('path C++ here', 'C++')).toBe(true);
  });

  it('replaceTermMatches replaces all exact matches and reports count', () => {
    const res = replaceTermMatches('Emma met Emma; emma stayed', 'Emma', () => '⟦T1⟧');
    expect(res).toEqual({ text: '⟦T1⟧ met ⟦T1⟧; emma stayed', count: 2 });
  });

  it('termMatchRegex is case-sensitive and global', () => {
    expect(termMatchRegex('Riley').flags).toBe('g');
    expect(termMatchRegex('Riley').test('riley')).toBe(false);
  });
});
