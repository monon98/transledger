import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { RotatingFileStream, rotatedLogName } from '../../../src/infrastructure/logging/logger.js';

describe('rotatedLogName', () => {
  it('formats stamp as YYYYMMDD-HHmmss in local time', () => {
    const at = new Date(2026, 0, 2, 3, 4, 5);
    expect(rotatedLogName('/x/daemon.log', at)).toBe('/x/daemon.log.20260102-030405');
  });
});

describe('RotatingFileStream', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('rotates at size threshold without losing or reordering lines', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ts-rotate-'));
    const logPath = join(dir, 'daemon.log');
    const stream = new RotatingFileStream(logPath, 300);
    const lines: string[] = [];
    for (let i = 0; i < 12; i++) {
      const line = `line-${i}`.padEnd(99, 'x') + '\n'; // 100 bytes each
      lines.push(line);
      await new Promise<void>((res, rej) => stream.write(line, (e) => (e ? rej(e) : res())));
    }
    await new Promise<void>((res) => stream.end(() => res()));

    const names = readdirSync(dir).sort();
    const rotated = names.filter((n) => n !== basename(logPath));
    expect(rotated.length).toBeGreaterThanOrEqual(3);
    for (const n of rotated) expect(n).toMatch(/^daemon\.log\.\d{8}-\d{6}/);
    // 轮转文件按文件名字典序即时间序；其后接当前文件，拼接内容必须与写入顺序完全一致
    const restored = [...rotated.map((n) => readFileSync(join(dir!, n), 'utf8')), readFileSync(logPath, 'utf8')].join('');
    expect(restored).toBe(lines.join(''));
    // 每个文件都不得超过阈值（300）太多：同步写前轮转保证单文件 <= 阈值（恰好 300 时下一行触发轮转）
    for (const n of names) expect(statSync(join(dir!, n)).size).toBeLessThanOrEqual(300);
  });

  it('does not rotate a fresh file on first write even if line exceeds threshold', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ts-rotate2-'));
    const logPath = join(dir, 'daemon.log');
    const stream = new RotatingFileStream(logPath, 10);
    const big = 'x'.repeat(500) + '\n';
    await new Promise<void>((res, rej) => stream.write(big, (e) => (e ? rej(e) : res())));
    await new Promise<void>((res) => stream.end(() => res()));
    expect(readdirSync(dir)).toEqual(['daemon.log']);
    expect(readFileSync(logPath, 'utf8')).toBe(big);
  });
});
