import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

interface LogsMock {
  requests: URL[];
  retentionPosts: unknown[];
  levelPosts: unknown[];
  state: { retentionDays: number; level: string };
}

function noonTime(offsetMs = 0): number {
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  return noon.getTime() + offsetMs;
}

function fixtureLines(): string[] {
  const ts = noonTime();
  return [
    JSON.stringify({ level: 30, time: ts, scope: 'daemon', msg: '任务导入完成', taskId: 'task-42', nested: { ok: true } }),
    JSON.stringify({ level: 40, time: ts - 1000, scope: 'daemon', msg: '术语提取较慢', taskId: 'task-42' }),
    JSON.stringify({ level: 50, time: ts - 2000, msg: '任务失败', error: { message: 'boom' } }),
    'plain fallback line',
  ];
}

function manyLines(count: number): string[] {
  const ts = noonTime();
  return Array.from({ length: count }, (_, i) => JSON.stringify({ level: 30, time: ts - i * 1000, scope: 'daemon', msg: `条目 ${i}`, taskId: `task-${i}` }));
}

async function openLogs(page: Page, request: APIRequestContext, lines: string[]): Promise<LogsMock> {
  const login = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
  expect(login.ok()).toBeTruthy();
  const { token } = (await login.json()) as { token: string };
  await page.addInitScript((t) => { try { localStorage.setItem('authToken', t); } catch {} }, token);

  const mock: LogsMock = {
    requests: [],
    retentionPosts: [],
    levelPosts: [],
    state: { retentionDays: 30, level: 'info' },
  };

  await page.route((url) => url.pathname === '/logs', async (route) => {
    const url = new URL(route.request().url());
    mock.requests.push(url);
    const params = url.searchParams;
    const q = params.get('q')?.toLowerCase() ?? '';
    const level = params.get('level') ?? '';
    const thresholds: Record<string, number> = { debug: 20, info: 30, warn: 40, error: 50 };
    const matched = lines.filter((line) => {
      if (q && !line.toLowerCase().includes(q)) return false;
      const minLevel = thresholds[level];
      if (level && minLevel !== undefined) {
        try {
          const parsed = JSON.parse(line) as { level?: unknown };
          if (typeof parsed.level !== 'number' || parsed.level < minLevel) return false;
        } catch {
          return false;
        }
      }
      return true;
    });
    const limit = Number(params.get('limit') ?? 100);
    const offset = Number(params.get('offset') ?? 0);
    let pageLines: string[];
    if (params.get('tail') === '1') {
      pageLines = matched.slice(-limit);
    } else {
      pageLines = matched.slice(offset, offset + limit);
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ date: params.get('date') ?? null, lines: pageLines, total: matched.length, offset, limit }),
    });
  });

  await page.route((url) => url.pathname === '/settings/logs', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { retentionDays: number };
      mock.retentionPosts.push(body);
      mock.state.retentionDays = body.retentionDays;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, retentionDays: body.retentionDays }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ retentionDays: mock.state.retentionDays }) });
  });

  await page.route((url) => url.pathname === '/settings/log-level', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { level: string };
      mock.levelPosts.push(body);
      mock.state.level = body.level;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, level: body.level }) });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ level: mock.state.level, saved: mock.state.level, levels: ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] }),
    });
  });

  return mock;
}

test('运行日志页：默认当天、结构化解析、附加字段与原始文本回退、设置保存', async ({ page, request }) => {
  const mock = await openLogs(page, request, fixtureLines());
  await page.goto('/ui#/logs');

  await expect(page.getByRole('heading', { name: '运行日志' })).toBeVisible();
  await expect(page.locator('#logsStatus')).toContainText('共 4 条');
  const dateValue = await page.locator('#logDate').inputValue();
  expect(dateValue).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(mock.requests[0]?.searchParams.get('date')).toBe(dateValue);
  expect(mock.requests[0]?.searchParams.get('limit')).toBe('20');
  expect(mock.requests[0]?.searchParams.get('offset')).toBe('0');

  const items = page.locator('#logsList .log-entry');
  await expect(items).toHaveCount(4);
  await expect(page.locator('#logsCounts')).toContainText('本页 4 条');
  await expect(page.locator('#logsCounts')).toContainText('信息 1');
  await expect(page.locator('#logsCounts')).toContainText('警告 1');
  await expect(page.locator('#logsCounts')).toContainText('错误 1');

  await expect(items.nth(0)).toContainText('信息');
  await expect(items.nth(0)).toContainText('daemon');
  await expect(items.nth(0)).toContainText('任务导入完成');
  await expect(items.nth(0).locator('.log-time')).toHaveText(/\d{4}-\d{2}-\d{2} 12:00:00\.000/);
  const details = items.nth(0).locator('details.log-fields');
  await expect(details).not.toHaveAttribute('open', '');
  await details.locator('summary').click();
  await expect(details).toContainText('task-42');
  await expect(details).toContainText('{"ok":true}');

  await expect(items.nth(3)).toHaveClass(/log-entry-raw/);
  await expect(items.nth(3)).toContainText('原始文本');
  await expect(items.nth(3).locator('.log-message-raw')).toHaveText('plain fallback line');
  await expect(items.nth(3).locator('details.log-fields')).toHaveCount(0);

  await expect(page.locator('#logRetentionDays')).toHaveValue('30');
  await expect(page.locator('#logLevelSelect')).toHaveValue('info');
  const dialogs: string[] = [];
  page.once('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.accept();
  });
  await page.locator('#logRetentionDays').fill('14');
  await page.locator('#logRetentionSaveBtn').click();
  await expect(page.locator('#toast')).toContainText('日志保留期已保存：14 天');
  expect(dialogs[0]).toContain('从 30 天降低为 14 天');
  expect(mock.retentionPosts).toEqual([{ retentionDays: 14 }]);

  await page.locator('#logLevelSelect').selectOption('debug');
  await expect(page.locator('#toast')).toContainText('写入日志等级已切换为');
  expect(mock.levelPosts).toEqual([{ level: 'debug' }]);
});

