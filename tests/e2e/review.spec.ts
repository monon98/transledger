import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

type Row = Record<string, unknown>;
type Task = { id: string; status: string };
type Mock = {
  tasks: Task[];
  rows: Record<string, Row[]>;
  legacy: boolean;
  delays: Record<string, number>;
  getPages: string[];
  getQueries: URL[];
  retranslatePosts: Array<{ path: string; body: Record<string, unknown> }>;
  applyPosts: Array<{ path: string; body: Record<string, unknown> }>;
  candidatePosts: string[];
  batchPosts: Array<{ path: string; body: Record<string, unknown> }>;
  validateStartPosts: Array<Record<string, unknown>>;
  validateGetCount: number;
  applyGate: Promise<void> | null;
  applyResponses: Array<Record<string, unknown>>;
  retranslateResponses: Array<Record<string, unknown>>;
  batchResponses: Array<Record<string, unknown>>;
  validateGets: Array<Record<string, unknown>>;
};

function reviewRow(idx: number, state = 'translated', extra: Row = {}): Row {
  return {
    idx,
    task_id: 'T1',
    state,
    source: `原文 ${idx}`,
    target: state === 'untranslated' ? '' : `译文 ${idx}`,
    origin: 'auto',
    error: null,
    state_reason: null,
    backup_target: null,
    ...extra,
  };
}

function stateCounts(rows: Row[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const key = String(row.state || 'translated');
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

async function openReview(page: Page, request: APIRequestContext, options: { tasks?: Task[]; rows?: Row[]; legacy?: boolean } = {}): Promise<Mock> {
  const login = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
  expect(login.ok()).toBeTruthy();
  const { token } = (await login.json()) as { token: string };
  await page.addInitScript((t) => { try { localStorage.setItem('authToken', t); } catch {} }, token);

  const mock: Mock = {
    tasks: options.tasks ?? [{ id: 'T1', status: 'pending' }],
    rows: { T1: options.rows ?? Array.from({ length: 10 }, (_, i) => reviewRow(i + 1)) },
    legacy: options.legacy === true,
    delays: {},
    getPages: [],
    getQueries: [],
    retranslatePosts: [],
    applyPosts: [],
    candidatePosts: [],
    batchPosts: [],
    validateStartPosts: [],
    validateGetCount: 0,
    applyGate: null,
    applyResponses: [],
    retranslateResponses: [],
    batchResponses: [],
    validateGets: [],
  };

  await page.route((url) => url.pathname === '/tasks', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mock.tasks) });
  });

  await page.route((url) => url.pathname === '/ledger', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    const url = new URL(route.request().url());
    mock.getQueries.push(url);
    const tid = url.searchParams.get('taskId') || mock.tasks[0]?.id || '';
    const delay = mock.delays[tid] || 0;
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const all = [...(mock.rows[tid] || [])];
    if (mock.legacy) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(all) }).catch(() => {});
      return;
    }
    const status = url.searchParams.get('status') || 'all';
    const source = (url.searchParams.get('sourceKeyword') || '').toLowerCase();
    const target = (url.searchParams.get('targetKeyword') || '').toLowerCase();
    const filtered = all.filter((row) => {
      if (status !== 'all' && String(row.state) !== status) return false;
      if (source && !String(row.source || '').toLowerCase().includes(source)) return false;
      if (target && !String(row.target || '').toLowerCase().includes(target)) return false;
      return true;
    });
    const pageNo = Number(url.searchParams.get('page') || 1);
    const pageSize = Number(url.searchParams.get('pageSize') || 10);
    mock.getPages.push(String(pageNo));
    const body = {
      rows: filtered.slice((pageNo - 1) * pageSize, pageNo * pageSize),
      total: filtered.length,
      counts: stateCounts(filtered),
    };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {});
  });

  await page.route((url) => /^\/ledger\/[^/]+\/\d+\/retranslate$/.test(url.pathname), async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    mock.retranslatePosts.push({ path: new URL(route.request().url()).pathname, body });
    const response = mock.retranslateResponses.shift() || { ok: true, changed: 1 };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(response) });
  });

  await page.route((url) => /^\/ledger\/[^/]+\/\d+\/restore-backup$/.test(url.pathname), async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, target: '找回的旧译文' }) });
  });

  await page.route((url) => /^\/ledger\/[^/]+\/\d+\/translate-candidates$/.test(url.pathname), async (route) => {
    mock.candidatePosts.push(new URL(route.request().url()).pathname);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, source: '原文 2', candidates: [{ nodeId: 'node-a', text: '节点候选译文' }], missingNodes: ['node-b'] }),
    });
  });

  await page.route((url) => /^\/ledger\/[^/]+\/\d+\/apply-translation$/.test(url.pathname), async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    mock.applyPosts.push({ path: new URL(route.request().url()).pathname, body });
    if (mock.applyGate) await mock.applyGate;
    const response = mock.applyResponses.shift() || { ok: true, changed: true, backupSaved: false };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(response) }).catch(() => {});
  });

  await page.route((url) => /^\/ledger\/batch-(?:retranslate|keep-original|translated)$/.test(url.pathname), async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    mock.batchPosts.push({ path: new URL(route.request().url()).pathname, body });
    const response = mock.batchResponses.shift() || { ok: true, affected: 10, unchanged: 0, skippedManual: 0, invalid: 0, backupsSaved: 0 };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(response) });
  });

  await page.route((url) => url.pathname === '/ledger/validate-all', async (route) => {
    mock.validateStartPosts.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ ok: true, jobId: 'J1', taskId: 'T1', status: 'running', total: 4 }) });
  });

  await page.route((url) => url.pathname === '/ledger/validate-all/J1', async (route) => {
    mock.validateGetCount++;
    if (mock.validateGetCount === 1) {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'temporary progress outage' }) });
      return;
    }
    const response = mock.validateGets.shift() || {
      jobId: 'J1', taskId: 'T1', status: 'done', total: 4, processed: 4,
      summary: { checked: 4, passed: 2, needsRetranslate: 1, existingNeedsRetranslate: 1, byReason: { term: 1 }, currentNeedsRetranslate: 1 },
    };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(response) });
  });

  return mock;
}

