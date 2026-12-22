// Web entry point: gate the console behind a session check and an explicit login screen.
import { fetchSession, logout, onUnauthorized } from './auth';
import { showLogin } from './login-view';

async function startApp(authEnabled: boolean) {
  const logoutBtn = document.getElementById('logoutBtn');
  if (logoutBtn) {
    logoutBtn.hidden = !authEnabled;
    if (authEnabled) {
      logoutBtn.addEventListener('click', async () => {
        if (logoutBtn.getAttribute('aria-busy') === 'true') return;
        logoutBtn.setAttribute('aria-busy', 'true');
        logoutBtn.textContent = '正在退出…';
        await logout();
        location.reload();
      });
    }
  }
  try {
    await import('./main');
  } catch (e) {
    console.error(e);
    showLogin({ error: '页面加载失败，请刷新后重试' });
    return;
  }
  document.body.classList.remove('auth-locked');
}

async function boot() {
  // 会话过期/服务重启后任何带令牌请求返回 401：清掉本地令牌并回到登录页。
  onUnauthorized(() => {
    showLogin({ notice: '登录已过期或服务已重启，请重新登录' });
  });
  let session;
  try {
    session = await fetchSession();
  } catch (_) {
    showLogin({ error: '无法连接服务器，请检查服务是否运行后重试' });
    return;
  }
  if (!session.authenticated) {
    showLogin({});
    return;
  }
  await startApp(session.authEnabled);
}

void boot();
