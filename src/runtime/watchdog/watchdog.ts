/**
 * Watchdog：监控 daemon 进程，崩溃时自动重启。
 */
import { spawn } from 'node:child_process';

const MAX_RESTARTS = 10;
let restarts = 0;

function start() {
  const child = spawn(process.execPath, ['dist/runtime/daemon/server.js'], {
    stdio: 'inherit',
    env: process.env,
  });
  child.on('exit', (code) => {
    if (code === 0) process.exit(0);
    restarts++;
    if (restarts > MAX_RESTARTS) { console.error('watchdog: max restarts reached'); process.exit(1); }
    console.error(`watchdog: daemon exited ${code}, restarting (${restarts}/${MAX_RESTARTS})`);
    setTimeout(start, 2000);
  });
}

start();