test('翻译审校页：修改与候选闭环、业务无变化不刷新、批量人工词条二次确认与末页回退', async ({ page, request }) => {
  const mock = await openReview(page, request, { rows: Array.from({ length: 11 }, (_, i) => reviewRow(i + 1, 'retranslated')) });
  await page.goto('/ui#/review');
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.accept();
  });

  await expect(page.getByRole('heading', { name: '翻译审校', exact: true })).toBeVisible();
  await expect(page.locator('#reviewBody tr')).toHaveCount(10);
    await expect(page.locator('#reviewSummary')).toContainText('当前筛选 11 条 · 本任务共 11 条 · 无需翻译 0 · 待选择 11');
  expect(mock.getQueries[0].searchParams.get('paged')).toBe('1');
  expect(mock.getQueries[0].searchParams.get('taskId')).toBe('T1');

  const row2 = page.locator('#reviewBody tr').filter({ has: page.locator('[data-idx="2"]') });
  await row2.locator('button[data-action="manual-target"]').click();
  const dialog = page.locator('#reviewEditDialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#reviewEditText')).toHaveValue('译文 2');
  await page.locator('#reviewEditText').fill('手工新译文');
  mock.applyResponses = [{ ok: true }, { ok: true, changed: true, backupSaved: false }];
  await page.locator('#reviewEditSave').click();
  await expect(page.locator('#reviewEditError')).toContainText('服务端未返回修改结果');
  await expect(dialog).toBeVisible();
  expect(mock.applyPosts[0]).toEqual({ path: '/ledger/T1/2/apply-translation', body: { text: '手工新译文' } });

  await page.locator('#reviewEditSave').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#toast')).toContainText('译文已保存');
  await expect.poll(() => mock.applyPosts.length).toBe(2);

  await row2.locator('button[data-action="manual-translate"]').click();
  await expect(dialog).toBeVisible();
  await expect(page.locator('#reviewEditTitle')).toContainText('选择翻译候选');
  await expect(page.locator('#reviewCandidateList')).toContainText('节点候选译文');
  await expect(page.locator('#reviewCandidateMissing')).toContainText('node-b');
  expect(mock.candidatePosts).toEqual(['/ledger/T1/2/translate-candidates']);
  const getsBeforeCandidate = mock.getPages.length;
  mock.applyResponses = [{ ok: true, changed: true, backupSaved: false }];
  await page.locator('#reviewCandidateList button[data-candidate="0"]').click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => mock.getPages.length).toBeGreaterThan(getsBeforeCandidate);
  expect(mock.applyPosts[2]).toEqual({ path: '/ledger/T1/2/apply-translation', body: { text: '节点候选译文', nodeId: 'node-a' } });
  expect(dialogs.some((text) => text.includes('采用翻译节点 node-a'))).toBeTruthy();

  const getsBeforeNoChange = mock.getPages.length;
  mock.retranslateResponses = [{ ok: true, changed: 0 }];
  await row2.locator('button[data-action="mark"]').click();
  await expect(page.locator('#toast')).toContainText('状态未变化');
  expect(mock.retranslatePosts[0]).toEqual({ path: '/ledger/T1/2/retranslate', body: { retranslate: true } });
  await page.waitForTimeout(250);
  expect(mock.getPages.length).toBe(getsBeforeNoChange);

  mock.batchResponses = [
    { ok: true, affected: 0, unchanged: 0, skippedManual: 10, invalid: 0, includeManual: false },
    { ok: true, affected: 10, unchanged: 0, skippedManual: 0, invalid: 0, includeManual: true },
  ];
  await page.locator('#reviewMarkPageBtn').click();
  await expect.poll(() => mock.batchPosts.length).toBe(2);
  expect(mock.batchPosts[0].body).toMatchObject({ includeManual: false });
  expect(mock.batchPosts[1].body).toMatchObject({ includeManual: true });
  expect((mock.batchPosts[1].body.entries as unknown[]).length).toBe(10);
  await expect(page.locator('#toast')).toContainText('已设为需重译 10 条');
  expect(dialogs.some((text) => text.includes('已跳过 10 条人工词条'))).toBeTruthy();

  await page.locator('#reviewPager button[data-p="next"]').click();
  await expect(page.locator('#reviewBody tr')).toHaveCount(1);
    await expect(page.locator('#reviewBody')).toContainText('原文 11');
  mock.rows.T1 = [];
  const beforeMark = mock.getPages.length;
  mock.retranslateResponses = [{ ok: true, changed: 1 }];
  await page.locator('#reviewBody button[data-action="mark"][data-idx="11"]').click();
  await expect.poll(() => mock.getPages.length).toBeGreaterThan(beforeMark);
  await expect.poll(() => mock.getPages[mock.getPages.length - 1]).toBe('1');
  await expect(page.locator('#reviewBody')).toContainText('当前筛选条件下没有词条');
  await expect(page.locator('#reviewSummary')).toContainText('当前筛选 0 条');
});

