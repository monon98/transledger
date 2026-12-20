/**
 * 翻译节点与全局并发写请求的严格校验。
 *
 * 手动校验而非依赖 Fastify/Ajv 默认配置：AJV 会悄悄做类型强转
 * （例如把 "7" 变成 7、把 "true" 变成 true），无法表达这里需要的契约。
 */

export interface NodePatch {
  enabled?: boolean;
  priority?: number;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export const ENTRY_CONCURRENCY_MIN = 1;
export const ENTRY_CONCURRENCY_MAX = 200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 只接受至少含 enabled / priority 之一的 JSON 对象；不转型、不忽略未知字段。 */
export function parseNodePatch(input: unknown): ValidationResult<NodePatch> {
  if (!isPlainObject(input)) return { ok: false, error: 'request body must be a JSON object' };
  for (const key of Object.keys(input)) {
    if (key !== 'enabled' && key !== 'priority') return { ok: false, error: `unknown field: ${key}` };
  }
  const hasEnabled = Object.prototype.hasOwnProperty.call(input, 'enabled');
  const hasPriority = Object.prototype.hasOwnProperty.call(input, 'priority');
  if (!hasEnabled && !hasPriority) return { ok: false, error: 'enabled or priority is required' };
  if (hasEnabled && typeof input.enabled !== 'boolean') {
    return { ok: false, error: 'enabled must be a boolean' };
  }
  if (hasPriority && (typeof input.priority !== 'number' || !Number.isSafeInteger(input.priority))) {
    return { ok: false, error: 'priority must be a safe integer' };
  }
  const value: NodePatch = {};
  if (hasEnabled) value.enabled = input.enabled as boolean;
  if (hasPriority) value.priority = input.priority as number;
  return { ok: true, value };
}

/** 全局并发数：仅接受 JSON 数字 1–200 且为整数，不做取整或钳制。 */
export function parseEntryConcurrencyInput(input: unknown): ValidationResult<number> {
  if (!isPlainObject(input)) return { ok: false, error: 'request body must be a JSON object' };
  for (const key of Object.keys(input)) {
    if (key !== 'value') return { ok: false, error: `unknown field: ${key}` };
  }
  if (!Object.prototype.hasOwnProperty.call(input, 'value')) {
    return { ok: false, error: 'value is required' };
  }
  const value = input.value;
  if (
    typeof value !== 'number'
    || !Number.isInteger(value)
    || value < ENTRY_CONCURRENCY_MIN
    || value > ENTRY_CONCURRENCY_MAX
  ) {
    return { ok: false, error: 'entryConcurrency must be an integer between 1 and 200' };
  }
  return { ok: true, value };
}
