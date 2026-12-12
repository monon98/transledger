import { describe, it, expect } from 'vitest';
import {
  BATCH_SEPARATOR,
  hasHashEscape,
  toSendText,
  restoreHashEscape,
  joinBatch,
  splitBatchResult,
} from '../../../src/application/translation/send-text.js';
import { GoogleFreeTranslateResponseSchema } from '../../../src/domain/translation/api-schemas.js';

describe('send-text \\# adaptation (doc27 §4.1/4.3)', () => {
  it('converts literal \\# to a real newline for sending', () => {
    expect(toSendText('勇者は扉を開けて、\\#中へ入っていく。')).toBe('勇者は扉を開けて、\n中へ入っていく。');
    expect(toSendText('a\\#b\\#c')).toBe('a\nb\nc');
    expect(toSendText('plain text')).toBe('plain text');
  });

  it('detects \\# only when present', () => {
    expect(hasHashEscape('a\\#b')).toBe(true);
    expect(hasHashEscape('a\nb')).toBe(false);
    expect(hasHashEscape('a#b')).toBe(false);
  });

  it('restores real newlines to \\# (round-trip)', () => {
    const original = '英雄打开门，\\n进去吧\\#再回头。'.replace('\\n', '\n');
    // 段内真实换行（发送后形态）→ 还原为字面 \#
    expect(restoreHashEscape('英雄打开门，\n进去吧')).toBe('英雄打开门，\\#进去吧');
    expect(restoreHashEscape('a\r\nb\rc\nd')).toBe('a\\#b\\#c\\#d');
    // 往返：原文 \# → 发送 \n → 还原 \#
    expect(restoreHashEscape(toSendText(original))).toBe('英雄打开门，\\#进去吧\\#再回头。');
  });

  it('leaves text without newlines untouched on restore', () => {
    expect(restoreHashEscape('没有换行')).toBe('没有换行');
  });
});

describe('batch #### join/split (doc27 §4.2)', () => {
  it('joins with own-line #### and splits back (incl. embedded newlines)', () => {
    const sendTexts = [toSendText('甲\\#乙'), '丙\n丁', '戊'];
    const combined = joinBatch(sendTexts);
    expect(combined).toBe(`甲\n乙${BATCH_SEPARATOR}丙\n丁${BATCH_SEPARATOR}戊`);
    expect(splitBatchResult(combined)).toEqual(sendTexts);
  });

  it('splits CRLF-boundary responses', () => {
    expect(splitBatchResult('a\r\n####\r\nb')).toEqual(['a', 'b']);
  });

  it('segment count mismatch is detectable (caller falls back per-item)', () => {
    // Bing 式无换行回包：切分段数 != 条目数
    expect(splitBatchResult('三句粘成一段')).toHaveLength(1);
    expect(splitBatchResult(joinBatch(['一', '二', '三']))).toHaveLength(3);
  });
});

describe('GoogleFreeTranslateResponseSchema (doc27 §5.1)', () => {
  it('accepts segments with int and array elements, extraction uses seg[0]', () => {
    const payload = [
      [
        ['英雄打开门', '勇者は扉を開けて、', null, null, 3, null, null, ['x'], ['y']],
        ['进去吧。', '中へ入っていく。', null, null, 3],
      ],
      null,
    ];
    const parsed = GoogleFreeTranslateResponseSchema.parse(payload);
    const first = Array.isArray(parsed) ? parsed[0] : undefined;
    const text = Array.isArray(first)
      ? first.map((seg) => (Array.isArray(seg) && seg[0] != null ? String(seg[0]) : '')).join('')
      : '';
    expect(text).toBe('英雄打开门进去吧。');
  });

  it('still rejects a non-array top level', () => {
    expect(() => GoogleFreeTranslateResponseSchema.parse({ nope: 1 })).toThrow();
  });
});
