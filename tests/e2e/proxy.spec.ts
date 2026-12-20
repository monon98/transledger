import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

interface ProxyMock {
  enabled: boolean;
  endpoints: Record<string, unknown>[];
  subscriptions: Record<string, unknown>[];
  maxParallel: number;
  maxActive: number;
  refreshIntervalMs: number;
  autoRefresh: boolean;
  pingIntervalMs: number;
  maxProxyRetries: number;
  thresholds: Record<string, number>;
  pickStrategy: string;
  refreshInProgress: boolean;
  refreshProgress: Record<string, unknown>;
  pending: boolean;
}

function defaultSettings(): ProxyMock {
  return {
    enabled: false,
    endpoints: [
      { id: 'hk-1', host: 'hk.example.test', port: 7890, protocol: 'socks5', hasCredentials: true, healthy: true, active: true, priority: 80, latency: null, pingFailCount: 0, upstreamSubscription: 'sub-1' },
      { id: 'dormant-1', host: 'dormant.example.test', port: 7891, protocol: 'http', hasCredentials: false, healthy: false, active: true, priority: 0, latency: 88.6, pingFailCount: 2, probeAfter: 1, upstreamSubscription: 'sub-1' },
    ],
    subscriptions: [],
    maxParallel: 5,
    maxActive: 10,
    refreshIntervalMs: 86_400_000,
    autoRefresh: false,
    pingIntervalMs: 600_000,
    maxProxyRetries: 3,
    thresholds: { pingDegraded: 3, pingUnhealthy: 6, pingRemove: 9, subscriptionFailRemove: 5 },
    pickStrategy: 'latency_rr',
    refreshInProgress: false,
    refreshProgress: { active: false, total: 0, completed: 0, currentUrl: null, startedAt: 0, finishedAt: null },
    pending: false,
  };
}

async function openProxy(page: Page, request: APIRequestContext) {
  const login = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
  expect(login.ok()).toBeTruthy();
  const { token } = (await login.json()) as { token: string };
  await page.addInitScript((t) => { try { localStorage.setItem('authToken', t); } catch {} }, token);
  const mock = defaultSettings();
  const posts: Record<string, unknown>[] = [];
  await page.route((url) => url.pathname === '/proxy', async (route) => {
    const { pending: _pending, ...proxy } = mock;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(proxy) });
  });
  await page.route((url) => url.pathname === '/proxy/settings', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      posts.push(body);
      Object.assign(mock, body, { pending: true });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, applied: false, settings: body }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mock) });
  });
  return { mock, posts };
}

