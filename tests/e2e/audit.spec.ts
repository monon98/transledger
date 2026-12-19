import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

interface AuditFixture {
  id: string;
  ts: number;
  task_id: string | null;
  actor: string;
  action: string;
  target: string;
  result: string;
  meta: string;
}

function fixtures(): AuditFixture[] {
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  const today = noon.getTime();
  return [
    {
      id: 'a1', ts: today, task_id: 'task-42', actor: 'user', action: 'ledger.apply-translation',
      target: 'task-42#1', result: 'ok',
      meta: JSON.stringify({ state: 'translated', prevTarget: 'Hello', newTarget: '你好', nodeId: 'n1', backup: true }),
    },
    {
      id: 'a2', ts: today - 60_000, task_id: 'task-9', actor: '', action: 'legacy.custom',
      target: 'legacy-target', result: 'mystery', meta: '{bad',
    },
    {
      id: 'a3', ts: today - 86_400_000, task_id: null, actor: 'system', action: 'subscription_auto_removed',
      target: 'https://example.com/sub?token=abc', result: 'removed', meta: '{}',
    },
  ];
}

function manyFixtures(count: number): AuditFixture[] {
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  const base = noon.getTime();
  return Array.from({ length: count }, (_, i) => ({
    id: 'm' + i,
    ts: base - i * 1000,
    task_id: 'task-' + (i + 1),
    actor: 'user',
    action: 'ledger.keep-original',
    target: 'task-' + (i + 1) + '#0',
    result: 'ok',
    meta: '{}',
  }));
}

async function openAudit(page: Page, request: APIRequestContext, rows: AuditFixture[]) {
  const login = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
  expect(login.ok()).toBeTruthy();
  const { token } = (await login.json()) as { token: string };
  await page.addInitScript((t) => { try { localStorage.setItem('authToken', t); } catch {} }, token);
  const listRequests: URL[] = [];
  const exportRequests: URL[] = [];
  await page.route(/\/audit(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url());
    listRequests.push(url);
    const params = url.searchParams;
    let matched = rows.slice();
    const q = params.get('q');
    if (q) matched = matched.filter((r) => [r.id, r.task_id, r.actor, r.action, r.target, r.result, r.meta].some((v) => v != null && String(v).includes(q)));
    const taskId = params.get('taskId');
    if (taskId) matched = matched.filter((r) => r.task_id === taskId);
    const actor = params.get('actor');
    if (actor === 'system') matched = matched.filter((r) => r.actor === 'system' || r.actor === '');
    else if (actor) matched = matched.filter((r) => r.actor === actor);
    const action = params.get('action');
    if (action) matched = matched.filter((r) => r.action === action);
    const result = params.get('result');
    if (result) matched = matched.filter((r) => r.result === result);
    const limit = Number(params.get('limit') || 20);
    const offset = Number(params.get('offset') || 0);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: matched.slice(offset, offset + limit), total: matched.length, limit, offset, retentionDays: 30 }),
    });
  });
  await page.route(/\/audit\/export(?:\?.*)?$/, async (route) => {
    exportRequests.push(new URL(route.request().url()));
    await route.fulfill({
      status: 200,
      contentType: 'text/csv; charset=utf-8',
      headers: { 'content-disposition': 'attachment; filename="audit.csv"' },
      body: 'id,ts,actor,result\r\n"a1",1,"user","ok"\r\n',
    });
  });
  return { listRequests, exportRequests };
}

