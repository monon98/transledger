module.exports = {
  apps: [{
    name: 'translate-daemon',
    script: 'dist/runtime/daemon/server.js',
    env: { NODE_ENV: 'production', PORT: 3000, DB_PATH: 'data/translate.sqlite' },
    instances: 1,
    autorestart: true,
    watch: false,
  }],
};
