const { once } = require('node:events');

// The Rust parent retains the listening socket. Let Node finish all accepted
// connections, including slow uploads and streams, before releasing its copy.
async function listen(server, canSleep, close) {
  const idleMs = Number(process.env.POSTIZ_IDLE_SECONDS) * 1000;
  if (!Number.isFinite(idleMs) || idleMs < 1000 || idleMs > 86400000) {
    throw Error('POSTIZ_IDLE_SECONDS must be between 1 and 86400');
  }
  let connections = 0;
  let lastClose = Date.now();
  server.on('connection', (socket) => {
    connections++;
    socket.once('close', () => {
      connections--;
      lastClose = Date.now();
    });
  });
  const ready = once(server, 'listening');
  server.listen({ fd: Number(process.env.POSTIZ_LISTEN_FD) });
  await ready;
  const timer = setInterval(async () => {
    if (connections || Date.now() - lastClose < idleMs || !canSleep(idleMs))
      return;
    clearInterval(timer);
    // Stop accepting synchronously, before yielding to the event loop.
    server.close();
    try {
      await close();
      process.exit(75);
    } catch (error) {
      console.error('Standby shutdown failed', error);
      process.exit(1);
    }
  }, 1000);
}
module.exports = { listen };

if (require.main === module) {
  const app = require('next')({
    dev: false,
    hostname: '127.0.0.1',
    port: 4200,
  });
  const server = require('node:http').createServer(app.getRequestHandler());
  app.prepare().then(() =>
    listen(
      server,
      () => true,
      () => app.close()
    )
  );
}
