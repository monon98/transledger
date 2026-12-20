import { defineConfig } from '@playwright/test';

// 浏览器回归（19 号清单 #18）：构建后以临时库启动守护进程，验证页面真实渲染、交互与任务闭环。
// 不进默认 vitest（*.spec.ts）；本地运行 pnpm test:e2e，CI 由 e2e job 安装 Chromium 后执行。
export default defineConfig({
  testDir: './tests/e2e',
  reporter: [['list'], ['html', { open: 'never' }]],
  timeout: 60_000,
  // 本地浏览器优先：设 PLAYWRIGHT_CHROMIUM_PATH 指向本机 Chrome/Edge 可免下载自带 Chromium；未设则用 playwright install 的捆绑版
  use: { baseURL: 'http://127.0.0.1:62199', launchOptions: process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {} },
  webServer: {
    command: 'pnpm run build && node scripts/run-e2e-server.mjs',
    url: 'http://127.0.0.1:62199/health',
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      PORT: '62199',
      DB_PATH: './data/e2e-test.db',
      LOG_PATH: './data/e2e-daemon.log',
      NODE_ENV: 'test',
    },
  },
});
