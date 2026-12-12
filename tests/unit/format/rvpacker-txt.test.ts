import { describe, expect, it } from 'vitest';
import {
  RVPACKER_IN_GAME_PREFIX,
  buildRvpackerTemplateFromEntries,
  isRvpackerTemplate,
  parseRvpackerTxt,
  renderRvpackerFromEntries,
  renderRvpackerTxt,
  sniffRvpackerTxt,
} from '../../../src/application/format/rvpacker-txt.js';

describe('rvpacker-txt parse', () => {
  it('splits source and target on the first separator', () => {
    const { entries } = parseRvpackerTxt('Hello<#>你好');
    expect(entries).toEqual([{ idx: 0, source: 'Hello', target: '你好' }]);
  });

  it('skips comment lines (never entries) but keeps them in the template', () => {
    const text = '<!>角色名列表\nHello<#>你好\n<!>第二行注释';
    const { entries, template } = parseRvpackerTxt(text);
    expect(entries).toEqual([{ idx: 0, source: 'Hello', target: '你好' }]);
    expect(renderRvpackerTxt(template, new Map())).toBe(text);
  });

  it('comment lines containing the separator are still comments', () => {
    const { entries } = parseRvpackerTxt('<!>note<#>不是译文\nA<#>甲');
    expect(entries).toEqual([{ idx: 0, source: 'A', target: '甲' }]);
  });

  it('imports the IN-GAME DISPLAYED NAME pattern as a normal entry without the prefix in source', () => {
    const text = `${RVPACKER_IN_GAME_PREFIX}Sword<#>剑`;
    const { entries, template } = parseRvpackerTxt(text);
    expect(entries).toEqual([{ idx: 0, source: 'Sword', target: '剑' }]);
    // export preserves the prefix and fills the last slot
    expect(renderRvpackerTxt(template, new Map([[0, '宝剑']]))).toBe(`${RVPACKER_IN_GAME_PREFIX}Sword<#>宝剑`);
  });

  it('uses the last non-empty slot as existing translation (multi-slot reuse)', () => {
    const { entries } = parseRvpackerTxt('A<#>旧一<#>旧二<#>');
    expect(entries).toEqual([{ idx: 0, source: 'A', target: '旧二' }]);
    const second = parseRvpackerTxt('A<#><#><#>\nB<#>仅二<#>');
    expect(second.entries).toEqual([
      { idx: 0, source: 'A' },
      { idx: 1, source: 'B', target: '仅二' },
    ]);
  });

  it('preserves \\# escape markers literally in source and target', () => {
    const { entries } = parseRvpackerTxt('line1\\#line2<#>译一\\#译二');
    expect(entries).toEqual([{ idx: 0, source: 'line1\\#line2', target: '译一\\#译二' }]);
    expect(entries[0]?.source).not.toContain('\n');
    expect(entries[0]?.target).not.toContain('\n');
  });

  it('falls back to whole-line source with empty target when no separator', () => {
    const { entries, template } = parseRvpackerTxt('纯原文行');
    expect(entries).toEqual([{ idx: 0, source: '纯原文行' }]);
    expect(renderRvpackerTxt(template, new Map())).toBe('纯原文行');
    expect(renderRvpackerTxt(template, new Map([[0, '译文']]))).toBe('纯原文行<#>译文');
  });

  it('supports a configurable separator', () => {
    const { entries } = parseRvpackerTxt('Hello<=>你好', { separator: '<=>' });
    expect(entries).toEqual([{ idx: 0, source: 'Hello', target: '你好' }]);
  });
});

describe('rvpacker-txt render', () => {
  it('fills only the last slot and preserves earlier (incl. empty) slots', () => {
    const text = 'A<#>一<#><#>三\nB<#>一<#>二';
    const { template } = parseRvpackerTxt(text);
    const out = renderRvpackerTxt(template, new Map([[0, '新三'], [1, '新二']]));
    expect(out).toBe('A<#>一<#><#>新三\nB<#>一<#>新二');
  });

  it('round-trips untouched lines byte-for-byte (comments, blanks, slots, CRLF)', () => {
    const text = '<!>注释\r\n\r\nHello<#>你好<#>旧<#>\r\nNoSep\r\n';
    const { template } = parseRvpackerTxt(text);
    expect(renderRvpackerTxt(template, new Map())).toBe(text);
  });

  it('renders targets containing real newlines back as \\# (never a raw newline)', () => {
    const { template } = parseRvpackerTxt('A<#>甲');
    const out = renderRvpackerTxt(template, new Map([[0, '一\n二\r\n三']]));
    expect(out).toBe('A<#>一\\#二\\#三');
    expect(out.split('\n')).toHaveLength(1);
  });

  it('keeps \\# in source/target as-is on export', () => {
    const text = '起\\#止<#>start\\#end';
    const { entries, template } = parseRvpackerTxt(text);
    expect(renderRvpackerTxt(template, new Map([[0, entries[0]?.target ?? '']]))).toBe(text);
  });

  it('renders from entries when no template exists', () => {
    const out = renderRvpackerFromEntries([
      { idx: 1, source: 'B', target: '乙' },
      { idx: 0, source: 'A' },
    ]);
    expect(out).toBe('A<#>\nB<#>乙');
    expect(buildRvpackerTemplateFromEntries([{ idx: 0, source: 'A' }]).lines).toHaveLength(1);
  });
});

describe('rvpacker-txt sniff + template guard', () => {
  it('sniffs separator presence and ignores comment-only separators', () => {
    expect(sniffRvpackerTxt('A<#>甲')).toBe(true);
    expect(sniffRvpackerTxt('plain\ntext')).toBe(false);
    expect(sniffRvpackerTxt('<!>only<#>注释')).toBe(false);
    expect(sniffRvpackerTxt(`${RVPACKER_IN_GAME_PREFIX}Sword<#>剑`)).toBe(true);
    expect(sniffRvpackerTxt('a|||b')).toBe(false);
  });

  it('validates templates', () => {
    const { template } = parseRvpackerTxt('A<#>甲');
    expect(isRvpackerTemplate(template)).toBe(true);
    expect(isRvpackerTemplate({ format: 'rvpacker-txt', lines: 'nope' })).toBe(false);
    expect(isRvpackerTemplate(null)).toBe(false);
    expect(isRvpackerTemplate({ ...template, lines: [{ kind: 'bogus' }] })).toBe(false);
  });
});
