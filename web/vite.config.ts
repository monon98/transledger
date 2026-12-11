import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  base: '/web/',
  publicDir: 'styles',
  build: {
    outDir: '../dist-web',
    emptyOutDir: true,
  },
});