test('审计页：直达路由、中文呈现、详情展开与原始备注回退', async ({ page, request }) => {
  const rows = fixtures();
  const { listRequests } = await openAudit(page, request, rows);
  await page.goto('/ui#/audit');

  await expect(page.getByRole('heading', { name: '审计日志' })).toBeVisible();
  await expect(page.locator('#auditStatus')).toContainText('共 3 条记录');
  expect(listRequests[0]?.searchParams.get('limit')).toBe('20');
  expect(listRequests[0]?.searchParams.get('offset')).toBe('0');
  await expect(page.locator('#auditRetentionText')).toContainText('30 天');
  await expect(page.locator('#auditTzNote')).toContainText('UTC');
  await expect(page.locator('#auditTableWrap')).toBeVisible();
  await expect(page.locator('#auditEmpty')).toBeHidden();

  const dayRows = page.locator('#auditBody tr.audit-day-row');
  const rowsLoc = page.locator('#auditBody tr.audit-row');
  await expect(rowsLoc).toHaveCount(3);
  await expect(dayRows).toHaveCount(2);

  await expect(rowsLoc.nth(0)).toContainText('修改译文');
  await expect(rowsLoc.nth(0)).toContainText('ledger.apply-translation');
  await expect(rowsLoc.nth(0)).toContainText('人工');
  await expect(rowsLoc.nth(0)).toContainText('任务 task-42');
  await expect(rowsLoc.nth(0)).toContainText('成功');
  await expect(rowsLoc.nth(0)).toContainText('Hello → 你好 · 状态：翻译完成 · 已保存旧译文备份');
  await expect(rowsLoc.nth(1)).toContainText('系统');
  await expect(rowsLoc.nth(1)).toContainText('legacy.custom');
  await expect(rowsLoc.nth(1)).toContainText('mystery');
  await expect(rowsLoc.nth(1)).toContainText('备注 JSON 解析失败，展开查看原始内容');
  await expect(rowsLoc.nth(2)).toContainText('自动移除代理订阅');
  await expect(rowsLoc.nth(2)).toContainText('已移除');
  await expect(rowsLoc.nth(2).locator('.audit-col-meta')).toHaveText('—');
  await expect(rowsLoc.nth(2).getByRole('button', { name: /详情/ })).toHaveCount(0);

  const toggle0 = rowsLoc.nth(0).locator('button.audit-detail-toggle');
  await expect(toggle0).toHaveAttribute('aria-label', '查看第 1 条审计记录详情');
  await toggle0.click();
  await expect(toggle0).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle0).toHaveAttribute('aria-label', '收起第 1 条审计记录详情');
  await expect(toggle0).toHaveText('收起');
  const detail0 = page.locator('#auditDetail-0');
  await expect(detail0).toBeVisible();
  await expect(detail0.locator('.audit-detail-title')).toHaveText('操作详情与备注');
  await expect(detail0).toContainText('状态');
  await expect(detail0).toContainText('翻译完成');
  await expect(detail0).toContainText('原译文');
  await expect(detail0).toContainText('Hello');
  await expect(detail0).toContainText('翻译节点');
  await expect(detail0).toContainText('n1');
  await expect(detail0.locator('.audit-key-code', { hasText: 'nodeId' })).toBeVisible();
  await expect(detail0.locator('.audit-key-code', { hasText: '状态' })).toHaveCount(0);
  await expect(detail0.locator('.audit-detail-warning')).toHaveCount(0);
  await toggle0.click();
  await expect(toggle0).toHaveAttribute('aria-expanded', 'false');
  await expect(detail0).toBeHidden();

  const toggle1 = rowsLoc.nth(1).locator('button.audit-detail-toggle');
  await toggle1.click();
  const detail1 = page.locator('#auditDetail-1');
  await expect(detail1).toBeVisible();
  await expect(detail1.locator('.audit-detail-warning')).toContainText('不是合法 JSON');
  await expect(detail1.locator('.audit-raw')).toHaveText('{bad');

  // 点目标回填关键词并重新查询；关键词重置后恢复全部记录
  await rowsLoc.nth(0).getByRole('button', { name: 'task-42#1', exact: true }).click();
  await expect(page.locator('#auditSearch')).toHaveValue('task-42#1');
  await expect.poll(() => listRequests.at(-1)?.searchParams.get('q')).toBe('task-42#1');
  await expect(rowsLoc).toHaveCount(1);
  await expect(page.locator('#auditTableWrap')).toBeVisible();
  await page.getByRole('button', { name: '重置筛选' }).click();
  await expect(page.locator('#auditSearch')).toHaveValue('');
  await expect(rowsLoc).toHaveCount(3);
  expect(listRequests.at(-1)?.searchParams.get('offset')).toBe('0');

  // 点任务 ID 写入任务筛选
  await rowsLoc.nth(0).getByRole('button', { name: 'task-42', exact: true }).click();
  await expect(page.locator('#auditTaskId')).toHaveValue('task-42');
  await expect.poll(() => listRequests.at(-1)?.searchParams.get('taskId')).toBe('task-42');
  await expect(rowsLoc).toHaveCount(1);
  await page.getByRole('button', { name: '重置筛选' }).click();
  await expect(rowsLoc).toHaveCount(3);
});

