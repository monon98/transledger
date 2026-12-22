import { describe, it, expect } from 'vitest';
import {
  DEFAULT_LOG_PREFS,
  LOG_FILTER_LEVELS,
  LOG_PAGE_SIZES,
  countLogLevels,
  formatFieldValue,
  formatLogTime,
  normalizeLogPrefs,
  parseLogLine,
  parseLogLines,
  parseLogPrefs,
  parseLogRetentionResponse,
  parseLogRetentionSave,
} from '../../../../web/src/format/log-format.js';

describe('log-format structured parsing', () => {
  it('parses pino fields, keeps extra fields and orders nested values readably', () => {
    const line = '{"level":30,"time":1767225600123,"scope":"scheduler","msg":"任务完成","count":3,"ok":true,"err":{"name":"Error","message":"boom","stack":"Error: boom\\n at x"},"none":null}';
    const entry = parseLogLine(line);
    expect(entry.structured).toBe(true);
    expect(entry.raw).toBe(line);
    expect(entry.level).toBe('info');
    expect(entry.levelNum).toBe(30);
    expect(entry.levelText).toBe('信息');
    expect(entry.time).toBe(1767225600123);
    expect(entry.timeText).toBe(formatLogTime(1767225600123));
    expect(entry.scope).toBe('scheduler');
    expect(entry.message).toBe('任务完成');
    expect(entry.fields).toEqual([
      { key: 'count', value: '3' },
      { key: 'ok', value: 'true' },
      { key: 'err', value: 'Error: boom\nError: boom\n at x' },
      { key: 'none', value: 'null' },
    ]);
  });

  it('prefers the first numeric pino level when a business field reuses level as a string', () => {
    const entry = parseLogLine('{"pid":7,"level":40,"level":"high","msg":"quota low"}');
    expect(entry.level).toBe('warn');
    expect(entry.levelNum).toBe(40);
    expect(entry.levelText).toBe('警告');
    expect(entry.fields.find((f) => f.key === 'level')).toEqual({ key: 'level', value: 'high' });
    expect(entry.fields.some((f) => f.key === 'pid')).toBe(true);
  });

  it('handles string timestamps, missing msg and non-string msg', () => {
    const iso = parseLogLine('{"level":50,"time":"2026-01-02T03:04:05.006Z","msg":"failed"}');
    expect(iso.time).toBe(Date.parse('2026-01-02T03:04:05.006Z'));
    expect(iso.level).toBe('error');
    const epoch = parseLogLine('{"time":"1767323045006","msg":{"a":1}}');
    expect(epoch.time).toBe(1767323045006);
    expect(epoch.message).toBe('{"a":1}');
    expect(epoch.level).toBe('unknown');
    expect(epoch.levelText).toBe('未知级别');
    const empty = parseLogLine('{"level":30,"msg":null}');
    expect(empty.message).toBe('');
    expect(empty.time).toBeNull();
    expect(empty.timeText).toBe('');
  });

  it.each([
    [10, 'trace', '跟踪'],
    [20, 'debug', '调试'],
    [30, 'info', '信息'],
    [40, 'warn', '警告'],
    [50, 'error', '错误'],
    [60, 'fatal', '严重'],
  ])('maps numeric level %i to %s', (num, key, text) => {
    const entry = parseLogLine(`{"level":${num},"msg":"x"}`);
    expect(entry.level).toBe(key);
    expect(entry.levelText).toBe(text);
  });

  it('reports unknown numeric levels and negative values', () => {
    const unusual = parseLogLine('{"level":99,"msg":"x"}');
    expect(unusual.level).toBe('fatal');
    const negative = parseLogLine('{"level":-1,"msg":"x"}');
    expect(negative.level).toBe('unknown');
    expect(negative.levelNum).toBe(-1);
    expect(negative.levelText).toBe('级别 -1');
  });

  it('falls back to raw text for plain, truncated and malformed lines', () => {
    for (const line of ['plain entry', '{bad json}', '[1,2]', '"text"']) {
      const entry = parseLogLine(`${line}\r`);
      expect(entry.raw).toBe(line);
      expect(entry.structured).toBe(false);
      expect(entry.level).toBe('raw');
      expect(entry.levelText).toBe('原始文本');
      expect(entry.message).toBe(line);
      expect(entry.fields).toEqual([]);
    }
    expect(parseLogLine('').message).toBe('');
  });

  it('splits string input and drops blank lines while preserving order', () => {
    const entries = parseLogLines('one\n\n two \r\n{"level":30,"msg":"three"}\n');
    expect(entries.map((e) => e.message)).toEqual(['one', 'two', 'three']);
    expect(entries.map((e) => e.level)).toEqual(['raw', 'raw', 'info']);
    expect(parseLogLines(['a', 'b\nc', ''])).toHaveLength(3);
  });
});

