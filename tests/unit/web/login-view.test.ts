import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authMock = vi.hoisted(() => ({ login: vi.fn() }));
vi.mock('../../../web/src/auth.js', () => ({ login: authMock.login }));

type Listener = (event: any) => void;

class FakeElement {
  value = '';
  type = '';
  hidden = false;
  disabled = false;
  focused = false;
  selected = false;
  textContent = '';
  attrs = new Map<string, string>();
  listeners = new Map<string, Listener[]>();

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
  }

  addEventListener(type: string, listener: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  focus() {
    this.focused = true;
  }

  select() {
    this.selected = true;
  }

  dispatch(type: string, event: Record<string, unknown> = {}) {
    const ev = { target: this, preventDefault: vi.fn(), ...event };
    for (const listener of this.listeners.get(type) ?? []) listener(ev);
    return ev;
  }
}

let elements: Record<string, FakeElement>;
let bodyClasses: Set<string>;

beforeEach(() => {
  vi.resetModules();
  authMock.login.mockReset();
  bodyClasses = new Set();
  elements = {
    loginScreen: Object.assign(new FakeElement(), { hidden: true }),
    loginForm: new FakeElement(),
    loginUsername: Object.assign(new FakeElement(), { type: 'text' }),
    loginPassword: Object.assign(new FakeElement(), { type: 'password' }),
    loginTogglePassword: Object.assign(new FakeElement(), { type: 'button', textContent: '显示' }),
    loginSubmit: Object.assign(new FakeElement(), { type: 'submit', textContent: '登录' }),
    loginError: Object.assign(new FakeElement(), { hidden: true }),
    loginNotice: Object.assign(new FakeElement(), { hidden: true }),
    loginCapsLock: Object.assign(new FakeElement(), { hidden: true }),
  };
  elements.loginTogglePassword.setAttribute('aria-label', '显示密码');
  vi.stubGlobal('document', {
    body: {
      classList: {
        add: (name: string) => bodyClasses.add(name),
        remove: (name: string) => bodyClasses.delete(name),
      },
    },
    getElementById: (id: string) => elements[id] ?? null,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function loadView() {
  return await import('../../../web/src/login-view.js');
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('Web 登录视图（login-view.ts）', () => {
  it('首次显示聚焦用户名，密码可见性切换不丢输入并同步按钮语义', async () => {
    const { showLogin } = await loadView();
    showLogin({});
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(elements.loginScreen.hidden).toBe(false);
    expect(bodyClasses.has('auth-locked')).toBe(true);
    expect(elements.loginUsername.focused).toBe(true);
    expect(elements.loginPassword.type).toBe('password');
    expect(elements.loginTogglePassword.textContent).toBe('显示');
    expect(elements.loginTogglePassword.getAttribute('aria-label')).toBe('显示密码');

    elements.loginPassword.value = 's3cret';
    elements.loginTogglePassword.dispatch('click');
    expect(elements.loginPassword.type).toBe('text');
    expect(elements.loginPassword.value).toBe('s3cret');
    expect(elements.loginTogglePassword.textContent).toBe('隐藏');
    expect(elements.loginTogglePassword.getAttribute('aria-label')).toBe('隐藏密码');

    elements.loginTogglePassword.dispatch('click');
    expect(elements.loginPassword.type).toBe('password');
    expect(elements.loginTogglePassword.textContent).toBe('显示');
    expect(elements.loginTogglePassword.getAttribute('aria-label')).toBe('显示密码');
  });

  it('已有用户名时聚焦密码；仅在密码遮罩时显示大写锁定提示', async () => {
    const { showLogin } = await loadView();
    elements.loginUsername.value = 'admin';
    showLogin({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(elements.loginPassword.focused).toBe(true);

    elements.loginPassword.focused = false;
    const capsOn = { getModifierState: (key: string) => key === 'CapsLock' };
    elements.loginPassword.dispatch('keydown', capsOn);
    expect(elements.loginCapsLock.hidden).toBe(false);

    elements.loginTogglePassword.dispatch('click');
    expect(elements.loginCapsLock.hidden).toBe(true);
    elements.loginTogglePassword.dispatch('click');
    expect(elements.loginCapsLock.hidden).toBe(false);

    elements.loginPassword.dispatch('keydown', { getModifierState: () => false });
    expect(elements.loginCapsLock.hidden).toBe(true);
    elements.loginPassword.dispatch('blur');
    expect(elements.loginCapsLock.hidden).toBe(true);
  });

  it('空提交标记缺失字段并聚焦；编辑后清除错误与无效标记', async () => {
    const { showLogin } = await loadView();
    showLogin({ focus: false });

    elements.loginForm.dispatch('submit');
    expect(elements.loginError.hidden).toBe(false);
    expect(elements.loginError.textContent).toBe('请输入用户名和密码');
    expect(elements.loginUsername.getAttribute('aria-invalid')).toBe('true');
    expect(elements.loginPassword.getAttribute('aria-invalid')).toBe('true');
    expect(elements.loginUsername.focused).toBe(true);
    expect(authMock.login).not.toHaveBeenCalled();

    elements.loginUsername.value = 'admin';
    elements.loginUsername.focused = false;
    elements.loginPassword.focused = false;
    elements.loginUsername.dispatch('input');
    expect(elements.loginError.hidden).toBe(true);
    expect(elements.loginUsername.getAttribute('aria-invalid')).toBeNull();
    expect(elements.loginPassword.getAttribute('aria-invalid')).toBe('true');

    elements.loginForm.dispatch('submit');
    expect(elements.loginPassword.focused).toBe(true);
    expect(elements.loginUsername.getAttribute('aria-invalid')).toBeNull();
    expect(elements.loginPassword.getAttribute('aria-invalid')).toBe('true');
    expect(authMock.login).not.toHaveBeenCalled();
  });

  it('提交期间锁定输入与切换按钮，成功后清空密码并恢复初始可见性', async () => {
    const { showLogin } = await loadView();
    const onSuccess = vi.fn();
    let resolveLogin!: (value: { ok: boolean; status: number }) => void;
    authMock.login.mockImplementation(() => new Promise((resolve) => { resolveLogin = resolve; }));
    showLogin({ focus: false, onSuccess });
    elements.loginUsername.value = ' admin ';
    elements.loginPassword.value = 's3cret';
    elements.loginTogglePassword.dispatch('click');

    elements.loginForm.dispatch('submit');
    expect(authMock.login).toHaveBeenCalledWith('admin', 's3cret');
    expect(elements.loginSubmit.disabled).toBe(true);
    expect(elements.loginSubmit.textContent).toBe('登录中…');
    expect(elements.loginSubmit.getAttribute('aria-busy')).toBe('true');
    expect(elements.loginUsername.disabled).toBe(true);
    expect(elements.loginPassword.disabled).toBe(true);
    expect(elements.loginTogglePassword.disabled).toBe(true);
    expect(elements.loginForm.getAttribute('aria-busy')).toBe('true');

    resolveLogin({ ok: true, status: 200 });
    await flush();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(elements.loginPassword.value).toBe('');
    expect(elements.loginPassword.type).toBe('password');
    expect(elements.loginTogglePassword.textContent).toBe('显示');
    expect(elements.loginSubmit.disabled).toBe(false);
    expect(elements.loginSubmit.textContent).toBe('登录');
    expect(elements.loginSubmit.getAttribute('aria-busy')).toBe('false');
    expect(elements.loginForm.getAttribute('aria-busy')).toBe('false');
    expect(elements.loginUsername.disabled).toBe(false);
    expect(elements.loginPassword.disabled).toBe(false);
    expect(elements.loginTogglePassword.disabled).toBe(false);
  });

  it('登录失败解除锁定、展示服务端文案并选中密码便于重输', async () => {
    const { showLogin } = await loadView();
    authMock.login.mockResolvedValue({ ok: false, status: 401, error: '用户名或密码错误' });
    showLogin({ focus: false });
    elements.loginUsername.value = 'admin';
    elements.loginPassword.value = 'wrong';

    elements.loginForm.dispatch('submit');
    await flush();
    expect(elements.loginError.hidden).toBe(false);
    expect(elements.loginError.textContent).toBe('用户名或密码错误');
    expect(elements.loginSubmit.disabled).toBe(false);
    expect(elements.loginUsername.disabled).toBe(false);
    expect(elements.loginPassword.focused).toBe(true);
    expect(elements.loginPassword.selected).toBe(true);

    elements.loginPassword.value = 'wrong2';
    elements.loginPassword.dispatch('input');
    expect(elements.loginError.hidden).toBe(true);
    expect(elements.loginError.textContent).toBe('');
  });

  it('再次显示登录页时只更新提示，不重置正在输入的内容', async () => {
    const { showLogin } = await loadView();
    showLogin({ focus: false });
    elements.loginUsername.value = 'admin';
    elements.loginPassword.value = 'half-typed';
    elements.loginTogglePassword.dispatch('click');

    showLogin({ notice: '登录已过期或服务已重启，请重新登录' });
    expect(elements.loginNotice.hidden).toBe(false);
    expect(elements.loginNotice.textContent).toBe('登录已过期或服务已重启，请重新登录');
    expect(elements.loginUsername.value).toBe('admin');
    expect(elements.loginPassword.value).toBe('half-typed');
    expect(elements.loginPassword.type).toBe('text');

    elements.loginScreen.hidden = true;
    showLogin({ error: '无法连接服务器，请检查服务是否运行后重试' });
    expect(elements.loginPassword.value).toBe('');
    expect(elements.loginPassword.type).toBe('password');
    expect(elements.loginError.textContent).toBe('无法连接服务器，请检查服务是否运行后重试');
  });
});
