/**
 * 基础设施层：结构化日志（pino）。
 * 输出到控制台与 data/daemon.log（LOG_PATH 可覆盖）。
 */
import pino from 'pino';
import { mkdirSync } from 'node:fs';

const logPath = process.env.LOG_PATH ?? 'data/daemon.log';
try { mkdirSync('data', { recursive: true }); } catch {}

export const logger = pino(
  { level: process.env.LOG_LEVEL ?? 'info', base: { pid: process.pid } },
  pino.multistream([
    { stream: process.stdout },
    { stream: pino.destination({ dest: logPath, sync: true, mkdir: true }) },
  ]),
);

export function childLogger(scope: string) {
  return logger.child({ scope });
}