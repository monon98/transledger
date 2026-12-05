import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: 'web',
  plugins: [react()],
  server: { port: 5173, proxy: { '/tasks': 'http://localhost:3000', '/nodes': 'http://localhost:3000', '/audit': 'http://localhost:3000', '/glossary': 'http://localhost:3000', '/health': 'http://localhost:3000', '/auth': 'http://localhost:3000', '/ws': { target: 'ws://localhost:3000', ws: true } } },
  build: { outDir: '../dist-web', emptyOutDir: true },
});
