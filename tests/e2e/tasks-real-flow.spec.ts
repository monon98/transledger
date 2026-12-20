import { readFile } from 'node:fs/promises';
import { expect, test, type APIRequestContext } from '@playwright/test';

interface TaskSnapshot {
  id?: unknown;
  name?: unknown;
  status?: unknown;
}

interface ArtifactSnapshot {
  id?: unknown;
  taskId?: unknown;
  fileName?: unknown;
  available?: unknown;
  downloadUrl?: unknown;
}

async function listTasks(request: APIRequestContext, headers: Record<string, string>): Promise<TaskSnapshot[]> {
  const response = await request.get('/tasks', { headers });
  expect(response.ok()).toBeTruthy();
  const payload: unknown = await response.json();
  expect(Array.isArray(payload)).toBe(true);
  return payload as TaskSnapshot[];
}

test('任务列表真实链路：导入完成后下载产物并登记到产物管理', async ({ page, request }) => {
  const suffix = Date.now().toString(36);
  const taskId = `e2e-real-${suffix}`;
  const taskName = `E2E 真实链路 ${suffix}`;
  const fileName = `${taskId}.json`;
  const source = `Hello from the real flow ${suffix}.`;
  // 目标译文保持纯中文，避免质量门禁的英文残留检查将预置译文判为需重译，从而依赖外部翻译节点。
  const target = '来自真实链路的译文。';
  const artifactId = `artifact-${taskId}`;

  const login = await request.post('/auth/login', { data: { username: 'admin', password: 'admin' } });
  expect(login.ok()).toBeTruthy();
  const { token } = (await login.json()) as { token: string };
  const headers = { Authorization: `Bearer ${token}` };

  // Real daemon import: the entry already carries a target, so no external translation node is needed.
  const created = await request.post('/tasks', {
    headers,
    data: {
      id: taskId,
      name: taskName,
      fileName: 'real-flow.json',
      format: 'json',
      skipTermAnalysis: true,
      entries: [{ idx: 0, source, target, state: 'translated' }],
    },
  });
  expect(created.status()).toBe(200);
  expect(await created.json()).toMatchObject({ id: taskId, name: taskName, importing: true });

  let task: TaskSnapshot | undefined;
  await expect.poll(async () => {
    task = (await listTasks(request, headers)).find((item) => item.id === taskId);
    return task?.status;
  }, { timeout: 30_000, intervals: [100, 200, 400, 800] }).toBe('done');
  expect(task).toMatchObject({ id: taskId, name: taskName, status: 'done' });

  await page.addInitScript((value) => { try { localStorage.setItem('authToken', value); } catch {} }, token);
  await page.goto('/ui#/tasks');
  await page.locator('#tasksKeyword').fill(taskName);
  const taskRow = page.locator(`#tasksBody tr[data-task-id="${taskId}"]`);
  await expect(taskRow).toBeVisible();
  await expect(taskRow.locator('.task-name')).toHaveText(taskName);
  await expect(taskRow.getByRole('button', { name: '下载产物', exact: true })).toBeEnabled();

  // Download through the real button and backend, then verify the generated file contents.
  const taskDownloadPromise = page.waitForEvent('download');
  await taskRow.getByRole('button', { name: '下载产物', exact: true }).click();
  const taskDownload = await taskDownloadPromise;
  expect(taskDownload.suggestedFilename()).toBe(fileName);
  const taskDownloadPath = await taskDownload.path();
  if (!taskDownloadPath) throw new Error('任务产物下载没有生成本地文件');
  const expected = { [source]: target };
  expect(JSON.parse(await readFile(taskDownloadPath, 'utf-8'))).toEqual(expected);

  // Exporting a completed task must have registered a real downloadable artifact.
  let artifacts: ArtifactSnapshot[] = [];
  await expect.poll(async () => {
    const response = await request.get(`/artifacts?taskId=${encodeURIComponent(taskId)}`, { headers });
    expect(response.ok()).toBeTruthy();
    const payload = (await response.json()) as { items?: unknown };
    artifacts = Array.isArray(payload.items) ? payload.items as ArtifactSnapshot[] : [];
    return artifacts.length;
  }, { timeout: 15_000 }).toBe(1);
  expect(artifacts[0]).toMatchObject({ id: artifactId, taskId, fileName, available: true });
  const downloadUrl = String(artifacts[0]?.downloadUrl ?? '');
  expect(downloadUrl).toContain(`/artifacts/`);
  const artifactResponse = await request.get(downloadUrl, { headers });
  expect(artifactResponse.ok()).toBeTruthy();
  expect(artifactResponse.headers()['content-disposition']).toContain(fileName);
  expect(await artifactResponse.json()).toEqual(expected);

  // The real artifact page must render the new record and download it through its own button.
  await page.getByRole('link', { name: '产物管理' }).click();
  await expect(page).toHaveURL(/#\/artifacts$/);
  await expect(page.getByRole('heading', { name: '产物管理' })).toBeVisible();
  const artifactRow = page.locator(`#artifactsBody tr[data-artifact-id="${artifactId}"]`);
  await expect(artifactRow).toBeVisible();
  await expect(artifactRow.locator('.artifact-primary').first()).toHaveText(fileName);
  await expect(artifactRow.locator('.artifact-task-cell')).toContainText(taskName);
  const artifactDownloadPromise = page.waitForEvent('download');
  await artifactRow.getByRole('button', { name: '下载', exact: true }).click();
  const artifactDownload = await artifactDownloadPromise;
  expect(artifactDownload.suggestedFilename()).toBe(fileName);
});
