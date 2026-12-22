import { expect, test } from '@playwright/test';

test('daemon health endpoint responds', async ({ request }) => {
  const res = await request.get('/health');
  expect(res.ok()).toBeTruthy();
  const body = (await res.json()) as { ok?: unknown };
  expect(body.ok).toBe(true);
});

test('web UI renders title and navigation', async ({ page, request }) => {
  const login = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
  expect(login.ok()).toBeTruthy();
  const { token } = (await login.json()) as { token: string };
  await page.setExtraHTTPHeaders({ Authorization: `Bearer ${token}` });
  await page.addInitScript((t) => { try { localStorage.setItem('authToken', t); } catch {} }, token);
  await page.goto('/ui');
  await expect(page).toHaveTitle(/TransLedger/);
  await expect(page.getByRole('navigation').getByText('译账台')).toBeVisible();
  await expect(page.getByRole('link', { name: '翻译节点' })).toBeVisible();
});
