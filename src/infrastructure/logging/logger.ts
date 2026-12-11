/**
 * 基础设施层：结构化日志（pino）。
 * 输出到控制台与 data/daemon.log（LOG_PATH 可覆盖）。
 */
import pino from 'pino';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { env } from '../../config/env.js';

const logPath = env.LOG_PATH;
try { mkdirSync(dirname(logPath), { recursive: true }); } catch {}

export const logger = pino(
  { level: env.LOG_LEVEL, base: { pid: process.pid } },
  pino.multistream([
    { stream: process.stdout },
    { stream: pino.destination({ dest: logPath, sync: true, mkdir: true }) },
  ]),
);

export function childLogger(scope: string) {
  return logger.child({ scope });
}