import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

interface TargetLangTask {
  id: string;
  name: string;
  status: string;
  created_at: string;
  progress: string;
  targetLang?: string;
}

async function login(page: Page, request: APIRequestContext) {
  const res = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
  expect(res.ok()).toBeTruthy();
  const { token } = (await res.json()) as { token: string };
  await page.addInitScript((t) => { try { localStorage.setItem('authToken', t); } catch {} }, token);
}

const TASKS: TargetLangTask[] = [
  { id: 'task-ja', name: '日文项目', status: 'paused', created_at: '2026-01-02T00:00:00.000Z', progress: '1/1', targetLang: 'ja' },
  { id: 'task-default', name: '旧任务', status: 'paused', created_at: '2026-01-01T00:00:00.000Z', progress: '0/1' },
];

async function mockTaskList(page: Page, created: Record<string, unknown>[]) {
  await page.route((url) => url.pathname === '/tasks', async (route) => {
    if (route.request().method() === 'POST') {
      created.push(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, id: 'created-lang' }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(TASKS) });
  });
}

async function mockGlobalTargetLang(page: Page, initial = 'zh-CN') {
  const state = { targetLang: initial };
  const saved: Array<Record<string, unknown>> = [];
  await page.route((url) => url.pathname === '/settings/target-lang', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      saved.push(body);
      state.targetLang = String(body.targetLang ?? '');
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, targetLang: state.targetLang }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ targetLang: state.targetLang }) });
  });
  return { state, saved };
}

test('全局默认目标语言保存到服务端：任务列表与基任务选择不改写它，创建任务不替后端指定语言', async ({ page, request }) => {
  await login(page, request);
  const created: Record<string, unknown>[] = [];
  const globalLang = await mockGlobalTargetLang(page, 'ko');
  await mockTaskList(page, created);
  await page.goto('/ui#/tasks');

  const jaRow = page.locator('#tasksBody tr[data-task-id="task-ja"]');
  await expect(jaRow).toBeVisible();
  await expect(jaRow.locator('.task-target-lang')).toHaveText('目标语言：日本語');
  await expect(page.locator('#tasksBody tr[data-task-id="task-default"] .task-target-lang')).toHaveText('目标语言：简体中文');

  const select = page.locator('#targetLangSelect');
  await expect(select).toHaveValue('ko');
  await expect(select.locator('option')).toHaveCount(19);

  await select.selectOption('fr');
  await expect.poll(() => globalLang.saved.length).toBe(1);
  expect(globalLang.saved[0]).toEqual({ targetLang: 'fr' });
  expect(globalLang.state.targetLang).toBe('fr');
  await expect(select).toHaveValue('fr');
  await expect(select).toBeEnabled();
  expect(await page.evaluate(() => localStorage.getItem('transledger.targetLang'))).toBeNull();

  await page.locator('#newTaskBase').selectOption('task-ja');
  await expect(select).toBeEnabled();
  await expect(select).toHaveValue('fr');
  await page.locator('#createTaskBtn').click();
  await expect.poll(() => created.length).toBe(1);
  expect(created[0] && 'targetLang' in created[0]).toBe(false);

  await page.locator('#newTaskBase').selectOption('');
  await expect(select).toHaveValue('fr');
  await page.locator('#createTaskBtn').click();
  await expect.poll(() => created.length).toBe(2);
  expect(created[1] && 'targetLang' in created[1]).toBe(false);
});

test('手动启动任务只提交空对象，不带全局默认语言或前端写死语言', async ({ page, request }) => {
  await login(page, request);
  const created: Record<string, unknown>[] = [];
  await mockGlobalTargetLang(page, 'fr');
  await mockTaskList(page, created);
  const runBodies: unknown[] = [];
  await page.route((url) => url.pathname === '/tasks/task-ja/run', async (route) => {
    runBodies.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, id: 'task-ja', targetLang: 'ja' }) });
  });
  await page.goto('/ui#/tasks');

  const jaRow = page.locator('#tasksBody tr[data-task-id="task-ja"]');
  await expect(jaRow).toBeVisible();
  await jaRow.locator('button[data-action="run"]').click();
  await expect.poll(() => runBodies.length).toBe(1);
  expect(runBodies[0]).toEqual({});
});
