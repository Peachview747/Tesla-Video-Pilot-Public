// Inside a job's sandbox (its own network namespace, nothing but loopback):
// forwards 127.0.0.1:3128 to the Pi guard's internet proxy socket. Tools find
// it through HTTPS_PROXY. The proxy only connects to public internet
// addresses, never to the Pi itself or the home network.
import net from 'node:net';
net.createServer((c) => {
  const u = net.connect('/run/pi-mcp/proxy.sock');
  c.pipe(u); u.pipe(c);
  const end = () => { c.destroy(); u.destroy(); };
  c.on('error', end); u.on('error', end); c.on('close', end); u.on('close', end);
}).listen(3128, '127.0.0.1');
