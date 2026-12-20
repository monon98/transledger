import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

interface MockTask {
  id: string;
  name: string;
  status: string;
  created_at: string;
  progress?: string;
  runDurationMs?: number;
  [key: string]: unknown;
}

interface TasksMock {
  rows: MockTask[];
  failList: boolean;
  listRequests: number;
  actionCalls: Array<{ method: string; path: string; body?: unknown }>;
  runErrors: string[];
  pauseErrors: string[];
  pauseAllErrors: string[];
  deleteErrors: string[];
}

function makeTask(id: string, status: string, index: number, createdAt?: string): MockTask {
  return {
    id,
    name: `项目 ${String(index).padStart(2, '0')}`,
    status,
    created_at: createdAt ?? new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString(),
    progress: '2/5',
    runDurationMs: 125_000,
  };
}

async function openTasks(page: Page, request: APIRequestContext, rows: MockTask[]): Promise<TasksMock> {
  const login = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
  expect(login.ok()).toBeTruthy();
  const { token } = (await login.json()) as { token: string };
  await page.addInitScript((t) => { try { localStorage.setItem('authToken', t); } catch {} }, token);

  const mock: TasksMock = {
    rows,
    failList: false,
    listRequests: 0,
    actionCalls: [],
    runErrors: [],
    pauseErrors: [],
    pauseAllErrors: [],
    deleteErrors: [],
  };

  await page.route((url) => url.pathname === '/tasks', async (route) => {
    mock.listRequests++;
    if (mock.failList) {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟任务列表故障' }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mock.rows) });
  });

  await page.route((url) => url.pathname === '/tasks/pause-all', async (route) => {
    mock.actionCalls.push({ method: route.request().method(), path: '/tasks/pause-all' });
    const error = mock.pauseAllErrors.shift();
    if (error) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ ok: false, error }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, affected: 1 }) });
  });

  await page.route((url) => /^\/tasks\/[^/]+\/(run|pause)$/.test(url.pathname), async (route) => {
    const url = new URL(route.request().url());
    const action = url.pathname.endsWith('/run') ? 'run' : 'pause';
    const body = action === 'run' ? route.request().postDataJSON() : undefined;
    mock.actionCalls.push({ method: route.request().method(), path: url.pathname, body });
    const error = (action === 'run' ? mock.runErrors : mock.pauseErrors).shift();
    if (error) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  await page.route((url) => /^\/tasks\/(?!pause-all$)[^/]+$/.test(url.pathname), async (route) => {
    if (route.request().method() !== 'DELETE') {
      await route.continue();
      return;
    }
    const url = new URL(route.request().url());
    mock.actionCalls.push({ method: 'DELETE', path: url.pathname });
    const error = mock.deleteErrors.shift();
    if (error) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ ok: false, error }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, pendingDelete: true }) });
  });

  return mock;
}

