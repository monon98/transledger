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
      // 只度量产品源码。测试会加载 tmp/ 下的运维脚本、构建产物与测试期间生成的副本，
      // 不限定 include 时 V8 会把它们都按 0% 计入，门禁数字并不代表真实覆盖率。
      include: ['src/**/*.ts', 'web/src/**/*.ts'],
      thresholds: {
        // 仅统计真实源码后的基线（2026-12-20）：语句/行 66.22%，分支 74.86%，函数 74.98%。
        // 阈值贴近基线，新增代码应同时带测试，不能让历史生成物拉低门禁。
        statements: 66,
        branches: 74,
        functions: 74,
        lines: 66,
      },
    },
  },
});