test('审计页：日期校验、筛选、导出与本地记忆、空结果', async ({ page, request }) => {
  const rows = fixtures();
  const { listRequests, exportRequests } = await openAudit(page, request, rows);
  await page.goto('/ui#/audit');
  await expect(page.locator('#auditStatus')).toContainText('共 3 条记录');

  await page.locator('#auditFrom').fill('2026-01-02');
  await page.locator('#auditTo').fill('2026-01-01');
  await expect(page.locator('#auditError')).toBeVisible();
  await expect(page.locator('#auditErrorText')).toContainText('开始日期不能晚于结束日期');
  await expect(page.locator('#auditStatus')).toContainText('筛选条件有误：开始日期不能晚于结束日期');
  expect(listRequests.at(-1)?.searchParams.get('fromDate')).toBeNull();
  await expect(page.locator('#auditTableWrap')).toBeVisible();

  await page.getByRole('button', { name: '重置筛选' }).click();
  await expect(page.locator('#auditError')).toBeHidden();
  await expect(page.locator('#auditFrom')).toHaveValue('');
  await expect(page.locator('#auditTo')).toHaveValue('');

  await page.selectOption('#auditActor', 'user');
  await expect.poll(() => listRequests.at(-1)?.searchParams.get('actor')).toBe('user');
  await expect(page.locator('#auditBody tr.audit-row')).toHaveCount(1);
  await expect(page.locator('#auditBody tr.audit-row')).toContainText('人工');

  const downloadPromise = page.waitForEvent('download');
  const exportRequestPromise = page.waitForRequest((req) => /\/audit\/export(?:\?|$)/.test(req.url()));
  await page.getByRole('button', { name: '导出 CSV' }).click();
  const [download, exportRequest] = await Promise.all([downloadPromise, exportRequestPromise]);
  expect(download.suggestedFilename()).toBe('audit.csv');
  expect(exportRequests).toHaveLength(1);
  const exportUrl = new URL(exportRequest.url());
  expect(exportUrl.searchParams.get('actor')).toBe('user');
  expect(exportUrl.searchParams.has('limit')).toBe(false);
  expect(exportUrl.searchParams.has('offset')).toBe(false);
  await expect(page.getByRole('button', { name: '导出 CSV' })).toBeEnabled();

  // 刷新后筛选与每页条数从 localStorage 恢复
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('auditFilters') || '{}'));
  expect(stored).toMatchObject({ actor: 'user', pageSize: 20 });
  await page.reload();
  await expect(page.locator('#auditActor')).toHaveValue('user');
  await expect(page.locator('#auditPageSize')).toHaveValue('20');
  await expect(page.locator('#auditStatus')).toContainText('共 1 条记录');
  await expect.poll(() => listRequests.at(-1)?.searchParams.get('actor')).toBe('user');

  await page.selectOption('#auditAction', 'ledger.restore-backup');
  await expect(page.locator('#auditStatus')).toContainText('共 0 条记录');
  await expect(page.locator('#auditEmpty')).toBeVisible();
  await expect(page.locator('#auditEmpty')).toContainText('没有符合条件的审计记录');
  await expect(page.locator('#auditTableWrap')).toBeHidden();
  await expect(page.locator('#auditPager')).toBeHidden();

  await page.getByRole('button', { name: '重置筛选' }).click();
  await expect(page.locator('#auditActor')).toHaveValue('');
  await expect(page.locator('#auditAction')).toHaveValue('');
  await expect(page.locator('#auditEmpty')).toBeHidden();
  await expect(page.locator('#auditBody tr.audit-row')).toHaveCount(3);
});

