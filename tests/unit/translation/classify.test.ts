import { describe, it, expect } from 'vitest';
import { isNoTranslationText, processSpecialText } from '../../../src/domain/text/special.js';
import { classifyEntry } from '../../../src/domain/translation/classify.js';

/**
 * 纯数字/编号「无需翻译」判定回归测试。
 * 纳入：纯整数/小数/负数/千分位/百分比/纯数字编号串/全数字日期。
 * 不纳入：含字母、货币符号、文字日期、不规范千分位、空格千分位等（保持既有翻译路径）。
 */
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

describe('classifyEntry number kind', () => {
  it('classifies pure numbers/codes as number', () => {
    expect(classifyEntry('42')).toBe('number');
    expect(classifyEntry('-1,234.5%')).toBe('number');
    expect(classifyEntry('2024-01-15')).toBe('number');
    expect(classifyEntry('1-2-3')).toBe('number');
  });

  it('does not classify text-bearing or malformed strings as number', () => {
    expect(classifyEntry('第3章')).not.toBe('number');
    expect(classifyEntry('50% off')).not.toBe('number');
    expect(classifyEntry('12,34')).not.toBe('number');
    expect(classifyEntry('')).toBe('abnormal');
    expect(classifyEntry('hello world this is a normal long enough entry')).toBe('normal');
  });
});

describe('processSpecialText no-translation skip', () => {
  it('skips pure numbers with reason no-translation', () => {
    const r = processSpecialText('1,234', []);
    expect(r.skipped).toBe(true);
    expect(r.reason).toBe('no-translation');
  });

  it('does not skip normal text', () => {
    const r = processSpecialText('hello world', []);
    expect(r.skipped).toBe(false);
  });
});
