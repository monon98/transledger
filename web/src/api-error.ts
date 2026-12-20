/**
 * 前端统一请求错误：HTTP 非 2xx 与 HTTP 200 业务失败使用同一种 ApiError。
 * 兼容现有后端形状，不要求接口同时迁移状态码；调用方只需 assertApiSuccess。
 */

function compact(value: string, limit = 240): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, limit);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function extractApiErrorDetail(payload: unknown): string {
  if (typeof payload === 'string') return compact(payload);
  const body = asRecord(payload);
  if (!body) return '';
  const message = typeof body.message === 'string' ? compact(body.message) : '';
  const error = typeof body.error === 'string' ? compact(body.error) : '';
  // Fastify 校验响应同时带通用的 error: "Bad Request" 和具体的 message，优先展示后者。
  return message || error;
}

export function extractApiErrorCode(payload: unknown): string {
  const body = asRecord(payload);
  if (!body) return '';
  if (typeof body.code === 'string' && body.code.trim()) return compact(body.code, 80);
  // 旧任务接口用 ok:false + error 作为机器可读原因（如 task-state-changed/use-run）。
  if (body.ok === false && typeof body.error === 'string' && body.error.trim()) return compact(body.error, 80);
  return '';
}

export function formatApiError(status: number, statusText: string, payload?: unknown): string {
  const base = `${status} ${statusText || '请求失败'}`.trim();
  const detail = extractApiErrorDetail(payload);
  return detail ? `${base}：${detail}` : base;
}

export interface ApiErrorInit {
  status?: number;
  code?: string;
  detail?: string;
  payload?: unknown;
  cause?: unknown;
}

/** 网络层、HTTP 层与业务层失败的结构化表示；message 可直接展示。 */
export class ApiError extends Error {
  readonly status?: number;
  readonly code: string;
  readonly detail: string;
  readonly payload?: unknown;

  constructor(message: string, init: ApiErrorInit = {}) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code || '';
    this.detail = init.detail || '';
    this.payload = init.payload;
  }
}

/** 将非 2xx 响应转换为带状态码、业务码与原始载荷的 ApiError。 */
export function apiErrorFromResponse(status: number, statusText: string, payload?: unknown): ApiError {
  return new ApiError(formatApiError(status, statusText, payload), {
    status,
    code: extractApiErrorCode(payload),
    detail: extractApiErrorDetail(payload),
    payload,
  });
}

/**
 * 识别 HTTP 200 响应内的业务失败。ok:false 即使没有 error/message 也视为失败；
 * 其他响应沿用非空 error 的兼容契约（如重译接口的 { error, changed }）。
 */
export function extractApiFailureMessage(payload: unknown): string {
  const body = asRecord(payload);
  if (!body) return '';
  const message = typeof body.message === 'string' ? compact(body.message) : '';
  const error = typeof body.error === 'string'
    ? compact(body.error)
    : body.error !== undefined && body.error !== null && body.error !== ''
      ? extractApiErrorDetail(body.error)
      : '';
  if (body.ok !== false && !error) return '';
  return message || error || '操作失败';
}

export function assertApiSuccess<T>(payload: T): T {
  const message = extractApiFailureMessage(payload);
  if (!message) return payload;
  throw new ApiError(message, {
    code: extractApiErrorCode(payload),
    detail: message,
    payload,
  });
}
