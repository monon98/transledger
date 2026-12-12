import { describe, expect, it } from 'vitest';
import {
  TXT_DEFAULT_SEPARATOR,
  TXT_IN_GAME_PREFIX,
  TXT_PIPE_SEPARATOR,
  buildTxtTemplateFromEntries,
  detectTxtSeparator,
  isTxtTemplate,
  parseTxt,
  renderTxt,
  renderTxtFromEntries,
  sniffTxt,
} from '../../../src/application/format/txt.js';

describe('txt parse (<#>)', () => {
  it('splits source and target on the first separator', () => {
    const { entries } = parseTxt('Hello<#>你好');
    expect(entries).toEqual([{ idx: 0, source: 'Hello', target: '你好' }]);
  });

  it('skips comment lines (never entries) but keeps them in the template', () => {
    const text = '<!>角色名列表\nHello<#>你好\n<!>第二行注释';
    const { entries, template } = parseTxt(text);
    expect(entries).toEqual([{ idx: 0, source: 'Hello', target: '你好' }]);
    // raw 行逐字原样；词条行按台账译文渲染（此处以导入译文回填 → 与原文一致）
    expect(renderTxt(template, new Map([[0, '你好']]))).toBe(text);
  });

  it('comment lines containing the separator are still comments', () => {
    const { entries } = parseTxt('<!>note<#>不是译文\nA<#>甲');
    expect(entries).toEqual([{ idx: 0, source: 'A', target: '甲' }]);
  });

  it('imports the IN-GAME DISPLAYED NAME pattern as a normal entry without the prefix in source', () => {
    const text = `${TXT_IN_GAME_PREFIX}Sword<#>剑`;
    const { entries, template } = parseTxt(text);
    expect(entries).toEqual([{ idx: 0, source: 'Sword', target: '剑', inGame: true }]);
    // export preserves the prefix and fills the ledger target after the separator
    expect(renderTxt(template, new Map([[0, '宝剑']]))).toBe(`${TXT_IN_GAME_PREFIX}Sword<#>宝剑`);
  });

  it('uses the last non-empty slot as existing translation (multi-slot reuse)', () => {
    const { entries } = parseTxt('A<#>旧一<#>旧二<#>');
    expect(entries).toEqual([{ idx: 0, source: 'A', target: '旧二' }]);
    const second = parseTxt('A<#><#><#>\nB<#>仅二<#>');
    expect(second.entries).toEqual([
      { idx: 0, source: 'A' },
      { idx: 1, source: 'B', target: '仅二' },
    ]);
  });

  it('preserves \\# escape markers literally in source and target', () => {
    const { entries } = parseTxt('line1\\#line2<#>译一\\#译二');
    expect(entries).toEqual([{ idx: 0, source: 'line1\\#line2', target: '译一\\#译二' }]);
    expect(entries[0]?.source).not.toContain('\n');
    expect(entries[0]?.target).not.toContain('\n');
  });

  it('does NOT collect lines without a separator (template preserves them)', () => {
    const { entries, template } = parseTxt('纯原文行');
    expect(entries).toEqual([]);
    expect(renderTxt(template, new Map())).toBe('纯原文行');
    // 即使 targets 里有同 idx（不会发生于真实导出）也保持原样：raw 行永不回填
    expect(renderTxt(template, new Map([[0, '译文']]))).toBe('纯原文行');
  });

  it('does NOT collect lines whose pre-separator segment is trim-empty', () => {
    const { entries, template } = parseTxt('  <#>\n<#>译文\nA<#>甲');
    expect(entries).toEqual([{ idx: 0, source: 'A', target: '甲' }]);
    expect(renderTxt(template, new Map([[0, '乙']]))).toBe('  <#>\n<#>译文\nA<#>乙');
  });

  it('supports a configurable separator', () => {
    const { entries } = parseTxt('Hello<=>你好', { separator: '<=>' });
    expect(entries).toEqual([{ idx: 0, source: 'Hello', target: '你好' }]);
  });
});

describe('txt parse (||| shares eligibility with <#>)', () => {
  it('parses pipe structure and preserves non-matching lines', () => {
    const text = '<!>注释\nHello|||你好\n无分隔符行\n|||空首段\nWorld|||';
    const { entries, template } = parseTxt(text, { separator: TXT_PIPE_SEPARATOR });
    expect(entries).toEqual([
      { idx: 0, source: 'Hello', target: '你好' },
      { idx: 1, source: 'World' },
    ]);
    const out = renderTxt(template, new Map([[0, '您好'], [1, '世界']]));
    expect(out).toBe('<!>注释\nHello|||您好\n无分隔符行\n|||空首段\nWorld|||世界');
  });

  it('multi-slot pipe lines discard original slots on render', () => {
    const { entries, template } = parseTxt('A|||旧一|||旧二', { separator: TXT_PIPE_SEPARATOR });
    expect(entries).toEqual([{ idx: 0, source: 'A', target: '旧二' }]);
    expect(renderTxt(template, new Map([[0, '新']]))).toBe('A|||新');
    expect(renderTxt(template, new Map())).toBe('A|||');
  });
});

