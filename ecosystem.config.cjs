// PM2: pm2 start ecosystem.config.cjs && pm2 save
module.exports = {
  apps: [{
    name: 'foreman',
    script: 'server.mjs',
    cwd: __dirname,
    node_args: '--disable-warning=ExperimentalWarning',
    env: { FOREMAN_PORT: '3100', FOREMAN_HOST: '127.0.0.1' },
    kill_timeout: 5000,
    max_restarts: 20,
  }],
};
