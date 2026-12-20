import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

interface NodesMock {
  nodes: Array<Record<string, unknown>>;
  posts: Array<{ path: string; body: unknown }>;
  failNext: boolean;
  concurrency: number;
}

function fixtureNode(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    enabled: true,
    priority: 10,
    max_chars: 5000,
    max_concurrent: 2,
    batch: true,
    adult: false,
    failure_count: 0,
    last_failure_type: '',
    circuit: 'closed',
    cooldown_until: 0,
    ...overrides,
  };
}

async function openNodes(page: Page, request: APIRequestContext): Promise<NodesMock> {
  const login = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
  expect(login.ok()).toBeTruthy();
  const { token } = (await login.json()) as { token: string };
  await page.addInitScript((t) => { try { localStorage.setItem('authToken', t); } catch {} }, token);

  const mock: NodesMock = {
    nodes: [
      fixtureNode({ id: 'google-free', type: 'free', enabled: true, priority: 10 }),
      fixtureNode({ id: 'paid-node', type: 'paid', enabled: true, priority: 20, batch: false }),
      fixtureNode({ id: 'local-node', type: 'local', enabled: true, priority: 40, adult: true }),
      fixtureNode({ id: 'disabled-node', type: 'free', enabled: false, priority: 30, max_chars: null }),
    ],
    posts: [],
    failNext: false,
    concurrency: 5,
  };

  await page.route((url) => url.pathname === '/nodes', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mock.nodes) });
  });
  await page.route((url) => url.pathname.startsWith('/nodes/'), async (route) => {
    const path = new URL(route.request().url()).pathname;
    const id = decodeURIComponent(path.slice('/nodes/'.length));
    const body = route.request().postDataJSON() as { enabled?: unknown; priority?: unknown };
    mock.posts.push({ path, body });
    if (mock.failNext) {
      mock.failNext = false;
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟保存失败' }) });
      return;
    }
    const node = mock.nodes.find((item) => item.id === id);
    if (!node) {
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'node not found' }) });
      return;
    }
    if (body.enabled !== undefined) node.enabled = body.enabled;
    if (body.priority !== undefined) node.priority = body.priority;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, node }) });
  });
  await page.route((url) => url.pathname === '/settings/entry-concurrency', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { value: number };
      mock.posts.push({ path: '/settings/entry-concurrency', body });
      mock.concurrency = body.value;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, value: body.value }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ value: mock.concurrency }) });
  });
  await page.goto('/ui#nodes');
  await expect(page.locator('#nodesStatus')).toContainText('节点配置已刷新');
  return mock;
}

test('翻译节点页默认过滤隐藏节点，并能显示全部节点', async ({ page, request }) => {
  await openNodes(page, request);
  const rows = page.locator('#nodesBody tr.nodes-row');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('google-free');
  await expect(rows.first()).toContainText('免费');
  await expect(rows.first()).toContainText('已启用');
  await expect(rows.first()).toContainText('批量 支持');
  await expect(page.locator('#nodesPager')).toContainText('显示 1 / 4 个节点 · 已启用 3 · 已禁用 1 · 已隐藏 3');
  await expect(page.locator('#entryConcurrency')).toHaveValue('5');

  await page.locator('#showHiddenNodes').check();
  await expect(rows).toHaveCount(4);
  await expect(rows.locator('td:first-child')).toHaveText(['local-node', 'disabled-node', 'paid-node', 'google-free']);
  await expect(rows.nth(0)).toContainText('本地');
  await expect(rows.nth(0)).toContainText('NSFW 支持');
  await expect(rows.nth(1)).toContainText('已禁用');
  await expect(rows.nth(2)).toContainText('付费');
});

test('节点更新失败回滚，成功按新优先级重排', async ({ page, request }) => {
  const mock = await openNodes(page, request);
  await page.locator('#showHiddenNodes').check();
  const priority = page.getByLabel('翻译节点 google-free 的优先级');
  await priority.fill('abc');
  await priority.blur();
  await expect(priority).toHaveAttribute('aria-invalid', 'true');
  expect(mock.posts).toHaveLength(0);

  await priority.fill('007');
  await priority.blur();
  await expect(page.locator('#nodesStatus')).toContainText('优先级已更新为 7');
  await expect(priority).toHaveValue('7');
  expect(mock.posts.at(-1)).toEqual({ path: '/nodes/google-free', body: { priority: 7 } });
  await expect(page.locator('#nodesBody tr.nodes-row td:first-child')).toHaveText(['local-node', 'disabled-node', 'paid-node', 'google-free']);

  mock.failNext = true;
  await priority.fill('99');
  await priority.blur();
  await expect(page.locator('#nodesStatus')).toContainText('模拟保存失败');
  await expect(priority).toHaveAttribute('aria-invalid', 'true');
  await expect(priority).toHaveValue('7');
  await expect(page.locator('#nodesStatus')).toContainText('已恢复为上次保存的值');
});

test('全局并发数校验并显示后端错误', async ({ page, request }) => {
  const mock = await openNodes(page, request);
  const input = page.locator('#entryConcurrency');
  const save = page.locator('#entryConcurrencySaveBtn');
  await input.fill('201');
  await save.click();
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#nodesStatus')).toContainText('1–200 的整数');
  expect(mock.posts).toHaveLength(0);

  await input.fill('007');
  await save.click();
  await expect(page.locator('#nodesStatus')).toContainText('已保存为 7');
  await expect(input).toHaveValue('7');
  expect(mock.posts.at(-1)).toEqual({ path: '/settings/entry-concurrency', body: { value: 7 } });
});
