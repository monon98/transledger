import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/perf/**'],
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    coverage: {
      // 默认关闭：日常开发循环跑全量时开覆盖率只是白白增加 collect 开销（约占一半墙钟）。
      // CI / 专项检查用 `pnpm test:coverage`（vitest run --coverage）显式开启。
      enabled: false,
      provider: 'v8',
      // reportsDirectory 写死仓库根目录：setup.ts 会把 worker cwd 切到临时目录，
      // 用相对路径时报告会落到临时目录并被清理，导致根目录拿不到 coverage-summary.json。
      reportsDirectory: fileURLToPath(new URL('./coverage', import.meta.url)),
      reporter: ['text-summary', 'json-summary'],
      thresholds: {
        statements: 55,
        branches: 64,
        functions: 67,
        lines: 55,
      },
    },
  },
});
