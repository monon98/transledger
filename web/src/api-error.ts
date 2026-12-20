/** 从失败响应中提取可操作的后端说明，并保留 HTTP 状态前缀。 */

function compact(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 240);
}

export function extractApiErrorDetail(payload: unknown): string {
  if (typeof payload === 'string') return compact(payload);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return '';
  const body = payload as Record<string, unknown>;
  const message = typeof body.message === 'string' ? compact(body.message) : '';
  const error = typeof body.error === 'string' ? compact(body.error) : '';
  // Fastify 校验响应同时带通用的 error: "Bad Request" 和具体的 message，优先展示后者。
  return message || error;
}

export function formatApiError(status: number, statusText: string, payload?: unknown): string {
  const base = `${status} ${statusText || '请求失败'}`.trim();
  const detail = extractApiErrorDetail(payload);
  return detail ? `${base}：${detail}` : base;
}
