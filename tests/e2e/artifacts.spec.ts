import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

interface ArtifactFixture {
  id: string;
  taskId: string | null;
  taskName: string | null;
  fileName: string;
  sourceFileName: string;
  kind: string;
  sizeBytes: number;
  targetLang: string | null;
  createdAt: number;
  expiresAt: number;
  downloadUrl: string;
  available: boolean;
}

interface ArtifactsMock {
  requests: URL[];
  retentionPosts: unknown[];
  deleteIds: string[];
  failList: boolean;
  state: { retentionDays: number; items: ArtifactFixture[] };
}

function artifactFixtures(now: number): ArtifactFixture[] {
  const base = {
    kind: 'final',
    targetLang: 'zh',
    createdAt: now - 60_000,
    expiresAt: now + 3 * 86_400_000,
    available: true,
  };
  const items: ArtifactFixture[] = [
    {
      ...base,
      id: 'artifact-report',
      taskId: 'task-alpha-1234567890',
      taskName: '季度报告任务',
      fileName: '季度报告.txt.zh',
      sourceFileName: '季度报告.txt',
      sizeBytes: 1536,
      downloadUrl: '/artifacts/artifact-report/download',
    },
    {
      ...base,
      id: 'artifact-bundle',
      taskId: 'task-beta',
      taskName: '归档打包任务',
      fileName: 'bundle.zip',
      sourceFileName: 'bundle.zip',
      sizeBytes: 2 * 1024 * 1024,
      downloadUrl: '/artifacts/artifact-bundle/download',
    },
    {
      ...base,
      id: 'artifact-missing',
      taskId: 'task-expired-file',
      taskName: '磁盘清理后的任务',
      fileName: 'missing.json',
      sourceFileName: 'missing.json',
      sizeBytes: 42,
      downloadUrl: '/artifacts/artifact-missing/download',
      available: false,
    },
  ];
  for (let i = 1; i <= 11; i++) {
    const id = `artifact-page-${String(i).padStart(2, '0')}`;
    items.push({
      ...base,
      id,
      taskId: `task-page-${i}`,
      taskName: `分页任务 ${i}`,
      fileName: `result-${i}.txt`,
      sourceFileName: `source-${i}.txt`,
      sizeBytes: 1000 + i,
      downloadUrl: `/artifacts/${id}/download`,
    });
  }
  return items;
}

function artifactFormat(fileName: string): string {
  const ext = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase() : '';
  if (ext === 'json' || ext === 'txt' || ext === 'zip') return ext;
  return 'other';
}

async function openArtifacts(page: Page, request: APIRequestContext): Promise<ArtifactsMock> {
  const login = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
  expect(login.ok()).toBeTruthy();
  const { token } = (await login.json()) as { token: string };
  await page.addInitScript((t) => { try { localStorage.setItem('authToken', t); } catch {} }, token);

  const now = Date.now();
  const mock: ArtifactsMock = {
    requests: [],
    retentionPosts: [],
    deleteIds: [],
    failList: false,
    state: { retentionDays: 7, items: artifactFixtures(now) },
  };

  await page.route((url) => url.pathname === '/settings/artifacts', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { retentionDays: number };
      mock.retentionPosts.push(body);
      mock.state.retentionDays = body.retentionDays;
      mock.state.items = mock.state.items.filter((item) => item.createdAt + body.retentionDays * 86_400_000 > Date.now());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, retentionDays: body.retentionDays }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ retentionDays: mock.state.retentionDays }) });
  });

  await page.route((url) => url.pathname === '/artifacts', async (route) => {
    const url = new URL(route.request().url());
    mock.requests.push(url);
    if (mock.failList) {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟列表读取失败' }) });
      return;
    }
    const params = url.searchParams;
    const q = params.get('q')?.toLowerCase() ?? '';
    const format = params.get('format') ?? 'all';
    const matched = mock.state.items
      .filter((item) => item.createdAt + mock.state.retentionDays * 86_400_000 > Date.now())
      .filter((item) => format === 'all' || artifactFormat(item.fileName) === format)
      .filter((item) => !q || [item.id, item.taskId ?? '', item.taskName ?? '', item.fileName, item.sourceFileName]
        .some((value) => value.toLowerCase().includes(q)));
    const limit = Number(params.get('limit') ?? 20);
    const offset = Number(params.get('offset') ?? 0);
    const items = matched.slice(offset, offset + limit);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        items,
        total: matched.length,
        limit,
        offset,
        page: Math.floor(offset / limit) + 1,
        pageSize: limit,
        hasMore: offset + items.length < matched.length,
        retentionDays: mock.state.retentionDays,
      }),
    });
  });

  await page.route((url) => /^\/artifacts\/[^/]+$/.test(url.pathname), async (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop() ?? '');
    mock.deleteIds.push(id);
    mock.state.items = mock.state.items.filter((item) => item.id !== id);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, id }) });
  });

  return mock;
}

