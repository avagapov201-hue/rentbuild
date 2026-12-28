const net = require('net');

const listenHost = '127.0.0.1';
const listenPort = 55432;
const targetHost = process.env.PROXY_TARGET_HOST || 'host.docker.internal';
const targetPort = Number(process.env.PROXY_TARGET_PORT || '55432');

if (listenPort !== 55432 || targetPort !== 55432) {
  console.error('NO-GO: proxy may forward only disposable port 55432');
  process.exit(3);
}

const server = net.createServer((client) => {
  const upstream = net.connect({ host: targetHost, port: targetPort }, () => {
    client.pipe(upstream);
    upstream.pipe(client);
  });
  upstream.on('error', () => client.destroy());
  client.on('error', () => upstream.destroy());
});

server.listen(listenPort, listenHost, () => {
  console.log('LOOPBACK_PROXY_READY host=' + listenHost + ' port=' + listenPort);
});
