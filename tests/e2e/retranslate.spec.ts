import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

interface MockEntry {
  idx: number;
  state: 'retranslated' | 'needs_retranslate';
  source: string;
  currentTarget: string;
  versions: Array<{ id: number; idx: number; target: string; node_id: string; selected: number }>;
  backupTarget: string | null;
}

interface RetranslateMock {
  emptied: boolean;
  mixed: boolean;
  failVersions: number;
  versionRequests: URL[];
  selects: string[];
  runPosts: unknown[];
  markedPosts: unknown[];
  keepPosts: unknown[];
  tasksRequests: number;
}

function entry(idx: number): MockEntry {
  return {
    idx,
    state: 'retranslated',
    source: `Source ${idx}`,
    currentTarget: `Source ${idx}`,
    versions: [{ id: 100 + idx, idx, target: `候选译文 ${idx}`, node_id: 'node-a', selected: 0 }],
    backupTarget: null,
  };
}

async function openRetranslate(page: Page, request: APIRequestContext): Promise<RetranslateMock> {
  const login = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
  expect(login.ok()).toBeTruthy();
  const { token } = (await login.json()) as { token: string };
  await page.addInitScript((t) => { try { localStorage.setItem('authToken', t); } catch {} }, token);

  const mock: RetranslateMock = {
    emptied: false,
    mixed: false,
    failVersions: 0,
    versionRequests: [],
    selects: [],
    runPosts: [],
    markedPosts: [],
    keepPosts: [],
    tasksRequests: 0,
  };

  await page.route((url) => url.pathname === '/tasks', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    mock.tasksRequests++;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ id: 'T1', status: 'pending' }]),
    });
  });

  await page.route((url) => url.pathname === '/tasks/T1/versions', async (route) => {
    const url = new URL(route.request().url());
    mock.versionRequests.push(url);
    if (mock.failVersions > 0) {
      mock.failVersions--;
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'database temporarily unavailable' }) });
      return;
    }
    const pageNo = Number(url.searchParams.get('page') ?? 1);
    const pageSize = Number(url.searchParams.get('pageSize') ?? 10);
    if (mock.emptied) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ entries: [], total: 0, page: pageNo, pageSize, stateCounts: { retranslated: 0, needs_retranslate: 0 } }),
      });
      return;
    }
    const all: MockEntry[] = mock.mixed
      ? [
          entry(2),
          { idx: 1, state: 'needs_retranslate', source: 'Source 1', currentTarget: '旧译文 1', versions: [], backupTarget: null },
        ]
      : Array.from({ length: 11 }, (_, i) => entry(i + 1));
    const selectionCount = all.filter((item) => item.state === 'retranslated').length;
    const retranslateCount = all.filter((item) => item.state === 'needs_retranslate').length;
    const start = (pageNo - 1) * pageSize;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        entries: all.slice(start, start + pageSize),
        total: all.length,
        page: pageNo,
        pageSize,
        stateCounts: { retranslated: selectionCount, needs_retranslate: retranslateCount },
      }),
    });
  });

  await page.route((url) => /^\/tasks\/T1\/versions\/\d+\/select$/.test(url.pathname), async (route) => {
    mock.selects.push(new URL(route.request().url()).pathname);
    // 业务失败使用 HTTP 200 + {ok:false,error}，前端必须读取响应而不是仅凭 HTTP 2xx 报成功。
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'version not found' }) });
  });

  await page.route((url) => url.pathname === '/tasks/T1/retranslate-marked', async (route) => {
    mock.markedPosts.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, count: 2 }) });
  });

  await page.route((url) => url.pathname === '/tasks/T1/run', async (route) => {
    mock.runPosts.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, id: 'T1' }) });
  });

  await page.route((url) => /^\/ledger\/T1\/\d+\/retranslate$/.test(url.pathname), async (route) => {
    const body = route.request().postDataJSON() as { retranslate?: boolean; keepOriginal?: boolean };
    if (body.retranslate) {
      mock.emptied = true;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, changed: 1 }) });
      return;
    }
    if (body.keepOriginal) {
      mock.keepPosts.push(body);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, keepOriginal: true, skipped: false, backupSaved: false, backupTarget: null }),
      });
      return;
    }
    await route.continue();
  });

  return mock;
}

