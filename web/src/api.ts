import { authToken, isAuthLost, notifyUnauthorized, setToken } from './auth';
import { ApiError, apiErrorFromResponse } from './api-error';
import { parseContentDispositionFilename } from './format/download-format';

/** 带令牌请求收到 401：清除本地令牌并通知外壳回到登录页；不再用硬编码凭据自动重试。 */
function handleUnauthorized() {
  setToken('');
  notifyUnauthorized();
}

export async function apiResponseError(r: Response): Promise<ApiError> {
  let payload: unknown;
  try {
    if (typeof r.text === 'function') {
      const text = await r.text();
      if (text) {
        try { payload = JSON.parse(text); } catch { payload = text; }
      }
    } else if (typeof r.clone === 'function') {
      const text = await r.clone().text();
      if (text) {
        try { payload = JSON.parse(text); } catch { payload = text; }
      }
    }
  } catch {
    // 无法读取响应体时仍保留状态码与状态文本。
  }
  return apiErrorFromResponse(r.status, r.statusText || '', payload);
}

export async function downloadWithAuth(url: string, filename: string) {
  const token = authToken;
  const r = await fetch(url, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
  if (r.status === 401) {
    handleUnauthorized();
    throw await apiResponseError(r);
  }
  if (!r.ok) throw await apiResponseError(r);
  const blob = await r.blob();
  const cd = r.headers.get('content-disposition') || '';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = parseContentDispositionFilename(cd, filename);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export async function api(path: string, opts?: RequestInit & { timeoutMs?: number }) {
  if (isAuthLost()) {
    throw new ApiError('登录已失效，请重新登录', { status: 401, code: 'unauthorized' });
  }
  const o: RequestInit = { ...opts };
  const timeoutMs = (opts as { timeoutMs?: number } | undefined)?.timeoutMs;
  delete (o as { timeoutMs?: unknown }).timeoutMs;
  const headers: Record<string, string> = {};
  Object.assign(headers, o.headers || {});
  o.headers = headers;
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs != null && timeoutMs > 0 && !o.signal) {
    controller = new AbortController();
    o.signal = controller.signal;
    timer = setTimeout(() => controller?.abort(), timeoutMs);
  }
  try {
    if (authToken) headers.Authorization = 'Bearer ' + authToken;
    const r = await fetch(path, o);
    if (r.status === 401) {
      handleUnauthorized();
    }
    if (!r.ok) throw await apiResponseError(r);
    const ct = r.headers.get('content-type') || '';
    return ct.includes('json') ? r.json() : r.text();
  } catch (e) {
    if (controller && e instanceof DOMException && e.name === 'AbortError') {
      throw new ApiError(`请求超时：${Math.round((timeoutMs ?? 0) / 1000)} 秒内未响应（后台服务可能仍在处理或已重启，请查看运行日志）`, { code: 'timeout', cause: e });
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