test('产物管理页：列表状态、筛选、分页与偏好记忆', async ({ page, request }) => {
  const mock = await openArtifacts(page, request);
  await page.goto('/ui#/artifacts');

  await expect(page.getByRole('heading', { name: '产物管理' })).toBeVisible();
  const rows = page.locator('#artifactsBody tr[data-artifact-id]');
  await expect(rows).toHaveCount(14);
  await expect(page.locator('#artifactsSummary')).toContainText('共 14 条保留中的产物，当前显示 1–14 条；保留期 7 天');
  expect(mock.requests[0]?.searchParams.get('limit')).toBe('20');
  expect(mock.requests[0]?.searchParams.get('offset')).toBe('0');
  await expect(page.locator('#artifactRetentionDays')).toHaveValue('7');

  const reportRow = rows.first();
  await expect(reportRow).toContainText('季度报告.txt.zh');
  await expect(reportRow).toContainText('来自 季度报告.txt');
  await expect(reportRow).toContainText('季度报告任务');
  await expect(reportRow).toContainText('task-alpha-1234567890');
  await expect(reportRow).toContainText('1.5 KB');
  await expect(reportRow.locator('.artifact-status')).toHaveText('可下载');
  await expect(reportRow.getByRole('button', { name: '下载' })).toBeEnabled();

  const missingRow = rows.nth(2);
  await expect(missingRow.locator('.artifact-status')).toHaveText('文件缺失');
  await expect(missingRow.getByRole('button', { name: '下载' })).toBeDisabled();

  await page.locator('#artifactPageSizeSelect').selectOption('10');
  await expect.poll(() => mock.requests.at(-1)?.searchParams.get('limit')).toBe('10');
  await expect(rows).toHaveCount(10);
  await expect(page.locator('#artifactsSummary')).toContainText('当前显示 1–10 条');
  await page.locator('#artifactsPager').getByRole('button', { name: '下一页' }).click();
  await expect.poll(() => mock.requests.at(-1)?.searchParams.get('offset')).toBe('10');
  await expect(rows).toHaveCount(4);
  await expect(page.locator('#artifactsSummary')).toContainText('当前显示 11–14 条');

  await page.selectOption('#artifactFormatSelect', 'zip');
  await expect.poll(() => mock.requests.at(-1)?.searchParams.get('format')).toBe('zip');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('bundle.zip');
  await expect(page.locator('#artifactResetFiltersBtn')).toBeVisible();

  await page.locator('#artifactSearchInput').fill('不存在');
  await page.locator('#artifactSearchInput').press('Enter');
  await expect(page.locator('#artifactsBody .artifacts-empty')).toContainText('没有符合当前筛选条件的产物');
  await expect(page.locator('#artifactsSummary')).toHaveText('没有符合当前筛选条件的产物');

  await page.locator('#artifactResetFiltersBtn').click();
  await expect(rows).toHaveCount(10);
  await expect(page.locator('#artifactsSummary')).toContainText('共 14 条保留中的产物，当前显示 1–10 条');
  await expect(page.locator('#artifactSearchInput')).toHaveValue('');
  await expect(page.locator('#artifactFormatSelect')).toHaveValue('all');

  await page.locator('#artifactSearchInput').fill('季度报告');
  await page.locator('#artifactSearchInput').press('Enter');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('季度报告.txt.zh');
  await page.selectOption('#artifactFormatSelect', 'txt');
  await expect.poll(() => mock.requests.at(-1)?.searchParams.get('format')).toBe('txt');

  const beforeReload = mock.requests.length;
  await page.reload();
  await expect.poll(() => mock.requests.length).toBeGreaterThan(beforeReload);
  const reloaded = mock.requests.at(-1);
  expect(reloaded?.searchParams.get('limit')).toBe('10');
  expect(reloaded?.searchParams.get('format')).toBe('txt');
  expect(reloaded?.searchParams.get('q')).toBeNull();
  expect(reloaded?.searchParams.get('offset')).toBe('0');
  await expect(page.locator('#artifactPageSizeSelect')).toHaveValue('10');
  await expect(page.locator('#artifactFormatSelect')).toHaveValue('txt');
  await expect(page.locator('#artifactSearchInput')).toHaveValue('');
  await expect(rows).toHaveCount(10);
  await expect(page.locator('#artifactsSummary')).toContainText('共 11 条匹配产物，当前显示 1–10 条');
});

