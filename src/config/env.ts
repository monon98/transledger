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
  // 资源压力门阈值：以内存上限基准（对应 PM2 max_memory_restart 生态配置静态值）的百分比判定三级压力。
  // 默认上限 2048MB（2G），可用 TRANSLATE_MEM_LIMIT_MB 显式覆盖：
  // >=80% 进入高压（暂停新放行）、跌破 65% 解除（滞后防抖）、>=60% 中压（爬坡不递增）。
  // 后续按日志中的 resource pressure 观测事件频次/时长调整这三个百分比。
  TRANSLATE_MEM_LIMIT_MB: z.coerce.number().positive().default(2048),
  // 事件循环延迟门阈值（ms，P95）：中压 250ms 起（爬坡不递增）、高压 1000ms 起（成功也收缩）。
  // 原 50/100ms 太敏感：常规同步查询即让 P95 常态 55–106ms，爬坡长期被跳过/折半（2026-12-15 实测）。
  TRANSLATE_LOOP_MEDIUM_MS: z.coerce.number().positive().default(250),
  TRANSLATE_LOOP_HIGH_MS: z.coerce.number().positive().default(1000),
  TRANSLATE_MEM_PRESSURE_PCT: z.coerce.number().min(1).max(100).default(80),
  TRANSLATE_MEM_RELEASE_PCT: z.coerce.number().min(1).max(100).default(65),
  TRANSLATE_MEM_HOLD_PCT: z.coerce.number().min(1).max(100).default(60),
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
  // Swagger 文档未显式设置时按模式定默认：非生产开启、生产关闭；API_DOCS_ENABLED=false/true 可覆盖
  API_DOCS_ENABLED: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? undefined : v !== 'false')),
  TRUST_PROXY: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  PROXY_IP_RATE_PER_SEC: z.coerce.number().min(0).default(10),
  PROXY_IP_BURST: z.coerce.number().int().positive().default(20),
}).transform((o) => ({
  ...o,
  LOG_LEVEL: o.LOG_LEVEL ?? (o.NODE_ENV === 'production' ? 'info' : 'debug'),
  API_DOCS_ENABLED: o.API_DOCS_ENABLED ?? (o.NODE_ENV !== 'production'),
}));

const ENV_KEYS = ['NODE_ENV', 'PORT', 'DB_PATH', 'LOG_PATH', 'LOG_LEVEL', 'LOG_MAX_BYTES', 'TRANSLATE_MEM_LIMIT_MB', 'TRANSLATE_LOOP_MEDIUM_MS', 'TRANSLATE_LOOP_HIGH_MS', 'TRANSLATE_MEM_PRESSURE_PCT', 'TRANSLATE_MEM_RELEASE_PCT', 'TRANSLATE_MEM_HOLD_PCT', 'AUTH_ENABLED', 'ADMIN_USER', 'ADMIN_PASS', 'PROXY_ENABLED', 'API_DOCS_ENABLED', 'TRUST_PROXY', 'PROXY_IP_RATE_PER_SEC', 'PROXY_IP_BURST'] as const;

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