test('任务列表页：加载后本地筛选、排序、分页与重置均不重复请求后端', async ({ page, request }) => {
  const statuses = ['pending', 'done', 'paused', 'failed'];
  const rows = Array.from({ length: 12 }, (_, i) => makeTask(`task-${String(i + 1).padStart(2, '0')}`, statuses[i % statuses.length], i + 1));
  const mock = await openTasks(page, request, rows);
  await page.goto('/ui#/tasks');

  const body = page.locator('#tasksBody');
  const taskRows = body.locator('tr[data-task-id]');
  const status = page.locator('#tasksStatus');
  await expect(taskRows).toHaveCount(10);
  await expect(status).toHaveText('共 12 个任务。');
  await expect(page.locator('#tasksRetryBtn')).toBeHidden();
  await expect(page.locator('#tasksPauseAllBtn')).toBeDisabled();

  const newest = taskRows.first();
  await expect(newest).toHaveAttribute('data-task-id', 'task-12');
  await expect(newest.locator('.task-id')).toHaveText('task-12');
  await expect(newest.locator('.task-name')).toHaveText('项目 12');
  await expect(newest.locator('td').nth(1)).toHaveText('失败');
  await expect(newest.locator('.task-actions-row').nth(1)).toContainText('继续翻译');
  await expect(newest.getByRole('button', { name: '暂停任务' })).toBeDisabled();
  await expect(newest.getByRole('button', { name: '删除任务' })).toBeEnabled();

  const beforeLocal = mock.listRequests;
  await page.locator('#tasksKeyword').fill('项目 03');
  await expect(taskRows).toHaveCount(1);
  await expect(taskRows.first()).toHaveAttribute('data-task-id', 'task-03');
  await expect(status).toHaveText('共 12 个任务，筛选后 1 个。');
  await expect(page.locator('#tasksResetFiltersBtn')).toBeVisible();

  await page.locator('#tasksKeyword').fill('');
  await page.locator('#tasksStatusFilter').selectOption('paused');
  await expect(taskRows).toHaveCount(3);
  for (const text of await taskRows.locator('td:nth-child(2)').allTextContents()) expect(text).toBe('已暂停');
  await expect(status).toHaveText('共 12 个任务，筛选后 3 个。');

  await page.locator('#tasksResetFiltersBtn').click();
  await expect(page.locator('#tasksKeyword')).toHaveValue('');
  await expect(page.locator('#tasksStatusFilter')).toHaveValue('');
  await expect(page.locator('#tasksSort')).toHaveValue('created-desc');
  await expect(taskRows).toHaveCount(10);
  await expect(page.locator('#tasksResetFiltersBtn')).toBeHidden();

  await page.locator('#tasksSort').selectOption('created-asc');
  await expect(taskRows.first()).toHaveAttribute('data-task-id', 'task-01');
  await page.locator('#tasksSort').selectOption('name-asc');
  await expect(taskRows.first()).toHaveAttribute('data-task-id', 'task-01');
  await page.locator('#tasksResetFiltersBtn').click();

  await page.locator('#tasksPager').getByRole('button', { name: '下一页' }).click();
  await expect(taskRows).toHaveCount(2);
  await expect.poll(() => taskRows.locator('.task-id').allTextContents()).toEqual(['task-02', 'task-01']);
  await page.locator('#tasksStatusFilter').selectOption('paused');
  await expect(taskRows).toHaveCount(3);
  await page.locator('#tasksResetFiltersBtn').click();
  await expect(taskRows).toHaveCount(10);

  await page.locator('#tasksKeyword').fill('不存在的任务');
  await expect(taskRows).toHaveCount(0);
  await expect(body.locator('.tasks-empty-cell')).toHaveText('没有符合筛选条件的任务，请调整关键词、状态或排序条件。');
  await expect(status).toHaveText('共 12 个任务，筛选后 0 个。');
  await expect(page.locator('#tasksPager')).toBeEmpty();
  await page.locator('#tasksResetFiltersBtn').click();
  await expect(taskRows).toHaveCount(10);
  await page.waitForTimeout(150);
  expect(mock.listRequests).toBe(beforeLocal);
  expect(mock.actionCalls).toEqual([]);
});

test('任务列表页：首次失败显示错误与重试，后台刷新失败保留旧数据', async ({ page, request }) => {
  const mock = await openTasks(page, request, []);
  mock.failList = true;
  await page.goto('/ui#/tasks');

  const body = page.locator('#tasksBody');
  const status = page.locator('#tasksStatus');
  await expect(status).toContainText('加载失败：');
  await expect(status).toContainText('模拟任务列表故障');
  await expect(body.locator('.tasks-empty-error')).toContainText('任务列表加载失败：');
  await expect(body.locator('.tasks-empty-error')).toContainText('模拟任务列表故障');
  await expect(page.locator('#tasksRetryBtn')).toBeVisible();
  await expect(page.locator('#tasksPauseAllBtn')).toBeDisabled();

  mock.rows = [
    makeTask('task-run', 'running', 2),
    makeTask('task-pending', 'pending', 1),
    makeTask('task-done', 'done', 3, '2025-12-31T00:00:00.000Z'),
  ];
  mock.failList = false;
  await page.locator('#tasksRetryBtn').click();
  const taskRows = body.locator('tr[data-task-id]');
  await expect(taskRows).toHaveCount(3);
  await expect(status).toHaveText('共 3 个任务。');
  await expect(page.locator('#tasksRetryBtn')).toBeHidden();
  await expect(page.locator('#tasksPauseAllBtn')).toBeEnabled();
  await expect(taskRows.first()).toHaveAttribute('data-task-id', 'task-run');
  await expect(taskRows.first().locator('td').nth(1)).toHaveText('翻译中');
  await expect(taskRows.first().getByRole('button', { name: '开始翻译' })).toBeDisabled();
  await expect(taskRows.first().getByRole('button', { name: '暂停任务' })).toBeEnabled();
  await expect(taskRows.first().getByRole('button', { name: '删除任务' })).toBeDisabled();

  mock.failList = true;
  await page.locator('#refreshBtn').click();
  await expect(status).toContainText('刷新失败：');
  await expect(status).toContainText('模拟任务列表故障');
  await expect(status).toContainText('当前显示上次加载的数据');
  await expect(taskRows).toHaveCount(3);
  await expect(page.locator('#tasksRetryBtn')).toBeVisible();
  await expect(page.locator('#tasksRetryBtn')).toBeEnabled();

  mock.failList = false;
  await page.locator('#tasksRetryBtn').click();
  await expect(status).toHaveText('共 3 个任务。');
  await expect(page.locator('#tasksRetryBtn')).toBeHidden();
  await expect(taskRows).toHaveCount(3);
});

