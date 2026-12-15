// 静态内存线（不做动态计算）：默认 2G（2048MB），与应用侧默认限额一致；换机器时手动调整此值。
// max_memory_restart 为 PM2 硬杀线；NODE_OPTIONS 堆上限取其约 75%，让 V8 先 GC 再由 PM2 兜底。
module.exports = {
  apps: [{
    name: 'transledger-daemon',
    script: 'dist/runtime/daemon/server.js',
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    watch: false,
    max_memory_restart: '2048M',
    env: { NODE_ENV: 'production', PORT: 62163, NODE_OPTIONS: '--max-old-space-size=1536' },
  }],
};