describe('log-format formatting and counts', () => {
  it('formats primitive and object values without leaking Object stringification', () => {
    expect(formatFieldValue('text')).toBe('text');
    expect(formatFieldValue(0)).toBe('0');
    expect(formatFieldValue(false)).toBe('false');
    expect(formatFieldValue(10n)).toBe('10');
    expect(formatFieldValue(null)).toBe('null');
    expect(formatFieldValue(undefined)).toBe('');
    expect(formatFieldValue({ a: [1, 2] })).toBe('{"a":[1,2]}');
    expect(formatFieldValue({ name: 'TypeError', message: 'bad', stack: 'TypeError: bad\n at y' }))
      .toBe('TypeError: bad\nTypeError: bad\n at y');
    expect(formatFieldValue({ stack: 'only stack' })).toBe('Error\nonly stack');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(formatFieldValue(cyclic)).toBe('[object Object]');
  });

  it('formats local time with millisecond padding and rejects invalid values', () => {
    const ms = new Date(2026, 0, 2, 3, 4, 5, 6).getTime();
    expect(formatLogTime(ms)).toBe('2026-01-02 03:04:05.006');
    expect(formatLogTime(Number.NaN)).toBe('');
    expect(formatLogTime(Number.POSITIVE_INFINITY)).toBe('');
  });

  it('counts structured known levels only', () => {
    const entries = parseLogLines([
      '{"level":30,"msg":"a"}',
      '{"level":50,"msg":"b"}',
      '{"level":50,"msg":"c"}',
      '{"level":-1,"msg":"d"}',
      'plain text',
    ]);
    expect(countLogLevels(entries)).toEqual({ trace: 0, debug: 0, info: 1, warn: 0, error: 2, fatal: 0 });
  });
});

describe('log preferences and retention responses', () => {
  it('normalizes valid preferences, ignores unknown keys and truncates search', () => {
    const prefs = normalizeLogPrefs({ pageSize: 50, search: 'x'.repeat(230), level: 'warn', allDates: true, extra: 1 });
    expect(prefs).toEqual({ pageSize: 50, search: 'x'.repeat(200), level: 'warn', allDates: true });
    expect(normalizeLogPrefs(null)).toEqual(DEFAULT_LOG_PREFS);
    expect(normalizeLogPrefs({ pageSize: '100', search: 42, level: 'error', allDates: 'true' }))
      .toEqual({ pageSize: 100, search: '', level: 'error', allDates: false });
  });

  it('accepts only supported page sizes and filter levels', () => {
    for (const size of LOG_PAGE_SIZES) expect(normalizeLogPrefs({ pageSize: size }).pageSize).toBe(size);
    for (const level of LOG_FILTER_LEVELS) expect(normalizeLogPrefs({ level }).level).toBe(level);
    expect(normalizeLogPrefs({ pageSize: 10 }).pageSize).toBe(20);
    expect(normalizeLogPrefs({ level: 'fatal' }).level).toBe('all');
  });

  it('reads stored JSON first and falls back to legacy keys when stored data is corrupt', () => {
    expect(parseLogPrefs('{"pageSize":100,"search":"err","level":"error","allDates":true}', { search: 'old', level: 'warn' }))
      .toEqual({ pageSize: 100, search: 'err', level: 'error', allDates: true });
    expect(parseLogPrefs('{broken', { search: '旧搜索', level: 'debug' }))
      .toEqual({ pageSize: 20, search: '旧搜索', level: 'debug', allDates: false });
    expect(parseLogPrefs(null, { search: 1, level: 'bogus' })).toEqual(DEFAULT_LOG_PREFS);
    expect(parseLogPrefs('{"level":"bogus","search":5}')).toEqual(DEFAULT_LOG_PREFS);
  });

  it('parses retention values from legacy and new save responses', () => {
    expect(parseLogRetentionResponse({ retentionDays: 7 })).toBe(7);
    expect(parseLogRetentionResponse({ retentionDays: 7.9 })).toBe(7);
    expect(parseLogRetentionResponse({ retentionDays: 0 })).toBeNull();
    expect(parseLogRetentionResponse({ retentionDays: '7' })).toBeNull();
    expect(parseLogRetentionResponse(null)).toBeNull();
    expect(parseLogRetentionSave({ ok: true, retentionDays: 14 })).toBe(14);
    expect(parseLogRetentionSave({ retentionDays: 14 })).toBe(14);
    expect(parseLogRetentionSave({ ok: false, retentionDays: 14 })).toBeNull();
    expect(parseLogRetentionSave({ ok: true, retentionDays: -1 })).toBeNull();
  });
});
