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

function setBusy(busy: boolean) {
  const form = byId<HTMLFormElement>('loginForm');
  const btn = byId<HTMLButtonElement>('loginSubmit');
  const user = byId<HTMLInputElement>('loginUsername');
  const pass = byId<HTMLInputElement>('loginPassword');
  if (btn) { btn.disabled = busy; btn.textContent = busy ? '登录中…' : '登录'; }
  if (user) user.disabled = busy;
  if (pass) pass.disabled = busy;
  if (form) form.setAttribute('aria-busy', busy ? 'true' : 'false');
}

async function handleSubmit(ev: Event) {
  ev.preventDefault();
  const user = byId<HTMLInputElement>('loginUsername');
  const pass = byId<HTMLInputElement>('loginPassword');
  const username = (user?.value || '').trim();
  const password = pass?.value || '';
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
    setBusy(false);
    successHandler();
    return;
  }
  setBusy(false);
  setMessage('loginError', result.error || '登录失败，请重试');
  if (pass) { pass.focus(); pass.select(); }
}

function bindOnce() {
  if (bound) return;
  bound = true;
  const form = byId<HTMLFormElement>('loginForm');
  if (form) form.addEventListener('submit', (ev) => { void handleSubmit(ev); });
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
  setBusy(false);
  if (opts.focus !== false) {
    setTimeout(() => {
      try { (user && !user.value ? user : (pass || user))?.focus(); } catch (_) {}
    }, 0);
  }
}