test('审计页：每页条数、翻页与刷新后记忆', async ({ page, request }) => {
  const rows = manyFixtures(45);
  const { listRequests } = await openAudit(page, request, rows);
  await page.goto('/ui#/audit');

  await expect(page.locator('#auditStatus')).toContainText('共 45 条记录 · 当前第 1–20 条 · 第 1 / 3 页');
  await expect(page.locator('#auditBody tr.audit-row')).toHaveCount(20);
  await page.locator('#auditPager').getByRole('button', { name: '下一页' }).click();
  await expect.poll(() => listRequests.at(-1)?.searchParams.get('offset')).toBe('20');
  await expect(page.locator('#auditStatus')).toContainText('当前第 21–40 条 · 第 2 / 3 页');
  await expect(page.locator('#auditBody tr.audit-row').first()).toContainText('task-21');

  await page.selectOption('#auditPageSize', '50');
  await expect.poll(() => listRequests.at(-1)?.searchParams.get('limit')).toBe('50');
  expect(listRequests.at(-1)?.searchParams.get('offset')).toBe('0');
  await expect(page.locator('#auditStatus')).toContainText('共 45 条记录 · 当前第 1–45 条 · 第 1 / 1 页');
  await expect(page.locator('#auditBody tr.audit-row')).toHaveCount(45);

  const beforeReload = listRequests.length;
  await page.reload();
  await expect.poll(() => listRequests.length).toBeGreaterThan(beforeReload);
  const reloaded = listRequests.at(-1);
  expect(reloaded?.searchParams.get('limit')).toBe('50');
  expect(reloaded?.searchParams.get('offset')).toBe('0');
  await expect(page.locator('#auditPageSize')).toHaveValue('50');
  await expect(page.locator('#auditStatus')).toContainText('当前第 1–45 条 · 第 1 / 1 页');
});

test('审计页：自动刷新仅在页面可见时运行，离开停止、返回恢复', async ({ page, request }) => {
  const rows = manyFixtures(3);
  const { listRequests } = await openAudit(page, request, rows);
  // 仅缩短审计页的 15 秒自动刷新间隔，避免测试真实等待。
  await page.addInitScript(() => {
    const nativeSetInterval = window.setInterval.bind(window);
    window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => nativeSetInterval(handler, timeout === 15000 ? 150 : timeout, ...args)) as typeof window.setInterval;
  });
  await page.goto('/ui#/audit');
  await expect(page.locator('#auditStatus')).toContainText('共 3 条记录');
  const initial = listRequests.length;
  await page.waitForTimeout(400);
  expect(listRequests.length).toBe(initial);

  await page.check('#auditAuto');
  await expect.poll(() => listRequests.length).toBeGreaterThan(initial);
  const enabled = listRequests.length;
  await expect.poll(() => listRequests.length, { timeout: 3000 }).toBeGreaterThan(enabled);

  await page.evaluate(() => { location.hash = '#/tasks'; });
  await expect(page.locator('#view-audit')).not.toHaveClass(/active/);
  await page.waitForTimeout(250);
  const away = listRequests.length;
  await page.waitForTimeout(600);
  expect(listRequests.length).toBe(away);

  await page.evaluate(() => { location.hash = '#/audit'; });
  await expect(page.locator('#view-audit')).toHaveClass(/active/);
  await expect.poll(() => listRequests.length, { timeout: 3000 }).toBeGreaterThan(away);

  await page.uncheck('#auditAuto');
  await page.waitForTimeout(250);
  const off = listRequests.length;
  await page.waitForTimeout(500);
  expect(listRequests.length).toBe(off);
});
