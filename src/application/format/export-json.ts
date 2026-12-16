import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface SourceSortedExportRow {
  idx?: unknown;
  source?: unknown;
  target?: unknown;
  state?: unknown;
}

const BUFFER_FLUSH_BYTES = 1024 * 1024;
const YIELD_EVERY_ROWS = 10000;

/**
 * 流式写出 {source: target} 映射 JSON 到文件（pretty 2 空格，与 JSON.stringify(map, null, 2) 字节格式一致，空映射为 {}）。
 *
 * 前置条件：rows 已按 source 字典序（SQL `ORDER BY source COLLATE BINARY, idx`）、同组 idx 升序排列。
 * 同一 source 多行取组内最后一行 resolve 的结果（等价旧 buildExportMap「后写覆盖先写」），
 * resolve(row) 返回 null/空串表示该行不导出（组内已有待输出行时不清除）。键序为 source 字典序。
 * 先写临时文件再 rename 覆盖正式路径，失败清理临时文件、不留半截正式文件。返回实际导出的键数。
 */
export async function writeSourceSortedExportJson(
  filePath: string,
  rows: Iterable<SourceSortedExportRow>,
  resolve: (row: SourceSortedExportRow) => string | null,
): Promise<number> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  let count = 0;
  let pendingSource: string | null = null;
  let pendingTarget = '';
  let buf = '';
  let started = false;

  const flushBuf = async (): Promise<void> => {
    if (!buf) return;
    await fh?.write(buf, null, 'utf-8');
    buf = '';
  };
  const flushPending = async (): Promise<void> => {
    if (pendingSource === null) return;
    if (!started) {
      buf += '{\n';
      started = true;
    } else {
      buf += ',\n';
    }
    buf += `  ${JSON.stringify(pendingSource)}: ${JSON.stringify(pendingTarget)}`;
    count += 1;
    pendingSource = null;
    pendingTarget = '';
    if (buf.length >= BUFFER_FLUSH_BYTES) {
      await flushBuf();
      await new Promise<void>((res) => setImmediate(res));
    }
  };

  try {
    fh = await open(tmpPath, 'w');
    let seen = 0;
    for (const row of rows) {
      const source = String(row.source ?? '');
      if (source !== pendingSource) {
        await flushPending();
      }
      if (source) {
        const resolved = resolve(row);
        if (resolved) {
          pendingSource = source;
          pendingTarget = String(resolved);
        }
      }
      seen += 1;
      if ((seen % YIELD_EVERY_ROWS) === 0) {
        await flushBuf();
        await new Promise<void>((res) => setImmediate(res));
      }
    }
    await flushPending();
    buf += started ? '\n}' : '{}';
    await flushBuf();
    await fh.close();
    fh = null;
    await rename(tmpPath, filePath);
    return count;
  } catch (e) {
    try { await fh?.close(); } catch { /* 已关闭 */ }
    try { await unlink(tmpPath); } catch { /* 已清理 */ }
    throw e;
  }
}