test('翻译审校页：旧数组响应缺 counts 仍按完整筛选结果统计', async ({ page, request }) => {
  const rows = [
    ...Array.from({ length: 8 }, (_, i) => reviewRow(i + 1, 'translated')),
    ...Array.from({ length: 5 }, (_, i) => reviewRow(i + 9, 'needs_retranslate')),
  ];
  await openReview(page, request, { rows, legacy: true });
  await page.goto('/ui#/review');
  await expect(page.locator('#reviewBody tr')).toHaveCount(10);
  await expect(page.locator('#reviewSummary')).toContainText('当前筛选 13 条 · 本任务共 13 条');
  await expect(page.locator('#reviewSummary')).toContainText('翻译完成 8');
  await expect(page.locator('#reviewSummary')).toContainText('需重译 5');

  await page.locator('#reviewStatusFilter').selectOption('needs_retranslate');
  await expect(page.locator('#reviewBody tr')).toHaveCount(5);
  await expect(page.locator('#reviewSummary')).toContainText('当前筛选 5 条 · 本任务共 5 条');
  await expect(page.locator('#reviewBody button[data-idx="1"]')).toHaveCount(0);
});

test('翻译审校页：校验进度失败可重试并回显最终摘要', async ({ page, request }) => {
    const mock = await openReview(page, request);
    page.on('dialog', (dialog) => { void dialog.accept(); });
    await page.goto('/ui#/review');
  await expect(page.locator('#reviewBody tr')).toHaveCount(10);
  await expect(page.locator('#reviewRunBtn')).toBeEnabled();
  await expect(page.locator('#reviewPauseBtn')).toBeEnabled();
  await expect(page.locator('#reviewRetryFailedBtn')).toBeDisabled();

  await page.locator('#reviewValidateBtn').click();
    await expect(page.locator('#reviewValidateSummary')).toContainText('校验进度获取失败：500 Internal Server Error：temporary progress outage');
  await expect(page.locator('#reviewValidateRetryRow')).toBeVisible();
  expect(mock.validateStartPosts).toEqual([{ taskId: 'T1', async: true }]);

  mock.validateGets = [
    { jobId: 'J1', taskId: 'T1', status: 'running', total: 4, processed: 2, etaMs: 61000 },
    {
      jobId: 'J1', taskId: 'T1', status: 'done', total: 4, processed: 4,
      summary: { checked: 4, passed: 2, needsRetranslate: 1, existingNeedsRetranslate: 1, byReason: { term: 1 }, currentNeedsRetranslate: 1 },
    },
  ];
  await page.locator('#reviewValidateRetry').click();
  await expect(page.locator('#reviewValidateSummary')).toContainText('全量校验中 2/4（50%） · 约剩 1:01', { timeout: 5000 });
  await expect(page.locator('#reviewValidateRetryRow')).toBeHidden();
  await expect(page.locator('#reviewValidateSummary')).toContainText('校验完成：共校验 4 条，通过 2 条', { timeout: 6000 });
  await expect(page.locator('#reviewValidateSummary')).toContainText('当前状态：需重译 1 条');
  await expect(page.locator('#reviewValidateRetryRow')).toBeHidden();
  await expect(page.locator('#toast')).toContainText('全量校验完成');
  await expect(page.locator('#reviewValidateBtn')).toBeEnabled();
});

