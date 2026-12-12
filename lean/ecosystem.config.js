// Run the same production entry points as Postiz v2.26.4 in their package directories.
const root = process.cwd();
const runtime = {
  // Each entry is the actual server. The slim image has no ps for tree walking.
  treekill: false,
  // pm2-runtime forwards these streams to Docker. Avoid a second copy on disk.
  out_file: '/dev/null',
  error_file: '/dev/null',
};
module.exports = {
  apps: [
    ...['backend', 'orchestrator'].map(name => ({
      ...runtime,
      name,
      cwd: root + '/apps/' + name,
      script: './dist/apps/' + name + '/src/main.js',
      node_args: '--experimental-require-module',
      kill_timeout: 15000,
    })),
    {
      ...runtime,
      name: 'frontend',
      cwd: root + '/apps/frontend',
      script: root + '/node_modules/next/dist/bin/next',
      args: 'start -p 4200',
    },
  ],
};