test('产物管理页：保留期校验、保存成功与刷新失败重试', async ({ page, request }) => {
  const mock = await openArtifacts(page, request);
  await page.goto('/ui#/artifacts');

  const rows = page.locator('#artifactsBody tr[data-artifact-id]');
  await expect(rows).toHaveCount(14);
  const input = page.locator('#artifactRetentionDays');
  const feedback = page.locator('#artifactRetentionFeedback');

  for (const invalid of ['0', '14.5', '3651', 'abc', '']) {
    await input.fill(invalid);
    await page.locator('#artifactRetentionSaveBtn').click();
    await expect(feedback).toHaveClass(/is-error/);
    expect(mock.retentionPosts).toHaveLength(0);
  }
  await expect(input).toBeEditable();

  await input.fill('21');
  await page.locator('#artifactRetentionSaveBtn').click();
  await expect.poll(() => mock.retentionPosts).toEqual([{ retentionDays: 21 }]);
  await expect(feedback).toHaveClass(/is-ok/);
  await expect(feedback).toContainText('保留期已更新为 21 天');
  await expect(page.locator('#toast')).toContainText('产物保留期已设为 21 天');
  await expect(input).toHaveValue('21');
  await expect(input).toBeEditable();
  await expect(page.locator('#artifactsSummary')).toContainText('保留期 21 天');

  // 聚焦编辑中的保留期输入不应被后台列表刷新覆盖。
  await input.fill('30');
  await input.focus();
  const beforeRefresh = mock.requests.length;
  await page.locator('#artifactRefreshBtn').evaluate((button: HTMLButtonElement) => button.click());
  await expect.poll(() => mock.requests.length).toBeGreaterThan(beforeRefresh);
  await expect(input).toHaveValue('30');
  await input.blur();
  await expect(input).toHaveValue('30');

  mock.failList = true;
  await page.locator('#artifactRefreshBtn').click();
  await expect(page.locator('#artifactsError')).toBeVisible();
  await expect(page.locator('#artifactsErrorText')).toContainText('加载产物失败');
  await expect(rows).toHaveCount(14);
  await expect(page.locator('#artifactsBusy')).toBeHidden();

  mock.failList = false;
  const beforeRetry = mock.requests.length;
  await page.locator('#artifactsRetryBtn').click();
  await expect(page.locator('#artifactsError')).toBeHidden();
  await expect.poll(() => mock.requests.length).toBeGreaterThan(beforeRetry);
  await expect(rows).toHaveCount(14);
});

test('产物管理页：确认后删除并重新加载列表', async ({ page, request }) => {
  const mock = await openArtifacts(page, request);
  await page.goto('/ui#/artifacts');
  const rows = page.locator('#artifactsBody tr[data-artifact-id]');
  await expect(rows).toHaveCount(14);

  const dialogs: string[] = [];
  page.once('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  const report = rows.first();
  await report.getByRole('button', { name: '删除' }).click();
  expect(dialogs[0]).toContain('确认删除产物「季度报告.txt.zh」');
  expect(mock.deleteIds).toEqual([]);
  await expect(rows).toHaveCount(14);

  page.once('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.accept();
  });
  await report.getByRole('button', { name: '删除' }).click();
  await expect.poll(() => mock.deleteIds).toEqual(['artifact-report']);
  await expect(page.locator('#toast')).toContainText('产物已删除：季度报告.txt.zh');
  await expect(rows).toHaveCount(13);
  await expect(rows.first()).toContainText('bundle.zip');
});
