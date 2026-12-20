import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test';

type GlossaryHarness = {
  glossaryGets: number;
  singleBodies: Array<Record<string, unknown>>;
  jobPolls: number;
  refresh: () => Promise<void>;
};

async function login(page: Page, request: APIRequestContext): Promise<void> {
  const res = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
  expect(res.ok()).toBeTruthy();
  const { token } = (await res.json()) as { token: string };
  await page.addInitScript((value) => { try { localStorage.setItem('authToken', value); } catch {} }, token);
}

function json(route: Route, body: unknown, status = 200): Promise<void> {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openGlossary(page: Page, request: APIRequestContext): Promise<GlossaryHarness> {
  await login(page, request);
  const harness: GlossaryHarness = { glossaryGets: 0, singleBodies: [], jobPolls: 0, refresh: async () => {} };
  let target = '旧译文';
  harness.refresh = async () => { target = '节点乙译文'; };

  await page.route((url) => url.pathname === '/tasks', async (route) => {
    if (route.request().method() !== 'GET') { await route.continue(); return; }
    await json(route, [{ id: 'T1', name: '端到端任务', status: 'pending' }]);
  });
  await page.route((url) => url.pathname === '/glossary/conflicts', (route) => json(route, { ok: true, conflicts: [] }));
  await page.route((url) => url.pathname === '/glossary', async (route) => {
    if (route.request().method() !== 'GET') { await route.continue(); return; }
    harness.glossaryGets++;
    await json(route, {
      rows: [{ term: 'Alpha', kind: 'fixed', target, source: 'manual', count: 3, reviewed_at: 0 }],
      total: 1, page: 1, pageSize: 10,
    });
  });
  await page.route((url) => url.pathname === '/glossary/Alpha/translate-single', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    harness.singleBodies.push(body);
    if (!body.nodeId) {
      await json(route, {
        ok: true, needsSelection: true, selectionToken: 'one-shot-token', selectionExpiresAt: Date.now() + 120000,
        candidates: [
          { nodeId: 'node-a', translated: '节点甲译文', votes: 1 },
          { nodeId: 'node-b', translated: '节点乙译文', votes: 1 },
        ],
        sampled: 2, attempted: ['node-a', 'node-b'], errors: [],
      });
      return;
    }
    await harness.refresh();
    await json(route, { ok: true, translated: '节点乙译文', resolvedNodeId: 'node-b', fallback: false });
  });
  await page.route((url) => url.pathname === '/glossary/translate-all', async (route) => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    await json(route, { ok: true, jobId: 'JOB1', skippedManual: 1 });
  });
  await page.route((url) => url.pathname === '/glossary/translate-jobs/JOB1', async (route) => {
    harness.jobPolls++;
    if (harness.jobPolls <= 2) {
      await json(route, { error: '临时网络抖动' }, 503);
      return;
    }
    if (harness.jobPolls === 3) {
      await json(route, { ok: true, job: { id: 'JOB1', status: 'running', total: 5, processed: 2, okCount: 2, failCount: 0, currentTerm: 'Beta' } });
      return;
    }
    await json(route, {
      ok: true,
      job: {
        id: 'JOB1', status: 'done', total: 5, processed: 5, okCount: 1, failCount: 4, reset: 1, skippedManual: 2,
        failures: [
          { term: 'A', scope: 'global', error: '节点超时' },
          { term: 'B', scope: 'global', error: '空译文' },
          { term: 'C', scope: 'global', error: '节点不可用' },
          { term: 'D', scope: 'global', error: '第四条不应显示' },
        ],
      },
    });
  });
  return harness;
}

test('术语页：返回路由会刷新，单条候选确认复用首次快照', async ({ page, request }) => {
  const harness = await openGlossary(page, request);
  const prompts: string[] = [];
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => {
    if (dialog.type() === 'prompt') prompts.push(dialog.message());
    else dialogs.push(dialog.message());
    void dialog.accept(dialog.type() === 'prompt' ? '2' : undefined);
  });

  await page.goto('/ui#/terms');
  await expect(page.locator('#glossaryBody tr')).toHaveCount(1);
  await expect(page.locator('#glossaryBody')).toContainText('旧译文');
  const initialGets = harness.glossaryGets;
  expect(initialGets).toBeGreaterThanOrEqual(1);

  await page.evaluate(() => { location.hash = '#/tasks'; });
  await expect(page.locator('#view-tasks')).toHaveClass(/active/);
  const getsWhileAway = harness.glossaryGets;
  await page.waitForTimeout(400);
  expect(harness.glossaryGets).toBe(getsWhileAway);
  await page.evaluate(() => { location.hash = '#/terms'; });
  await expect(page.locator('#view-terms')).toHaveClass(/active/);
  await expect.poll(() => harness.glossaryGets).toBeGreaterThan(getsWhileAway);

  await page.locator('button[data-action="translate-term"]').click();
  await expect.poll(() => harness.singleBodies.length).toBe(2);
  expect(harness.singleBodies[0]).toEqual({});
  expect(harness.singleBodies[1]).toEqual({ nodeId: 'node-b', selectionToken: 'one-shot-token' });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('节点甲译文');
  expect(prompts[0]).toContain('节点乙译文');
  expect(dialogs).toEqual([]);
  await expect(page.locator('#termJobStatus')).toContainText('术语「Alpha」翻译完成（node-b）');
  await expect(page.locator('#toast')).toContainText('术语已翻译');
  await expect(page.locator('#glossaryBody')).toContainText('节点乙译文');
});

test('术语页：一键翻译轮询退避，持续失败保留任务，部分失败展示前三条明细', async ({ page, request }) => {
  const harness = await openGlossary(page, request);
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.accept(); });

  await page.goto('/ui#/terms');
  await expect(page.locator('#glossaryBody tr')).toHaveCount(1);
  const getsBefore = harness.glossaryGets;
  await page.locator('#translateAllTermsBtn').click();
  await expect(page.locator('#translateAllTermsBtn')).toBeDisabled();
  await expect(page.locator('#translateCancelJobBtn')).toBeVisible();
  await expect(page.locator('#termJobStatus')).toContainText('状态查询暂时失败，正在重试（1/5）', { timeout: 5000 });
  await expect(page.locator('#termJobStatus')).toContainText('状态查询暂时失败，正在重试（2/5）', { timeout: 5000 });
  await expect(page.locator('#termJobStatus')).toContainText('一键翻译进行中 · 全局范围 · 2/5 · 成功 2，失败 0 · 当前：Beta', { timeout: 5000 });
  await expect(page.locator('#termJobStatus')).toContainText('一键翻译部分失败 · 全局范围 · 成功 1，失败 4，联动设为需重译 1，跳过人工词条 2', { timeout: 5000 });
  await expect(page.locator('#termJobStatus')).toContainText('失败明细：A：节点超时；B：空译文；C：节点不可用；其余 1 条失败');
  await expect(page.locator('#termJobStatus')).not.toContainText('第四条不应显示');
  await expect(page.locator('#termJobStatus')).toHaveClass(/is-error/);
  await expect(page.locator('#translateAllTermsBtn')).toBeEnabled();
  await expect(page.locator('#translateCancelJobBtn')).toBeHidden();
  await expect(page.locator('#toast')).toContainText('一键翻译部分失败：成功 1 / 失败 4，跳过 2 条人工词条');
  await expect.poll(() => harness.glossaryGets).toBeGreaterThan(getsBefore);
  expect(harness.jobPolls).toBe(4);
  expect(dialogs).toEqual([]);
});