test('运行日志页：分页、筛选、每页条数与偏好记忆', async ({ page, request }) => {
  const mock = await openLogs(page, request, manyLines(45));
  await page.goto('/ui#/logs');

  await expect(page.locator('#logsList .log-entry')).toHaveCount(20);
  await expect(page.locator('#logsStatus')).toContainText('共 45 条 · 第 1–20 条 · 第 1 / 3 页');
  await page.locator('#logsPager').getByRole('button', { name: '下一页' }).click();
  await expect.poll(() => mock.requests.at(-1)?.searchParams.get('offset')).toBe('20');
  await expect(page.locator('#logsStatus')).toContainText('第 21–40 条 · 第 2 / 3 页');

  await page.selectOption('#logPageSize', '50');
  await expect.poll(() => mock.requests.at(-1)?.searchParams.get('limit')).toBe('50');
  expect(mock.requests.at(-1)?.searchParams.get('offset')).toBe('0');
  await expect(page.locator('#logsStatus')).toContainText('共 45 条 · 第 1–45 条 · 第 1 / 1 页');

  await page.locator('#logSearch').fill('条目 40');
  await page.locator('#logSearch').press('Enter');
  await expect.poll(() => mock.requests.at(-1)?.searchParams.get('q')).toBe('条目 40');
  await expect(page.locator('#logsList .log-entry')).toHaveCount(1);

  const beforeReload = mock.requests.length;
  await page.reload();
  await expect.poll(() => mock.requests.length).toBeGreaterThan(beforeReload);
  const reloaded = mock.requests.at(-1);
  expect(reloaded?.searchParams.get('limit')).toBe('50');
  expect(reloaded?.searchParams.get('q')).toBe('条目 40');
  await expect(page.locator('#logPageSize')).toHaveValue('50');
  await expect(page.locator('#logSearch')).toHaveValue('条目 40');

  await page.locator('#logSearch').fill('');
  await page.locator('#logSearch').press('Enter');
  await expect(page.locator('#logsList .log-entry')).toHaveCount(45);
  await page.locator('#logSearch').fill('不存在');
  await page.locator('#logSearch').press('Enter');
  await expect(page.locator('#logsList .log-entry')).toHaveCount(0);
  await expect(page.locator('#logsEmpty')).toBeVisible();
  await expect(page.locator('#logsEmpty')).toContainText('没有符合当前筛选条件的日志');

  await page.locator('#logSearch').fill('');
  await page.locator('#logSearch').press('Enter');
  await page.locator('#logErrorsOnlyBtn').click();
  await expect.poll(() => mock.requests.at(-1)?.searchParams.get('level')).toBe('error');
  await expect(page.locator('#logsList .log-entry')).toHaveCount(0);
  await page.locator('#logErrorsOnlyBtn').click();
  await expect.poll(() => mock.requests.at(-1)?.searchParams.get('level')).toBeNull();
  await expect(page.locator('#logsList .log-entry')).toHaveCount(45);

  await page.locator('#logAllDates').check();
  await expect.poll(() => mock.requests.at(-1)?.searchParams.get('date')).toBeNull();
  await expect(page.locator('#logDate')).toBeDisabled();
  await page.locator('#logAllDates').uncheck();
  await expect.poll(() => mock.requests.at(-1)?.searchParams.get('date')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
});

test('运行日志页：实时日志仅停留本页可见时轮询，离开停止、返回恢复、关闭即停', async ({ page, request }) => {
  const mock = await openLogs(page, request, manyLines(3));
  await page.goto('/ui#/logs');
  await expect(page.locator('#logsStatus')).toContainText('共 3 条');
  expect(mock.requests.some((url) => url.searchParams.get('tail') === '1')).toBe(false);
  const tailCount = () => mock.requests.filter((url) => url.searchParams.get('tail') === '1').length;

  await page.locator('#logRealtime').check();
  await expect(page.locator('#logsStatus')).toContainText('实时刷新：每 3 秒');
  await expect.poll(tailCount, { timeout: 5000 }).toBeGreaterThanOrEqual(1);
  const tailUrl = mock.requests.find((url) => url.searchParams.get('tail') === '1');
  expect(tailUrl?.searchParams.get('date')).toBeNull();
  const firstTail = tailCount();
  await expect.poll(tailCount, { timeout: 5000 }).toBeGreaterThan(firstTail);

  await page.evaluate(() => { location.hash = '#/tasks'; });
  await expect(page.locator('#view-logs')).not.toHaveClass(/active/);
  await page.waitForTimeout(300);
  const away = tailCount();
  await page.waitForTimeout(3300);
  expect(tailCount()).toBe(away);

  await page.evaluate(() => { location.hash = '#/logs'; });
  await expect(page.locator('#view-logs')).toHaveClass(/active/);
  await expect.poll(tailCount, { timeout: 5000 }).toBeGreaterThan(away);

  await page.locator('#logRealtime').uncheck();
  await expect(page.locator('#logsStatus')).toContainText('共 3 条');
  await page.waitForTimeout(300);
  const off = tailCount();
  await page.waitForTimeout(3300);
  expect(tailCount()).toBe(off);
});
