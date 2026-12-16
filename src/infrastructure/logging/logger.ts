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

// 扇出流：无条件转发到 stdout 与轮转文件流。等级门槛只由 logger/子 logger 的 level 控制，
// 不用 pino.multistream——其每个目标流（含子 logger 的克隆流）自带冻结的 level，
// 运行时把等级升到 debug 时克隆流仍按创建时等级拦截，debug 日志写不出去（探针实证）。
class FanoutStream extends Writable {
  private readonly dests: Writable[];
  constructor(dests: Writable[]) {
    super({ highWaterMark: 1 << 20 });
    this.dests = dests;
  }
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, cb: (err?: Error | null) => void): void {
    for (const d of this.dests) { try { d.write(chunk as Buffer); } catch {} }
    cb();
  }
}

const outStream = new FanoutStream([process.stdout, new RotatingFileStream(logPath, env.LOG_MAX_BYTES)]);

export const logger = pino(
  { level: env.LOG_LEVEL, base: { pid: process.pid } },
  outStream,
);

/** 可选日志等级（由弱到强：给设置页与配置校验用） */
export const LOG_LEVELS = ['silent', 'error', 'warn', 'info', 'debug', 'trace'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export function isLogLevel(v: unknown): v is LogLevel {
  return typeof v === 'string' && (LOG_LEVELS as readonly string[]).includes(v);
}

// 已创建的子 logger 注册表：运行时切换等级时逐个同步（pino 子 logger 有各自 level，
// 只改根 logger 不保证已创建子 logger 跟随，故显式维护并同步）
const childLoggers = new Set<pino.Logger>();
let currentLevel: LogLevel = (isLogLevel(env.LOG_LEVEL) ? env.LOG_LEVEL : 'info');

/** 当前生效等级 */
export function getLogLevel(): LogLevel {
  return currentLevel;
}

/** 运行时切换等级（落库设置调用）：根与全部已创建子 logger 即时生效，无需重启。非法等级返回 false 不改动。 */
export function setLogLevel(level: unknown): boolean {
  if (!isLogLevel(level)) return false;
  currentLevel = level;
  try { logger.level = level; } catch {}
  for (const c of childLoggers) { try { c.level = level; } catch {} }
  return true;
}

export function childLogger(scope: string) {
  const child = logger.child({ scope });
  try { child.level = currentLevel; } catch {}
  childLoggers.add(child);
  return child;
}

/** 静默放行点统一落点：空 catch 替换为此调用，失败记 debug 上下文（不阻断业务）。 */
export function logSwallowed(scope: string, e: unknown): void {
  try { logger.debug({ err: e instanceof Error ? e.message : String(e) }, `swallowed error at ${scope}`); } catch {}
}