describe('txt render', () => {
  it('discards all original translation slots, filling only the ledger target', () => {
    const text = 'A<#>一<#><#>三\nB<#>一<#>二';
    const { template } = parseTxt(text);
    const out = renderTxt(template, new Map([[0, '新三'], [1, '新二']]));
    expect(out).toBe('A<#>新三\nB<#>新二');
  });

  it('writes an empty slot when there is no ledger target', () => {
    const { template } = parseTxt('A<#>旧译');
    expect(renderTxt(template, new Map())).toBe('A<#>');
  });

  it('round-trips untouched (raw) lines byte-for-byte (comments, blanks, CRLF)', () => {
    const text = '<!>注释\r\n\r\nNoSep\r\n';
    const { entries, template } = parseTxt(text);
    expect(entries).toEqual([]);
    expect(renderTxt(template, new Map())).toBe(text);
  });

  it('renders targets containing real newlines back as \\# (never a raw newline)', () => {
    const { template } = parseTxt('A<#>甲');
    const out = renderTxt(template, new Map([[0, '一\n二\r\n三']]));
    expect(out).toBe('A<#>一\\#二\\#三');
    expect(out.split('\n')).toHaveLength(1);
  });

  it('keeps \\# in source/target as-is on export', () => {
    const text = '起\\#止<#>start\\#end';
    const { entries, template } = parseTxt(text);
    expect(renderTxt(template, new Map([[0, entries[0]?.target ?? '']]))).toBe(text);
  });

  it('renders from entries when no template exists', () => {
    const out = renderTxtFromEntries([
      { idx: 1, source: 'B', target: '乙' },
      { idx: 0, source: 'A' },
    ]);
    expect(out).toBe('A<#>\nB<#>乙');
    // 显式分隔符时按该结构渲染（txt-|||）
    const pipeOut = renderTxtFromEntries([{ idx: 0, source: 'A', target: '甲' }], { separator: TXT_PIPE_SEPARATOR });
    expect(pipeOut).toBe('A|||甲');
    expect(buildTxtTemplateFromEntries([{ idx: 0, source: 'A' }]).lines).toHaveLength(1);
  });
});

describe('txt sniff + detect + template guard', () => {
  it('sniffs eligible entry lines and ignores comment-only separators', () => {
    expect(sniffTxt('A<#>甲')).toBe(true);
    expect(sniffTxt('plain\ntext')).toBe(false);
    expect(sniffTxt('<!>only<#>注释')).toBe(false);
    expect(sniffTxt(`${TXT_IN_GAME_PREFIX}Sword<#>剑`)).toBe(true);
    expect(sniffTxt('a|||b')).toBe(false);
    expect(sniffTxt('a|||b', TXT_PIPE_SEPARATOR)).toBe(true);
    expect(TXT_DEFAULT_SEPARATOR).toBe('<#>');
  });

  it('detects three-structure separator by stored eligibility (<#> preferred)', () => {
    expect(detectTxtSeparator('A<#>甲')).toBe('<#>');
    expect(detectTxtSeparator('A|||甲\n<!>x<#>注释')).toBe('|||');
    expect(detectTxtSeparator('plain\ntext')).toBeNull();
    expect(detectTxtSeparator('|||空首段')).toBeNull();
  });

  it('validates templates incl. legacy rvpacker-txt persisted format', () => {
    const { template } = parseTxt('A<#>甲');
    expect(template.format).toBe('txt');
    expect(isTxtTemplate(template)).toBe(true);
    expect(isTxtTemplate({ ...template, format: 'rvpacker-txt' })).toBe(true);
    expect(isTxtTemplate({ format: 'rvpacker-txt', lines: 'nope' })).toBe(false);
    expect(isTxtTemplate(null)).toBe(false);
    expect(isTxtTemplate({ ...template, lines: [{ kind: 'bogus' }] })).toBe(false);
    // 历史模板（hasSeparator=false 的词条行）仍可渲染：补分隔符+台账译文
    const legacy = { format: 'rvpacker-txt', separator: '<#>', eol: '\n', lines: [{ kind: 'entry', idx: 0, prefix: '', segments: ['原文'], hasSeparator: false }] } as const;
    expect(isTxtTemplate(legacy)).toBe(true);
    expect(renderTxt(legacy, new Map([[0, '译文']]))).toBe('原文<#>译文');
  });
});