test('重译管理页：业务失败不假成功，对比在刷新后保留，末页清空自动回到合法页', async ({ page, request }) => {
  const mock = await openRetranslate(page, request);
  await page.goto('/ui#/retranslate');

  await expect(page.getByRole('heading', { name: '重译管理' })).toBeVisible();
  await expect(page.locator('#rtSummary')).toContainText('共 11 条：待选择 11 条，需重译 0 条');
  expect(mock.versionRequests[0].searchParams.get('managed')).toBe('1');
  expect(mock.versionRequests[0].searchParams.get('paged')).toBe('1');
  expect(mock.versionRequests[0].searchParams.get('pageSize')).toBe('10');
  await expect(page.locator('#rtStartBtn')).toHaveText('标记全部需重译并启动翻译');

  await page.locator('#rtPager button[data-p="next"]').click();
  await expect(page.locator('#rtSummary')).toContainText('当前第 2/2 页');
  await expect(page.locator('#rtBody button[data-action="select-version"][data-idx="11"]')).toBeVisible();

  await page.locator('#rtBody button[data-action="compare-version"][data-idx="11"]').click();
  const compare = page.locator('#rtBody .ver-compare:not([hidden])');
  await expect(compare).toContainText('候选尚未采用');

  const beforeSelect = mock.versionRequests.length;
  await page.locator('#rtBody button[data-action="select-version"][data-idx="11"]').click();
  await expect(page.locator('#toast')).toContainText('采用译文失败：所选版本已不存在');
  await expect.poll(() => mock.versionRequests.length).toBeGreaterThan(beforeSelect);
  expect(mock.selects.length).toBe(1);
  await expect(compare).toContainText('候选尚未采用');

  const beforeMark = mock.versionRequests.length;
  await page.locator('#rtBody button[data-action="mark-retranslate"][data-idx="11"]').click();
  await expect.poll(() => mock.versionRequests.length).toBeGreaterThanOrEqual(beforeMark + 2);
  await expect(page.locator('#rtSummary')).toContainText('当前第 1/1 页');
  await expect(page.locator('#rtSummary')).toContainText('共 0 条');
  await expect(page.locator('#rtBody')).toContainText('暂无待选择或需重译词条');
  const lastPageRequested = mock.versionRequests[mock.versionRequests.length - 1];
  expect(lastPageRequested.searchParams.get('page')).toBe('1');
});

test('重译管理页：加载失败可重试，不伪装为空；整队列动作和未备份结果如实提示', async ({ page, request }) => {
  const mock = await openRetranslate(page, request);
  mock.failVersions = 1;
  mock.mixed = true;
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.accept();
  });
  await page.goto('/ui#/retranslate');

  await expect(page.locator('#rtAlert')).toBeVisible();
  await expect(page.locator('#rtAlert')).toContainText('重译列表加载失败');
  await expect(page.locator('#rtBody')).not.toContainText('暂无待选择或需重译词条');
  await page.locator('#rtAlertRetry').click();
  await expect(page.locator('#rtAlert')).toBeHidden();
  await expect(page.locator('#rtSummary')).toContainText('共 2 条：待选择 1 条，需重译 1 条');
  await expect(page.locator('#rtBody button[data-action="select-version"][data-idx="2"]')).toBeVisible();

  const runButton = page.locator('#rtBody button[data-action="run-retranslate"][data-idx="1"]');
  await expect(runButton).toHaveText('启动任务翻译');
  await expect(runButton).toHaveAttribute('title', /整个任务的翻译队列/);
  const beforeRun = mock.versionRequests.length;
  await runButton.click();
  await expect(page.locator('#toast')).toContainText('已启动任务翻译队列（将处理队列中全部待翻译/需重译词条，不限当前词条）');
  await expect.poll(() => mock.versionRequests.length).toBeGreaterThan(beforeRun);

  const beforeKeep = mock.versionRequests.length;
  await page.locator('#rtBody button[data-action="keep-original"][data-idx="2"]').click();
  await expect(page.locator('#toast')).toContainText('未找到可备份的候选或旧译文，无法找回');
  expect(dialogs[dialogs.length - 1]).toContain('系统会先备份最新一条非空候选译文');
  expect(mock.keepPosts).toEqual([{ keepOriginal: true }]);
  await expect.poll(() => mock.versionRequests.length).toBeGreaterThan(beforeKeep);

  const beforeTop = mock.versionRequests.length;
  await page.locator('#rtStartBtn').click();
  await expect(page.locator('#toast')).toContainText('已将 2 条词条设为需重译并启动任务翻译队列（队列中的其他待处理词条也可能运行）');
  expect(mock.markedPosts).toEqual([{}]);
  expect(mock.runPosts).toEqual([{ targetLang: 'zh-CN' }, { targetLang: 'zh-CN' }]);
  await expect.poll(() => mock.versionRequests.length).toBeGreaterThan(beforeTop);
});
