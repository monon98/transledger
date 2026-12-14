/**
 * 基础设施层：结构化日志（pino）。
 * 输出到控制台与 data/daemon.log（LOG_PATH 可覆盖）。文件流为同步轮转流：
 * 单文件超过 LOG_MAX_BYTES 时在下一次写入前同步关句柄、改名（<path>.YYYYMMDD-HHmmss），
 * 再打开新文件继续写——不依赖外部轮转工具，进程被杀时已写日志不丢；轮转文件的
 * 压缩与过期删除由清理任务异步处理（见 cleanup-jobs）。轮转失败一律放行原文件直写，
 * 日志异常不阻断业务。
 */
import pino from 'pino';
import { closeSync, existsSync, mkdirSync, openSync, renameSync, statSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { Writable } from 'node:stream';
import { env } from '../../config/env.js';

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 轮转文件名：<path>.YYYYMMDD-HHmmss（本地时，字典序即时间序） */
export function rotatedLogName(logPath: string, at: Date = new Date()): string {
  const stamp = `${at.getFullYear()}${pad2(at.getMonth() + 1)}${pad2(at.getDate())}-${pad2(at.getHours())}${pad2(at.getMinutes())}${pad2(at.getSeconds())}`;
  return `${logPath}.${stamp}`;
}

/** 同步轮转文件流：持有 fd 同步直写，写前按累计字节数判断是否先轮转。 */
export class RotatingFileStream extends Writable {
  private fd: number;
  private size: number;
  private readonly logPath: string;
  private readonly maxBytes: number;

  constructor(logPath: string, maxBytes: number) {
    super({ highWaterMark: 1 << 20 });
    this.logPath = logPath;
    this.maxBytes = maxBytes;
    mkdirSync(dirname(logPath) || '.', { recursive: true });
    this.fd = openSync(logPath, 'a');
    try { this.size = statSync(logPath).size; } catch { this.size = 0; }
  }

  private rotate(): void {
    closeSync(this.fd);
    let target = rotatedLogName(this.logPath);
    let n = 2;
    while (existsSync(target)) { target = `${rotatedLogName(this.logPath)}.${n}`; n++; }
    renameSync(this.logPath, target);
    this.fd = openSync(this.logPath, 'a');
    this.size = 0;
  }

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, cb: (err?: Error | null) => void): void {
    try {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (this.size > 0 && this.size + buf.length > this.maxBytes) {
        try { this.rotate(); } catch { /* 轮转失败继续用原句柄写，绝不丢日志 */ }
      }
      writeSync(this.fd, buf);
      this.size += buf.length;
    } catch {
      // 直写失败时尝试重开句柄补写一次；仍失败则吞掉（fail-open，业务优先）
      try {
        this.fd = openSync(this.logPath, 'a');
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        writeSync(this.fd, buf);
        this.size += buf.length;
      } catch {}
    }
    cb();
  }

  override _final(cb: (err?: Error | null) => void): void {
    try { closeSync(this.fd); } catch {}
    cb();
  }
}

const logPath = env.LOG_PATH;

export const logger = pino(
  { level: env.LOG_LEVEL, base: { pid: process.pid } },
  pino.multistream([
    { stream: process.stdout },
    { stream: new RotatingFileStream(logPath, env.LOG_MAX_BYTES) },
  ]),
);

export function childLogger(scope: string) {
  return logger.child({ scope });
}
