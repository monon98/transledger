import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
import { buildServer } from '../../../src/runtime/daemon/server.js';

describe('frontend build smoke', () => {
  let app: any;
  let tmpDir: string;

  beforeAll(async () => {
    // Self-sufficient: build web assets if dist-web is missing (clean tree / CI before build).
    if (!existsSync(join(repoRoot, 'dist-web', 'index.html'))) {
      execFileSync('npx', ['vite', 'build', '--config', 'web/vite.config.ts'], { cwd: repoRoot, stdio: 'inherit' });
    }
    tmpDir = (await import('node:os')).tmpdir();
    app = await buildServer(join(tmpDir, 'ts-web-smoke.db'));
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('dist-web build artifacts exist and index references existing files', () => {
    const root = join(repoRoot, 'dist-web');
    expect(existsSync(join(root, 'index.html'))).toBe(true);
    const html = readFileSync(join(root, 'index.html'), 'utf8');
    const refs = [...html.matchAll(/\/web\/([^"']+)/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(existsSync(join(root, ref))).toBe(true);
    }
    // hashed js asset naming sanity
    const assets = readdirSync(join(root, 'assets'));
    expect(assets.some((f) => /^index-.*\.js$/.test(f))).toBe(true);
  });

  it('/ui serves fallback html', async () => {
    const res = await app.inject({ method: 'GET', url: '/ui' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.payload.toLowerCase()).toContain('<!doctype html>');
  });

  it('/ redirects to /ui without requiring auth', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/ui');
    const ui = await app.inject({ method: 'GET', url: '/ui' });
    expect(ui.statusCode).toBe(200);
  });

  it('/web/* serves asset with ETag/Cache-Control and 304', async () => {
    const jsName = readdirSync(join(repoRoot, 'dist-web', 'assets')).find((f) => f.endsWith('.js'));
    expect(jsName).toBeTruthy();
    const url = '/web/assets/' + jsName;
    const res1 = await app.inject({ method: 'GET', url });
    expect(res1.statusCode).toBe(200);
    expect(res1.headers['etag']).toBeTruthy();
    expect(res1.headers['cache-control']).toContain('max-age');
    const etag = res1.headers['etag'] as string;
    const res2 = await app.inject({ method: 'GET', url, headers: { 'if-none-match': etag } });
    expect(res2.statusCode).toBe(304);
  });
});
