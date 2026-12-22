// Web console authentication helpers: session probe, explicit login, logout and token storage.
export interface AuthSession {
  authEnabled: boolean;
  authenticated: boolean;
}

export type LoginErrorCode = 'invalid' | 'locked' | 'server' | 'network';

export interface LoginResult {
  ok: boolean;
  status: number;
  error?: string;
  code?: LoginErrorCode;
  expiresAt?: number;
}

export let authToken = '';
try { authToken = localStorage.getItem('authToken') || ''; } catch (_) {}

// 401 后锁存到重新写入新令牌：后台 WS 重连、轮询和 API 调用据此静默停止。
let authLost = false;
export function isAuthLost(): boolean { return authLost; }

export function setToken(t: string) {
  authToken = t || '';
  if (authToken) authLost = false;
  try {
    if (authToken) localStorage.setItem('authToken', authToken);
    else localStorage.removeItem('authToken');
  } catch (_) {}
}

/** 当前内存中的登录令牌（不发起网络请求；无令牌时为空串）。 */
export function getToken(): string {
  return authToken;
}

let unauthorizedHandler: (() => void) | null = null;

/** 注册 401 回调：带令牌的请求被服务端判定未授权时触发（只保留最后一个处理器）。 */
export function onUnauthorized(handler: (() => void) | null) {
  unauthorizedHandler = handler;
}

export function notifyUnauthorized() {
  authLost = true;
  if (unauthorizedHandler) unauthorizedHandler();
}

/** 查询会话状态。网络或服务异常时抛出，由启动门禁显示登录页并提示无法连接。 */
export async function fetchSession(): Promise<AuthSession> {
  const token = authToken;
  const r = await fetch('/auth/session', { headers: token ? { Authorization: 'Bearer ' + token } : {} });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = (await r.json()) as { authEnabled?: unknown; authenticated?: unknown };
  return { authEnabled: !!j?.authEnabled, authenticated: !!j?.authenticated };
}

/** 用显式输入的用户名和口令登录；成功后保存 token。不再使用任何硬编码默认凭据。 */
export async function login(username: string, password: string): Promise<LoginResult> {
  try {
    const r = await fetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (r.ok) {
      let j: { token?: unknown; expiresAt?: unknown } | null = null;
      try { j = await r.json(); } catch (_) {}
      if (j && typeof j.token === 'string' && j.token) {
        setToken(j.token);
        return { ok: true, status: r.status, expiresAt: typeof j.expiresAt === 'number' ? j.expiresAt : undefined };
      }
      return { ok: false, status: r.status, code: 'server', error: '登录响应异常，请稍后重试' };
    }
    if (r.status === 401) return { ok: false, status: 401, code: 'invalid', error: '用户名或密码错误' };
    if (r.status === 429) return { ok: false, status: 429, code: 'locked', error: '登录失败次数过多，请 15 分钟后再试' };
    return { ok: false, status: r.status, code: 'server', error: '登录失败（HTTP ' + r.status + '），请稍后重试' };
  } catch (_) {
    return { ok: false, status: 0, code: 'network', error: '无法连接服务器，请检查服务是否运行后重试' };
  }
}

/** 退出登录：尽力通知服务端吊销当前令牌，无论结果如何都清除本地令牌。 */
export async function logout(): Promise<void> {
  const token = authToken;
  try {
    if (token) await fetch('/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
  } catch (_) {}
  setToken('');
}
