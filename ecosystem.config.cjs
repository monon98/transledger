module.exports = {
  apps: [{
    name: 'transledger-daemon',
    script: 'dist/runtime/daemon/server.js',
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
    watch: false,
    max_memory_restart: '512M',
    env: { NODE_ENV: 'production', PORT: 62163 },
  }],
};