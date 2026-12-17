import { describe, it, expect } from 'vitest';
import {
  BATCH_SEPARATOR,
  hasHashEscape,
  toSendText,
  restoreHashEscape,
  joinBatch,
  splitBatchResult,
  hasTags,
  protectTags,
  restoreTags,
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

  it('accepts real gtx trailing language code and extra top-level fields', () => {
    const payload = [
      [
        ['英雄打开门', '勇者は扉を開けて、', null, null, 10],
        ['进去吧。', '中へ入っていく。', null, null, 3],
      ],
      null,
      'en',
      null,
      null,
      null,
      1,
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

describe('tag placeholder protection (A+B)', () => {
  it('protects html tags and twine macros, restores verbatim', () => {
    const src = '<small>text</small> and <<if $ready>>go<<endif>> <br>';
    expect(hasTags(src)).toBe(true);
    const prot = protectTags(src);
    expect(prot.tags).toEqual(['<small>', '</small>', '<<if $ready>>', '<<endif>>', '<br>']);
    expect(prot.text).not.toContain('<');
    expect(restoreTags(prot.text, prot.tags)).toBe(src);
  });

  it('no tags stays unchanged', () => {
    expect(hasTags('plain text 1 < 2')).toBe(false);
    const prot = protectTags('plain text');
    expect(prot).toEqual({ text: 'plain text', tags: [] });
    expect(restoreTags('plain text', [])).toBe('plain text');
  });

  it('missing placeholder in returned text is left for QA to catch', () => {
    const prot = protectTags('<b>hello</b>');
    expect(restoreTags('你好', prot.tags)).toBe('你好');
  });
});
