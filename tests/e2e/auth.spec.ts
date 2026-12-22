import { expect, test } from '@playwright/test';

test.describe('Web 登录页与会话门禁', () => {
  test('未登录访问 /ui 只显示登录页，不请求受保护数据', async ({ page }) => {
    const paths: string[] = [];
    page.on('request', (req) => { try { paths.push(new URL(req.url()).pathname); } catch {} });
    await page.goto('/ui');
    await expect(page.locator('#loginScreen')).toBeVisible();
    await expect(page.getByRole('heading', { name: '登录控制台' })).toBeVisible();
    await expect(page.locator('#loginUsername')).toBeVisible();
    await expect(page.locator('#loginPassword')).toBeVisible();
    await expect(page.locator('nav')).toBeHidden();
    await expect(page.locator('main')).toBeHidden();
    expect(paths).not.toContain('/tasks');
    expect(paths).not.toContain('/auth/ws-ticket');
  });

  test('空提交、错误口令留在登录页；显式凭据登录后进入控制台，退出后回到登录页', async ({ page }) => {
    await page.goto('/ui');
    await page.locator('#loginSubmit').click();
    await expect(page.locator('#loginError')).toHaveText('请输入用户名和密码');

    await page.locator('#loginUsername').fill('admin');
    await page.locator('#loginPassword').fill('wrong-password');
    await page.locator('#loginSubmit').click();
    await expect(page.locator('#loginError')).toHaveText('用户名或密码错误');
    await expect(page.locator('#loginScreen')).toBeVisible();
    await expect(page.locator('nav')).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('authToken'))).toBeNull();

    await page.locator('#loginPassword').fill('admin');
    await page.locator('#loginSubmit').click();
    await expect(page.locator('#loginScreen')).toBeHidden();
    await expect(page.locator('nav')).toBeVisible();
    await expect(page.getByRole('link', { name: '翻译节点' })).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('authToken'))).toBeTruthy();

    await expect(page.locator('#logoutBtn')).toBeVisible();
    await page.locator('#logoutBtn').click();
    await expect(page.locator('#loginScreen')).toBeVisible();
    await expect(page.locator('nav')).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('authToken'))).toBeNull();
  });

  test('刷新后凭本地有效令牌保持登录；无效令牌回登录页且不渲染控制台', async ({ page, request }) => {
    const login = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
    expect(login.ok()).toBeTruthy();
    const { token } = (await login.json()) as { token: string };
    await page.goto('/ui');
    await expect(page.locator('#loginScreen')).toBeVisible();
    await page.evaluate((t) => localStorage.setItem('authToken', t), token);
    await page.reload();
    await expect(page.locator('nav')).toBeVisible();
    await expect(page.locator('#logoutBtn')).toBeVisible();
    await page.reload();
    await expect(page.locator('nav')).toBeVisible();
    await expect(page.locator('#loginScreen')).toBeHidden();

    await page.evaluate(() => localStorage.setItem('authToken', 'bogus-token'));
    await page.reload();
    await expect(page.locator('#loginScreen')).toBeVisible();
    await expect(page.locator('nav')).toBeHidden();
  });
});
