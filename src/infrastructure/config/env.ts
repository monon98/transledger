/**
 * 基础设施层：环境变量校验与类型化访问（启动时 fail-fast）。
 */
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DB_PATH: z.string().min(1).default('data/translate.sqlite'),
  LOG_PATH: z.string().min(1).default('data/daemon.log'),
  LOG_LEVEL: z.string().min(1).default('info'),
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
});

/**
 * 解析当前 process.env。每次访问 env 时重新解析，以支持测试中动态覆盖环境变量。
 */
export function loadEnv(): Env {
  return schema.parse(process.env);
}

export const env = new Proxy({} as Env, {
  get(_target, prop) {
    return loadEnv()[prop as keyof Env];
  },
}) as Env;

export type Env = z.infer<typeof schema>;