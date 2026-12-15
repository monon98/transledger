import { defineConfig } from '@playwright/test';

// 浏览器冒烟（19 号清单 #18）：构建后以临时库启动守护进程，验证页面真实渲染与健康端点。
// 不进默认 vitest（文件名 *.spec.ts 不匹配 vitest 的 *.test.ts），手动运行：pnpm test:e2e
export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60_000,
  // 本地浏览器优先：设 PLAYWRIGHT_CHROMIUM_PATH 指向本机 Chrome/Edge 可免下载自带 Chromium；未设则用 playwright install 的捆绑版
  use: { baseURL: 'http://127.0.0.1:62199', launchOptions: process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {} },
  webServer: {
    command: 'pnpm run build && node dist/runtime/daemon/server.js',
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
