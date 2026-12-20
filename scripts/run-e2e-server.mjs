import { rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// Each E2E run starts from an empty database so prior tasks/artifacts/settings cannot affect assertions.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
for (const file of ['e2e-test.db', 'e2e-test.db-wal', 'e2e-test.db-shm', 'e2e-test.db-journal']) {
  rmSync(resolve(root, 'data', file), { force: true });
}
const child = spawn(process.execPath, ['dist/runtime/daemon/server.js'], { cwd: root, stdio: 'inherit' });
child.on('error', (error) => { process.stderr.write(`${String(error)}\n`); process.exit(1); });
child.on('exit', (code) => { process.exit(code ?? 1); });
