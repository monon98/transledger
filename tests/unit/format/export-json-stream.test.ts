import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeSourceSortedExportJson, type SourceSortedExportRow } from '../../../src/application/format/export-json.js';

const dirs: string[] = [];

async function tmpFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'export-json-'));
  dirs.push(dir);
  return join(dir, 'nested', 'out.json');
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const byTarget = (r: SourceSortedExportRow): string | null => (r.state === 'failed' ? null : String(r.target ?? ''));

describe('writeSourceSortedExportJson', () => {
  it('按 source 字典序输出且同组后写覆盖先写', async () => {
    const file = await tmpFile();
    // 输入须已按 source 字节序、idx 升序排列（'10' < 'apple' < 'banana'）
    const rows: SourceSortedExportRow[] = [
      { idx: 9, source: '10', target: '十', state: 'translated' },
      { idx: 1, source: 'apple', target: '苹果', state: 'translated' },
      { idx: 2, source: 'banana', target: '香蕉旧', state: 'translated' },
      { idx: 5, source: 'banana', target: '香蕉', state: 'translated' },
    ];
    const count = await writeSourceSortedExportJson(file, rows, byTarget);
    expect(count).toBe(3);
    const text = await readFile(file, 'utf-8');
    expect(JSON.parse(text)).toEqual({ '10': '十', apple: '苹果', banana: '香蕉' });
    expect(text.indexOf('"apple"')).toBeGreaterThan(text.indexOf('"10"'));
    expect(text.indexOf('"apple"')).toBeLessThan(text.indexOf('"banana"'));
    expect(text).not.toContain('香蕉旧');
  });

  it('空映射输出 {} 且计数为 0', async () => {
    const file = await tmpFile();
    const count = await writeSourceSortedExportJson(file, [], byTarget);
    expect(count).toBe(0);
    expect(await readFile(file, 'utf-8')).toBe('{}');
  });

  it('resolve 返回 null 的组尾行不覆盖组内已有待输出行', async () => {
    const file = await tmpFile();
    const rows: SourceSortedExportRow[] = [
      { idx: 1, source: 'dup', target: '先写', state: 'translated' },
      { idx: 2, source: 'dup', target: '不应出现', state: 'failed' },
    ];
    const count = await writeSourceSortedExportJson(file, rows, byTarget);
    expect(count).toBe(1);
    expect(JSON.parse(await readFile(file, 'utf-8'))).toEqual({ dup: '先写' });
  });

  it('引号、换行与 unicode 源文/译文正确转义往返', async () => {
    const file = await tmpFile();
    const rows: SourceSortedExportRow[] = [
      { idx: 1, source: 'a"b\nc', target: 'x\ny"z', state: 'translated' },
      { idx: 2, source: '龙', target: 'Dragon', state: 'translated' },
    ];
    await writeSourceSortedExportJson(file, rows, byTarget);
    expect(JSON.parse(await readFile(file, 'utf-8'))).toEqual({ 'a"b\nc': 'x\ny"z', '龙': 'Dragon' });
  });
});
