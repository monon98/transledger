import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/perf/**'],
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    coverage: {
      enabled: true,
      provider: 'v8',
      reporter: ['text', 'text-summary', 'json', 'html'],
      thresholds: {
        statements: 55,
        branches: 64,
        functions: 67,
        lines: 55,
      },
    },
  },
});