test('代理池页：默认只读、原子校验与保存、待应用提示、端点筛选与分页夹紧', async ({ page, request }) => {
  const { mock, posts } = await openProxy(page, request);
  await page.goto('/ui#/proxy');
  await expect(page.getByRole('heading', { name: '代理池', exact: true })).toBeVisible();
  await expect(page.locator('#proxyStatus')).toContainText('全池 2 个端点');
  await expect(page.locator('#proxyStatus')).toContainText('代理已停用');

  const maxActive = page.locator('#proxyMaxActive');
  await expect(maxActive).toHaveValue('10');
  await expect(maxActive).toBeDisabled();
  await expect(page.locator('#proxyEditBtn')).toHaveText('编辑设置');
  await expect(page.locator('#proxySaveSettingsBtn')).toBeHidden();
  await expect(page.locator('#proxyApplyHint')).toBeHidden();

  await expect(page.locator('#proxyFullFilterCount')).toHaveText('共 2 个端点');
  await expect(page.locator('#fullBody tr')).toHaveCount(2);
  await expect(page.locator('#fullBody tr').nth(0)).toContainText('SOCKS5 · 已配置凭据');
  await expect(page.locator('#fullBody tr').nth(0)).toContainText('健康');
  await expect(page.locator('#fullBody tr').nth(0)).toContainText('未测');
  await expect(page.locator('#fullBody tr').nth(1)).toContainText('休眠探测');

  await page.locator('#proxyFullStatus').selectOption('dormant');
  await expect(page.locator('#proxyFullFilterCount')).toHaveText('筛选结果 1 / 2 个端点');
  await expect(page.locator('#fullBody tr')).toHaveCount(1);
  await expect(page.locator('#fullBody tr')).toContainText('dormant.example.test');
  await page.locator('#proxyFullResetBtn').click();
  await expect(page.locator('#fullBody tr')).toHaveCount(2);

  // Invalid edits are rejected entirely in the browser; no request reaches the daemon.
  await page.locator('#proxyEditBtn').click();
  await expect(page.locator('#proxyEditBtn')).toHaveText('取消编辑');
  await expect(page.locator('#proxySaveSettingsBtn')).toBeVisible();
  await expect(maxActive).toBeEnabled();
  await maxActive.fill('');
  await page.locator('#pingDegradedThreshold').fill('9');
  await page.locator('#pingUnhealthyThreshold').fill('4');
  await page.locator('#pingRemoveThreshold').fill('10');
  await page.locator('#proxySaveSettingsBtn').click();
  const errors = page.locator('#proxySettingsError');
  await expect(errors).toBeVisible();
  await expect(errors).toContainText('备选池大小须为正整数');
  await expect(errors).toContainText('健康阈值须满足：降级 ≤ 不健康 ≤ 移除');
  await expect(page.locator('#toast')).toContainText('备选池大小须为正整数');
  expect(posts).toHaveLength(0);

  // Cancel restores the last loaded values and clears validation feedback.
  await page.locator('#proxyEditBtn').click();
  await expect(page.locator('#proxyEditBtn')).toHaveText('编辑设置');
  await expect(page.locator('#proxySaveSettingsBtn')).toBeHidden();
  await expect(errors).toBeHidden();
  await expect(maxActive).toHaveValue('10');
  await expect(page.locator('#pingDegradedThreshold')).toHaveValue('3');
  await expect(maxActive).toBeDisabled();

  await page.locator('#proxyEditBtn').click();
  await page.locator('#proxyMaxActive').fill('12');
  await page.locator('#proxyPickStrategy').selectOption('fastest');
  await page.locator('#proxyMaxProxyRetries').fill('0');
  await page.locator('#proxyAutoRefresh').check();
  await page.locator('#proxyRefreshIntervalMin').fill('30');
  await page.locator('#proxyPingIntervalMs').fill('60000');
  await page.locator('#pingDegradedThreshold').fill('2');
  await page.locator('#pingUnhealthyThreshold').fill('4');
  await page.locator('#pingRemoveThreshold').fill('8');
  await page.locator('#subscriptionFailRemoveThreshold').fill('6');
  await page.locator('#proxySaveSettingsBtn').click();

  await expect.poll(() => posts.length).toBe(1);
  expect(posts[0]).toEqual({
    refreshIntervalMs: 1_800_000,
    autoRefresh: true,
    pingIntervalMs: 60_000,
    maxProxyRetries: 0,
    maxActive: 12,
    pickStrategy: 'fastest',
    thresholds: { pingDegraded: 2, pingUnhealthy: 4, pingRemove: 8, subscriptionFailRemove: 6 },
  });
  await expect(page.locator('#toast')).toContainText('设置已保存，将在下次开始翻译时生效');
  await expect(page.locator('#proxyApplyHint')).toBeVisible();
  await expect(page.locator('#proxyApplyHint')).toHaveText('已保存的待应用设置将在下次开始翻译时统一生效；当前运行中的代理池保持不变。');
  await expect(page.locator('#proxyEditBtn')).toHaveText('编辑设置');
  await expect(page.locator('#proxySaveSettingsBtn')).toBeHidden();
  await expect(page.locator('#proxyRefreshIntervalMin')).toHaveValue('30');
  await expect(page.locator('#proxyPingIntervalMs')).toHaveValue('60000');
  await expect(page.locator('#proxyMaxProxyRetries')).toHaveValue('0');
  await expect(page.locator('#proxyPickStrategy')).toHaveValue('fastest');
  await expect(page.locator('#proxyAutoRefresh')).toBeChecked();
  await expect(maxActive).toBeDisabled();
  expect(mock.pending).toBe(true);
});
