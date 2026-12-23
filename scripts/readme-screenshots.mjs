/* global AbortSignal, Buffer, console, document, fetch, requestAnimationFrame */
/**
 * 在隔离的临时数据库与端口上启动编译后的服务，写入部分处理进展的演示数据，
 * 再用真实 Chromium 生成 README 使用的界面截图。
 *
 * 用法：pnpm screenshots:readme（会先执行 pnpm run build）
 * 截图输出到 docs/assets/screenshots/{tasks,glossary,review,retranslate,artifacts}.png。
 * 不读写项目 data/ 目录，不访问代理池或翻译节点；结束后自动关闭服务并清理临时目录。
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { DEMO_EXPORTS, DEMO_GLOSSARY, DEMO_TASKS } from './readme-demo-data.mjs';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_ENTRY = join(ROOT_DIR, 'dist', 'runtime', 'daemon', 'server.js');
const WEB_ENTRY = join(ROOT_DIR, 'dist-web', 'index.html');
const OUTPUT_DIR = join(ROOT_DIR, 'docs', 'assets', 'screenshots');
const VIEWPORT_WIDTH = 1440;

// marker 用于确认页面已经加载到本页要展示的演示数据，而不只是空壳。
// prepare 里选择的筛选项让每个页面都能同时展示多种状态。
const SCREENSHOTS = [
  {
    name: 'tasks',
    route: 'tasks',
    marker: '共 5 个任务。',
  },
  {
    name: 'glossary',
    route: 'terms',
    marker: "will-o'-the-wisp",
    prepare: async (page) => {
      await page.locator('#glossaryPager select[data-pagesize]').selectOption('20');
      await page.waitForFunction(() => document.body.innerText.includes('Spirit Charm'));
    },
  },
  {
    name: 'review',
    route: 'review',
    marker: '当前筛选 18 条',
    prepare: async (page) => {
      await page.locator('#reviewTaskSelect').selectOption('ui-system-menu');
      await page.waitForFunction(() => document.body.innerText.includes('当前筛选 18 条'));
    },
  },
  {
    name: 'retranslate',
    route: 'retranslate',
    marker: '需重译（共 2 条）',
    prepare: async (page) => {
      await page.locator('#rtTaskSelect').selectOption('ui-system-menu');
      await page.waitForFunction(() => document.body.innerText.includes('Fullscreen'));
    },
  },
  {
    name: 'artifacts',
    route: 'artifacts',
    marker: '共 6 条保留中的产物',
  },
];

let serverProcess = null;
let browserInstance = null;
let tempDirectory = null;
let cleanupPromise = null;

async function requestJson(baseUrl, route, init) {
  const response = await fetch(`${baseUrl}${route}`, init);
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`${init?.method ?? 'GET'} ${route} -> HTTP ${response.status}: ${body.slice(0, 400)}`);
  }
  return body ? JSON.parse(body) : null;
}

async function reservePort() {
  const server = createServer();
  server.unref();
  await new Promise((resolveReady, rejectReady) => {
    server.once('error', rejectReady).listen(0, '127.0.0.1', resolveReady);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('无法获取空闲端口');
  }
  const { port } = address;
  await new Promise((resolveClosed, rejectClosed) => {
    server.close((error) => (error ? rejectClosed(error) : resolveClosed()));
  });
  return port;
}

async function waitForServer(baseUrl, child, output) {
  const deadline = Date.now() + 30_000;
  let lastError = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`临时服务提前退出（exit=${child.exitCode}, signal=${child.signalCode}）\n${output()}`);
    }
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      await response.body?.cancel();
      if (response.ok) return;
      lastError = new Error(`/health 返回 HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  throw new Error(`等待临时服务就绪超时：${lastError?.message ?? '未知错误'}\n${output()}`);
}

function serializeEntries(task) {
  return task.entries.map(([source, initialTarget], idx) => ({
    idx,
    source,
    ...(initialTarget != null ? { target: initialTarget } : {}),
  }));
}

function rewriteLedger(db, now) {
  const nodeIds = ['bing', 'google-internal', 'google-free'];
  const previousTargets = new Map([
    ['全屏显示', '全屏幕'],
    ['旅人的斗篷', '旅行者披风'],
    ['幸运硬币', '幸运币'],
  ]);
  const updateLedger = db.prepare(
    'UPDATE ledger SET target=?, state=?, state_reason=?, error=?, node_id=?, attempts=?, duration_ms=? WHERE task_id=? AND idx=?',
  );
  const insertVersion = db.prepare(
    'INSERT INTO entry_versions (task_id, idx, source_hash, target, node_id, selected, created_at) VALUES (?,?,?,?,?,?,?)',
  );

  for (const task of DEMO_TASKS) {
    const hashes = new Map(
      db.prepare('SELECT idx, source_hash FROM ledger WHERE task_id=?').all(task.id)
        .map((row) => [Number(row.idx), String(row.source_hash)]),
    );
    if (hashes.size !== task.entries.length) {
      throw new Error(`任务 ${task.id} 导入词条数不符：期望 ${task.entries.length}，实际 ${hashes.size}`);
    }
    for (let idx = 0; idx < task.entries.length; idx++) {
      const [, originalTarget, state = 'translated', reason = null, errorText = null] = task.entries[idx];
      const target = state === 'untranslated' || state === 'failed' ? null : originalTarget;
      const usesNode = state === 'translated' || state === 'retranslated' || state === 'needs_retranslate';
      const nodeId = usesNode ? nodeIds[(idx + task.id.length) % nodeIds.length] : null;
      const attempts = state === 'failed' ? 2 : target != null ? 1 : 0;
      const duration = target != null ? 640 + ((idx * 173) % 1280) : state === 'failed' ? 30_000 : 0;
      updateLedger.run(
        target,
        state,
        reason,
        target == null && state === 'failed' ? errorText : null,
        nodeId,
        attempts,
        duration,
        task.id,
        idx,
      );
      const hash = hashes.get(idx) ?? '';
      if (state === 'retranslated') {
        const previous = previousTargets.get(originalTarget) ?? '旧译文';
        insertVersion.run(task.id, idx, hash, previous, nodeIds[0], 0, now - 180_000);
        insertVersion.run(task.id, idx, hash, originalTarget, nodeIds[1], 0, now - 60_000);
      }
      if (task.historyIdxs?.includes(idx)) {
        insertVersion.run(task.id, idx, hash, '旧版译文（已归档）', nodeIds[0], 0, now - 7_200_000);
        insertVersion.run(task.id, idx, hash, originalTarget, nodeIds[1], 1, now - 300_000);
      }
    }
  }
}

function insertGlossary(db, now) {
  const insertTerm = db.prepare(
    'INSERT INTO glossary (term, kind, target, task_id, retranslate, count, source, normalized_key, target_source, target_node_id, reviewed_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  for (const item of DEMO_GLOSSARY) {
    insertTerm.run(
      item.term,
      item.kind,
      item.target,
      '',
      0,
      item.count,
      item.source,
      item.term.toLowerCase(),
      item.targetSource,
      item.targetSource === 'manual' ? 'bing' : null,
      item.ageMs == null ? null : now - item.ageMs,
      now - 5_000_000,
    );
  }
}

async function seedDemoData(baseUrl, dbPath) {
  for (const task of DEMO_TASKS) {
    await requestJson(baseUrl, '/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: task.id,
        name: task.name,
        entries: serializeEntries(task),
        // ASCII 文件名在之后导出时生成合法的 Content-Disposition，也避免临时文件出现中文路径问题。
        fileName: `${task.id}.json`,
        format: 'json',
        jsonKind: 'json-array',
        jsonSkeleton: JSON.stringify(task.entries.map(([source]) => source), null, 2),
        targetLang: 'zh-CN',
        skipTermAnalysis: true,
      }),
    });
    console.log(`  已导入演示任务：${task.id}`);
  }

  const importDeadline = Date.now() + 30_000;
  let imported = false;
  while (Date.now() < importDeadline) {
    const tasks = await requestJson(baseUrl, '/tasks');
    const expected = new Set(DEMO_TASKS.map((task) => task.id));
    const selected = tasks.filter((task) => expected.has(task.id));
    if (selected.length === expected.size && selected.every((task) => task.status !== 'importing')) {
      imported = true;
      break;
    }
    await sleep(150);
  }
  if (!imported) throw new Error('等待演示任务完成导入超时');
  await sleep(500);

  // 导入接口只接受源文与初始译文；台账状态和版本历史像真实处理进展一样直接写入临时 SQLite。
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM queue; DELETE FROM entry_versions; DELETE FROM glossary;');
      const now = Date.now();
      rewriteLedger(db, now);
      for (const task of DEMO_TASKS) {
        db.prepare(
          'UPDATE tasks SET name=?, status=?, created_at=?, updated_at=?, run_started_at=?, run_finished_at=?, target_lang=? WHERE id=?',
        ).run(
          task.name,
          task.status,
          Date.parse(task.created),
          task.finished ? Date.parse(task.finished) : Date.parse(task.created),
          task.started ? Date.parse(task.started) : null,
          task.finished ? Date.parse(task.finished) : null,
          'zh-CN',
          task.id,
        );
      }
      insertGlossary(db, now);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }

  // 任务列表聚合有约 1.5 秒缓存；等它过期后导出的产物才会带上中文任务名。
  await sleep(2200);
  const tasks = await requestJson(baseUrl, '/tasks');
  const counts = tasks.filter((task) => task.id.includes('-')).map((task) => `${task.id}:${task.status}`);
  console.log(`  任务状态：${counts.join(', ')}`);

  for (const [id, format] of DEMO_EXPORTS) {
    const response = await fetch(`${baseUrl}/tasks/${id}/export?format=${format}`);
    const body = await response.arrayBuffer();
    if (!response.ok) {
      throw new Error(`导出 ${id} (${format}) 失败：HTTP ${response.status} ${Buffer.from(body).toString('utf8').slice(0, 300)}`);
    }
    console.log(`  已导出产物：${id} (${format})，${body.byteLength} 字节`);
  }
  await sleep(300);
  const artifacts = await requestJson(baseUrl, '/artifacts');
  const artifactItems = Array.isArray(artifacts) ? artifacts : artifacts.items ?? [];
  if (artifactItems.length !== DEMO_EXPORTS.length) {
    throw new Error(`产物登记数量不符：期望 ${DEMO_EXPORTS.length}，实际 ${artifactItems.length}`);
  }

  // 产物已记录中文任务名与 ASCII 文件名；将任务显示名保持中文，但把内部 name 改为 ID，
  // 既让列表使用稳定 slug，也让后续 JSON 导出继续使用 ASCII 文件名。
  const renameDb = new DatabaseSync(dbPath);
  try {
    renameDb.exec('PRAGMA busy_timeout = 5000');
    renameDb.exec('BEGIN IMMEDIATE');
    try {
      const rename = renameDb.prepare('UPDATE tasks SET name=? WHERE id=?');
      for (const task of DEMO_TASKS) rename.run(task.id, task.id);
      renameDb.exec('COMMIT');
    } catch (error) {
      renameDb.exec('ROLLBACK');
      throw error;
    }
  } finally {
    renameDb.close();
  }
  await sleep(1800);
}

async function captureScreenshots(baseUrl) {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  browserInstance = browser;
  const context = await browser.newContext({
    viewport: { width: VIEWPORT_WIDTH, height: 900 },
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  });
  const page = await context.newPage();
  const browserErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => browserErrors.push(`pageerror: ${error.message}`));

  const written = [];
  for (const shot of SCREENSHOTS) {
    // 先用较矮的视口量出真实内容高度，再按内容裁切视口，避免 README 图片底部留下大片空白。
    await page.setViewportSize({ width: VIEWPORT_WIDTH, height: 500 });
    await page.goto(`${baseUrl}/ui#/${shot.route}`, { waitUntil: 'networkidle' });
    if (shot.prepare) await shot.prepare(page);
    await page.waitForFunction((text) => document.body.innerText.includes(text), shot.marker, { timeout: 15_000 });
    await page.waitForTimeout(700);
    const contentHeight = await page.evaluate(() => Math.ceil(document.documentElement.scrollHeight));
    const height = Math.max(720, contentHeight);
    await page.setViewportSize({ width: VIEWPORT_WIDTH, height });
    await page.evaluate(() => new Promise((resolveFrame) => requestAnimationFrame(() => resolveFrame())));
    const outputPath = join(OUTPUT_DIR, `${shot.name}.png`);
    await page.screenshot({ path: outputPath, fullPage: true });
    written.push(`  - ${outputPath.replace(`${ROOT_DIR}\\`, '').replaceAll('\\', '/')} (${VIEWPORT_WIDTH}×${height})`);
  }
  if (browserErrors.length > 0) {
    throw new Error(`页面运行期间出现浏览器错误：\n${browserErrors.join('\n')}`);
  }
  await context.close();
  return written;
}

async function cleanup() {
  if (browserInstance) {
    try {
      await browserInstance.close();
    } catch (error) {
      console.warn(`关闭浏览器时出错：${error.message}`);
    }
    browserInstance = null;
  }
  if (serverProcess && serverProcess.exitCode === null && serverProcess.signalCode === null) {
    serverProcess.kill('SIGTERM');
    await Promise.race([once(serverProcess, 'exit'), sleep(3000)]);
    if (serverProcess.exitCode === null && serverProcess.signalCode === null) {
      serverProcess.kill('SIGKILL');
      await Promise.race([once(serverProcess, 'exit'), sleep(1000)]);
    }
  }
  if (tempDirectory) {
    try {
      rmSync(tempDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      console.warn(`清理临时目录失败（${tempDirectory}）：${error.message}`);
    }
    tempDirectory = null;
  }
}

function cleanupOnce() {
  cleanupPromise ??= cleanup();
  return cleanupPromise;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    console.error(`\n收到 ${signal}，正在清理临时服务并退出…`);
    void cleanupOnce().finally(() => process.exit(130));
  });
}

async function main() {
  for (const required of [SERVER_ENTRY, WEB_ENTRY]) {
    if (!existsSync(required)) {
      throw new Error(`缺少构建产物 ${required.slice(ROOT_DIR.length + 1)}，请先运行 pnpm run build`);
    }
  }

  tempDirectory = mkdtempSync(join(tmpdir(), 'transledger-readme-'));
  const dataDir = join(tempDirectory, 'data');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'readme-demo.sqlite');
  const logPath = join(dataDir, 'daemon.log');
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let serverOutput = '';
  const recordOutput = (chunk) => {
    serverOutput = `${serverOutput}${chunk.toString()}`.slice(-16_000);
  };
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: tempDirectory,
    env: {
      ...process.env,
      PORT: String(port),
      DB_PATH: dbPath,
      LOG_PATH: logPath,
      AUTH_ENABLED: 'false',
      NODE_ENV: 'test',
      PROXY_ENABLED: 'false',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  serverProcess = child;
  child.stdout.on('data', recordOutput);
  child.stderr.on('data', recordOutput);

  console.log(`启动临时服务：${baseUrl}（数据目录 ${tempDirectory}）`);
  await waitForServer(baseUrl, child, () => serverOutput);
  console.log('服务已就绪，写入演示数据…');
  await seedDemoData(baseUrl, dbPath);
  console.log('演示数据已就绪，开始截图…');
  const written = await captureScreenshots(baseUrl);
  console.log(`已生成 ${written.length} 张 README 截图：\n${written.join('\n')}`);
}

try {
  await main();
} catch (error) {
  console.error(`生成 README 截图失败：${error.stack ?? error.message}`);
  process.exitCode = 1;
} finally {
  await cleanupOnce();
}