test('任务列表页：业务错误不当成功、删除确认与暂停全部失败有明确反馈', async ({ page, request }) => {
  const mock = await openTasks(page, request, [
    makeTask('task-run', 'running', 2),
    makeTask('task-pending', 'pending', 1),
    makeTask('task-done', 'done', 3),
  ]);
  const dialogs: string[] = [];
  page.on('dialog', async (dialog) => { dialogs.push(dialog.message()); await dialog.accept(); });
  await page.goto('/ui#/tasks');

  const body = page.locator('#tasksBody');
  const toast = page.locator('#toast');
  const running = body.locator('tr[data-task-id="task-run"]');
  const pending = body.locator('tr[data-task-id="task-pending"]');
  await expect(running).toBeVisible();
  await expect(pending).toBeVisible();
  await expect(running.locator('td').nth(0)).toContainText('项目 02');
  await expect(pending.getByRole('button', { name: '开始翻译' })).toBeEnabled();
  await expect(pending.getByRole('button', { name: '暂停任务' })).toBeDisabled();

  mock.runErrors.push('队列暂不可用');
  await pending.getByRole('button', { name: '开始翻译' }).click();
  await expect(toast).toContainText('启动翻译失败：队列暂不可用');
  await expect(pending.getByRole('button', { name: '开始翻译' })).toBeEnabled();
  const runCall = mock.actionCalls.find((c) => c.path === '/tasks/task-pending/run');
  expect(runCall?.body).toEqual({ targetLang: 'zh-CN' });

  await pending.getByRole('button', { name: '开始翻译' }).click();
  await expect(toast).toContainText('已启动翻译任务');
  await expect(pending.getByRole('button', { name: '开始翻译' })).toBeEnabled();

  mock.pauseErrors.push('工作线程尚未响应');
  await running.getByRole('button', { name: '暂停任务' }).click();
  await expect(toast).toContainText('暂停失败：');
  await expect(toast).toContainText('工作线程尚未响应');
  await expect(running.getByRole('button', { name: '暂停任务' })).toBeEnabled();

  await running.getByRole('button', { name: '暂停任务' }).click();
  await expect(toast).toContainText('已提交暂停请求，将在当前批次完成后暂停任务');
  await expect(running.getByRole('button', { name: '暂停任务' })).toBeEnabled();

  mock.pauseAllErrors.push('暂停服务暂时不可用');
  await page.locator('#tasksPauseAllBtn').click();
  await expect(toast).toContainText('暂停失败：');
  await expect(toast).toContainText('暂停服务暂时不可用');
  await expect(page.locator('#tasksPauseAllBtn')).toBeEnabled();
  expect(dialogs[0]).toContain('等待各任务当前批次完成后生效');

  await page.locator('#tasksPauseAllBtn').click();
  await expect(toast).toContainText('已提交暂停请求，1 个任务将在当前批次完成后暂停');
  await expect(page.locator('#tasksPauseAllBtn')).toBeEnabled();
  expect(mock.actionCalls.filter((c) => c.path === '/tasks/pause-all')).toHaveLength(2);

  mock.deleteErrors.push('任务快照保存失败');
  await pending.getByRole('button', { name: '删除任务' }).click();
  await expect(toast).toContainText('删除失败：');
  await expect(toast).toContainText('任务快照保存失败');
  expect(dialogs.at(-1)).toContain('未开始翻译时立即删除');
  expect(dialogs.at(-1)).toContain('生成下载产物');
  await expect(pending.getByRole('button', { name: '删除任务' })).toBeEnabled();

  await pending.getByRole('button', { name: '删除任务' }).click();
  await expect(toast).toContainText('已加入删除队列');
  await expect(toast).toContainText('产物管理');
  await expect(pending.getByRole('button', { name: '删除任务' })).toBeEnabled();
  expect(mock.actionCalls.filter((c) => c.method === 'DELETE')).toHaveLength(2);
});