test('翻译审校页：快速切回任务时丢弃旧请求，离开页面时关闭并隔离迟到保存响应', async ({ page, request }) => {
  const mock = await openReview(page, request, {
    tasks: [{ id: 'T1', status: 'failed' }, { id: 'T2', status: 'pending' }],
  });
  mock.rows.T2 = [reviewRow(20, 'translated', { task_id: 'T2', source: 'T2 原文', target: 'T2 译文' })];
  mock.delays.T2 = 350;
  await page.goto('/ui#/review');
  await expect(page.locator('#reviewBody')).toContainText('原文 1');
  await expect(page.locator('#reviewRetryFailedBtn')).toBeEnabled();
  await expect(page.locator('#reviewRunBtn')).toBeDisabled();
  await expect(page.locator('#reviewPauseBtn')).toBeDisabled();

  const getsBeforeSwitch = mock.getPages.length;
  await page.locator('#reviewTaskSelect').selectOption('T2');
  await expect.poll(() => mock.getQueries.some((url) => url.searchParams.get('taskId') === 'T2')).toBe(true);
  await page.locator('#reviewTaskSelect').selectOption('T1');
  await expect.poll(() => mock.getPages.length).toBeGreaterThan(getsBeforeSwitch);
  await page.waitForTimeout(500);
  await expect(page.locator('#reviewBody')).toContainText('原文 1');
  await expect(page.locator('#reviewBody')).not.toContainText('T2 原文');

  let releaseApply!: () => void;
  mock.applyGate = new Promise<void>((resolve) => { releaseApply = resolve; });
  await page.locator('#reviewBody button[data-action="manual-target"][data-idx="1"]').click();
  await expect(page.locator('#reviewEditDialog')).toBeVisible();
  await page.locator('#reviewEditText').fill('离开页面前保存');
  mock.applyResponses = [{ error: 'late failure' }];
  await page.locator('#reviewEditSave').click();
  await expect.poll(() => mock.applyPosts.length).toBe(1);
  await page.evaluate(() => { window.location.hash = '#/tasks'; });
    await expect(page.getByRole('heading', { name: '任务列表', exact: true })).toBeVisible();
  await expect(page.locator('#reviewEditDialog')).toBeHidden();
  releaseApply();
  await page.waitForTimeout(250);
  await expect(page.locator('#reviewEditDialog')).toBeHidden();
  await expect(page.locator('#reviewEditError')).toBeHidden();
  await expect(page.locator('#toast')).not.toContainText('late failure');
});
