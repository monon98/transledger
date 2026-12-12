import { describe, it, expect } from 'vitest';
import { normalizeText, processSpecialText, isNoTranslationText, isPureCodeText, isPascalCaseCommand } from '../../../src/domain/text/special.js';

describe('special text', () => {
  it('normalizes NFC and removes zero-width', () => {
    const t = 'a\u200Bb';
    expect(normalizeText(t)).toBe('ab');
  });
  it('skips empty', () => {
    const r = processSpecialText('   ');
    expect(r.skipped).toBe(true);
  });
});

describe('isNoTranslationText patterns', () => {
  const included = [
    '42', '0', '00123', '+7', '-3', // 纯整数（含正负号、前导零）
    '3.14', '.5', '5.', '-0.001', // 小数
    '1,234', '1,234,567.89', '-1,234.5', // 千分位
    '50%', '12.5%', '12.5 %', '-1,234.5%', // 百分比
    '1-2-3', '001-02', '1.2.3', '1_000_000', '1/2', // 纯数字编号串
    '2024-01-15', '12/31/2024', // 全数字日期
    ' 42 ', '４２', '１，２３４', // 首尾空白、全角数字/逗号
  ];
  it.each(included)('includes %j', (t) => {
    expect(isNoTranslationText(t)).toBe(true);
  });

  const excluded = [
    'A1', 'ABC-123', '1e5', 'v1.2.3', 'No.5', '第3章', // 含字母
    '¥100', '$5', // 货币符号
    '2024年1月1日', 'Jan 1, 2024', // 文字日期
    '12,34', '1,23,456', '1 000', // 不规范/空格千分位
    '50% off', '3.5 stars', 'hello world', // 数字+文字的正常文本
    '1-', '.', '%', '+', '1..2', '', '   ', // 畸形/空
  ];
  it.each(excluded)('excludes %j', (t) => {
    expect(isNoTranslationText(t)).toBe(false);
  });
});

describe('processSpecialText no-translation skip', () => {
  it('skips pure numbers with reason no-translation', () => {
    const r = processSpecialText('1,234');
    expect(r.skipped).toBe(true);
    expect(r.reason).toBe('no-translation');
  });

  it('does not skip normal text', () => {
    const r = processSpecialText('hello world');
    expect(r.skipped).toBe(false);
  });
});

describe('isPureCodeText', () => {
  const included = [
    '```js\nconst x = 1;\n```', // 围栏代码块
    'const x = 1;', 'function foo() {}', 'return x;',
    'if (x > 0) { go(); }', 'x => y', 'player.x = 1;',
  ];
  it.each(included)('includes %j', (t) => {
    expect(isPureCodeText(t)).toBe(true);
  });

  const excluded = [
    'return the sword', 'Please return the sword to me.',
    'return to me', '{name} says hello',
    'Hello world, this is a normal sentence.',
  ];
  it.each(excluded)('excludes %j', (t) => {
    expect(isPureCodeText(t)).toBe(false);
  });
});

describe('isPascalCaseCommand', () => {
  const included = ['GoTo', 'PlaySE', 'ShowMessage', 'USEItem'];
  it.each(included)('includes %j', (t) => {
    expect(isPascalCaseCommand(t)).toBe(true);
  });

  const excluded = ['Hello', 'OK', 'USE_ITEM', 'hello', 'Ab1', 'Show Message', 'A1b'];
  it.each(excluded)('excludes %j', (t) => {
    expect(isPascalCaseCommand(t)).toBe(false);
  });
});

describe('processSpecialText skip reasons', () => {
  it('skips pure code with reason code', () => {
    const r = processSpecialText('const x = 1;');
    expect(r.skipped).toBe(true);
    expect(r.reason).toBe('code');
  });

  it('skips PascalCase command with reason command', () => {
    const r = processSpecialText('GoTo');
    expect(r.skipped).toBe(true);
    expect(r.reason).toBe('command');
  });
});
