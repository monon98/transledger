/**
 * 基础设施层：环境变量校验与类型化访问（启动时 fail-fast）。
 */
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(62163),
  DB_PATH: z.string().min(1).default('data/translate.sqlite'),
  LOG_PATH: z.string().min(1).default('data/daemon.log'),
  // 未显式设置时按模式定默认：production=info（只记重要日志，轻量），development/test=debug（每个操作都记录）
  LOG_LEVEL: z.string().min(1).optional(),
  // 日志轮转单文件上限（字节）：超过后同步轮转流在下一次写入前切分新文件，默认 10MB
  LOG_MAX_BYTES: z.coerce.number().int().positive().default(10 * 1024 * 1024),
  AUTH_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  ADMIN_USER: z.string().min(1).default('admin'),
  ADMIN_PASS: z.string().min(1).default('admin'),
  PROXY_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  TRUST_PROXY: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
}).transform((o) => ({ ...o, LOG_LEVEL: o.LOG_LEVEL ?? (o.NODE_ENV === 'production' ? 'info' : 'debug') }));

const ENV_KEYS = ['NODE_ENV', 'PORT', 'DB_PATH', 'LOG_PATH', 'LOG_LEVEL', 'LOG_MAX_BYTES', 'AUTH_ENABLED', 'ADMIN_USER', 'ADMIN_PASS', 'PROXY_ENABLED', 'TRUST_PROXY'] as const;

let cachedEnv: Env | null = null;
const cachedSource: Record<string, string | undefined> = {};

function envChanged(): boolean {
  if (!cachedEnv) return true;
  for (const key of ENV_KEYS) {
    if (process.env[key] !== cachedSource[key]) return true;
  }
  return false;
}

/**
 * 解析当前 process.env。缓存解析结果，仅在相关环境变量变化时重新解析，以支持测试中动态覆盖环境变量。
 */
export function loadEnv(): Env {
  if (!envChanged()) return Object.freeze({ ...(cachedEnv as Env) }) as Env;
  const parsed = schema.parse(process.env);
  cachedEnv = Object.freeze({ ...parsed }) as Env;
  for (const key of ENV_KEYS) cachedSource[key] = process.env[key];
  return Object.freeze({ ...(cachedEnv as Env) }) as Env;
}

export const env = new Proxy({} as Env, {
  get(_target, prop) {
    return loadEnv()[prop as keyof Env];
  },
}) as Env;

export type Env = z.infer<typeof schema>;
