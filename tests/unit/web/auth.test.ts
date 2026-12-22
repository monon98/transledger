import { beforeEach, describe, expect, it, vi } from 'vitest';

function jsonResponse(status: number, body: unknown) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 401 ? 'Unauthorized' : 'OK',
    json: async () => body,
    text: async () => text,
    headers: new Headers({ 'content-type': 'application/json' }),
  };
}

function stubStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
  };
  vi.stubGlobal('localStorage', localStorage);
  return store;
}

describe('Web 登录会话（auth.ts）', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let store: Map<string, string>;

  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    store = stubStorage();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  async function loadAuth() {
    return await import('../../../web/src/auth.js');
  }

  it('login 显式提交输入的用户名和密码，保存服务端返回的 token', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { token: 'tok-abc', expiresAt: 123 }));
    const auth = await loadAuth();
    const result = await auth.login('alice', 's3cret');
    expect(result).toMatchObject({ ok: true, status: 200, expiresAt: 123 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/auth/login');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ username: 'alice', password: 's3cret' });
    expect(auth.getToken()).toBe('tok-abc');
    expect(store.get('authToken')).toBe('tok-abc');
  });

  it('login 被 401 拒绝时给出凭据错误提示且不保留 token', async () => {
    fetchMock.mockResolvedValue(jsonResponse(401, { error: 'invalid credentials' }));
    const auth = await loadAuth();
    const result = await auth.login('admin', 'wrong');
    expect(result).toMatchObject({ ok: false, status: 401, code: 'invalid' });
    expect(result.error).toContain('用户名或密码错误');
    expect(auth.getToken()).toBe('');
    expect(store.has('authToken')).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('login 遇到 429 提示稍后再试，遇到网络异常提示无法连接', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(429, { error: 'too many attempts' }));
    const auth = await loadAuth();
    const locked = await auth.login('admin', 'wrong');
    expect(locked).toMatchObject({ ok: false, status: 429, code: 'locked' });
    expect(locked.error).toContain('15 分钟');

    fetchMock.mockRejectedValueOnce(new Error('Failed to fetch'));
    const offline = await auth.login('admin', 'admin');
    expect(offline).toMatchObject({ ok: false, status: 0, code: 'network' });
    expect(offline.error).toContain('无法连接服务器');
  });

  it('采用本地已有 token 发起请求；fetchSession 返回会话状态且非 2xx 时抛出', async () => {
    store.set('authToken', 'kept-token');
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { authEnabled: true, authenticated: true }));
    const auth = await loadAuth();
    expect(auth.getToken()).toBe('kept-token');
    await expect(auth.fetchSession()).resolves.toEqual({ authEnabled: true, authenticated: true });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer kept-token');

    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });
    await expect(auth.fetchSession()).rejects.toThrow('HTTP 500');
  });

  it('logout 携带 bearer 调用退出端点并清除本地 token，网络失败也会清本地', async () => {
    store.set('authToken', 'tok-xyz');
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    const auth = await loadAuth();
    await auth.logout();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/auth/logout');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-xyz');
    expect(auth.getToken()).toBe('');
    expect(store.has('authToken')).toBe(false);

    store.set('authToken', 'tok-again');
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await expect(auth.logout()).resolves.toBeUndefined();
    expect(auth.getToken()).toBe('');
    expect(store.has('authToken')).toBe(false);
  });

  it('api() 收到 401 时不自动重试、清除 token 并通知外壳回登录页', async () => {
    store.set('authToken', 'expired-token');
    fetchMock.mockResolvedValueOnce(jsonResponse(401, { error: 'unauthorized' }));
    const auth = await loadAuth();
    const { api } = await import('../../../web/src/api.js');
    const onUnauthorized = vi.fn();
    auth.onUnauthorized(onUnauthorized);
    await expect(api('/tasks')).rejects.toMatchObject({ name: 'ApiError', status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(auth.getToken()).toBe('');
    expect(store.has('authToken')).toBe(false);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('会话失效后 api() 本地短路不再请求，写入新 token 后恢复', async () => {
    store.set('authToken', 'expired-token');
    fetchMock.mockResolvedValueOnce(jsonResponse(401, { error: 'unauthorized' }));
    const auth = await loadAuth();
    const { api } = await import('../../../web/src/api.js');
    const onUnauthorized = vi.fn();
    auth.onUnauthorized(onUnauthorized);

    await expect(api('/tasks')).rejects.toMatchObject({ name: 'ApiError', status: 401 });
    expect(auth.isAuthLost()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(api('/tasks')).rejects.toMatchObject({
      name: 'ApiError', status: 401, code: 'unauthorized', message: '登录已失效，请重新登录',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    auth.setToken('fresh-token');
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    await expect(api('/tasks')).resolves.toEqual({ ok: true });
    expect(auth.isAuthLost()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});
