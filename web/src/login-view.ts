// Login screen wiring: reads the static #loginScreen markup from index.html, validates input and calls auth.login().
import { login } from './auth';

export interface LoginViewOptions {
  notice?: string;
  error?: string;
  focus?: boolean;
  onSuccess?: () => void;
}

let bound = false;
let successHandler: () => void = () => { location.reload(); };
let capsLockOn = false;

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function setMessage(id: 'loginNotice' | 'loginError', text: string) {
  const node = byId<HTMLElement>(id);
  if (!node) return;
  if (text) {
    node.textContent = text;
    node.hidden = false;
  } else {
    node.textContent = '';
    node.hidden = true;
  }
}

function setFieldInvalid(input: HTMLInputElement | null, invalid: boolean) {
  if (!input) return;
  if (invalid) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

function setCapsLockVisible(visible: boolean) {
  const hint = byId<HTMLElement>('loginCapsLock');
  if (hint) hint.hidden = !visible;
}

function refreshCapsLockHint() {
  const pass = byId<HTMLInputElement>('loginPassword');
  setCapsLockVisible(capsLockOn && !!pass && pass.type === 'password' && !pass.disabled);
}

function setPasswordVisible(visible: boolean) {
  const pass = byId<HTMLInputElement>('loginPassword');
  const toggle = byId<HTMLButtonElement>('loginTogglePassword');
  if (pass) pass.type = visible ? 'text' : 'password';
  if (toggle) {
    toggle.textContent = visible ? '隐藏' : '显示';
    toggle.setAttribute('aria-label', visible ? '隐藏密码' : '显示密码');
  }
  refreshCapsLockHint();
}

function setBusy(busy: boolean) {
  const form = byId<HTMLFormElement>('loginForm');
  const btn = byId<HTMLButtonElement>('loginSubmit');
  const user = byId<HTMLInputElement>('loginUsername');
  const pass = byId<HTMLInputElement>('loginPassword');
  const toggle = byId<HTMLButtonElement>('loginTogglePassword');
  if (btn) {
    btn.disabled = busy;
    btn.textContent = busy ? '登录中…' : '登录';
    btn.setAttribute('aria-busy', busy ? 'true' : 'false');
  }
  if (user) user.disabled = busy;
  if (pass) pass.disabled = busy;
  if (toggle) toggle.disabled = busy;
  if (form) form.setAttribute('aria-busy', busy ? 'true' : 'false');
  refreshCapsLockHint();
}

async function handleSubmit(ev: Event) {
  ev.preventDefault();
  const user = byId<HTMLInputElement>('loginUsername');
  const pass = byId<HTMLInputElement>('loginPassword');
  const username = (user?.value || '').trim();
  const password = pass?.value || '';
  setFieldInvalid(user, !username);
  setFieldInvalid(pass, !password);
  if (!username || !password) {
    setMessage('loginError', '请输入用户名和密码');
    (username ? pass : user)?.focus();
    return;
  }
  setMessage('loginError', '');
  setBusy(true);
  const result = await login(username, password);
  if (result.ok) {
    if (pass) pass.value = '';
    capsLockOn = false;
    setPasswordVisible(false);
    setBusy(false);
    successHandler();
    return;
  }
  setBusy(false);
  setMessage('loginError', result.error || '登录失败，请重试');
  setFieldInvalid(pass, false);
  if (pass) { pass.focus(); pass.select(); }
}

function bindOnce() {
  if (bound) return;
  bound = true;
  const form = byId<HTMLFormElement>('loginForm');
  if (form) form.addEventListener('submit', (ev) => { void handleSubmit(ev); });
  const toggle = byId<HTMLButtonElement>('loginTogglePassword');
  if (toggle) {
    toggle.addEventListener('click', () => {
      const pass = byId<HTMLInputElement>('loginPassword');
      setPasswordVisible(pass?.type === 'password');
    });
  }
  const user = byId<HTMLInputElement>('loginUsername');
  const pass = byId<HTMLInputElement>('loginPassword');
  const clearError = () => {
    const error = byId<HTMLElement>('loginError');
    if (error && !error.hidden) setMessage('loginError', '');
  };
  if (user) {
    user.addEventListener('input', () => {
      setFieldInvalid(user, false);
      clearError();
    });
  }
  if (pass) {
    pass.addEventListener('input', () => {
      setFieldInvalid(pass, false);
      clearError();
    });
    const onPasswordKey = (ev: KeyboardEvent) => {
      capsLockOn = typeof ev.getModifierState === 'function' && ev.getModifierState('CapsLock');
      refreshCapsLockHint();
    };
    pass.addEventListener('keydown', onPasswordKey);
    pass.addEventListener('keyup', onPasswordKey);
    pass.addEventListener('blur', () => setCapsLockVisible(false));
  }
}

/** 显示登录页并锁住控制台外壳；已显示时只更新提示，不重置用户正在输入的内容。 */
export function showLogin(opts: LoginViewOptions = {}) {
  const screen = byId<HTMLElement>('loginScreen');
  if (!screen) return;
  bindOnce();
  if (opts.onSuccess) successHandler = opts.onSuccess;
  const alreadyVisible = !screen.hidden;
  document.body.classList.add('auth-locked');
  screen.hidden = false;
  if (alreadyVisible) {
    if (opts.notice) setMessage('loginNotice', opts.notice);
    if (opts.error) setMessage('loginError', opts.error);
    return;
  }
  setMessage('loginError', opts.error || '');
  setMessage('loginNotice', opts.notice || '');
  const user = byId<HTMLInputElement>('loginUsername');
  const pass = byId<HTMLInputElement>('loginPassword');
  if (pass) pass.value = '';
  capsLockOn = false;
  setPasswordVisible(false);
  setCapsLockVisible(false);
  setFieldInvalid(user, false);
  setFieldInvalid(pass, false);
  setBusy(false);
  if (opts.focus !== false) {
    setTimeout(() => {
      try { (user && !user.value ? user : (pass || user))?.focus(); } catch (_) {}
    }, 0);
  }
}
