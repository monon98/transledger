import { describe, expect, it } from 'vitest';
import { buildDefaultTaskName, formatTaskStamp, stripFileExtension } from '../../../src/application/task/task-name.js';

describe('task-name', () => {
  const date = new Date(2026, 11, 12, 21, 38, 47); // 本地时间 2026-12-12 21:38:47

  it('strips the file extension (last dot only)', () => {
    expect(stripFileExtension('game.txt')).toBe('game');
    expect(stripFileExtension('my.file.name.json')).toBe('my.file.name');
    expect(stripFileExtension('noext')).toBe('noext');
    expect(stripFileExtension('.hidden')).toBe('.hidden');
    expect(stripFileExtension('  spaced.txt  ')).toBe('spaced');
  });

  it('formats stamp as YYMMDD.hhmmss (13 chars)', () => {
    expect(formatTaskStamp(date)).toBe('261212.213847');
    expect(formatTaskStamp(date)).toHaveLength(13);
  });

  it('builds 原文件名（不含后缀）-YYMMDD.hhmmss', () => {
    expect(buildDefaultTaskName('game.txt', date)).toBe('game-261212.213847');
    expect(buildDefaultTaskName('my.file.json', date)).toBe('my.file-261212.213847');
  });

  it('falls back to task base name when file name is empty', () => {
    expect(buildDefaultTaskName('', date)).toBe('task-261212.213847');
    expect(buildDefaultTaskName(undefined, date)).toBe('task-261212.213847');
    expect(buildDefaultTaskName('   ', date)).toBe('task-261212.213847');
  });
});
