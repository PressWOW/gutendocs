/**
 * Child-process preload module (loaded via `node --import`) for @wp-playground/cli.
 * Forces every TCP server.listen() call inside Playground to bind strictly to 127.0.0.1
 * so the raw Playground server is never exposed on external/LAN/Tailscale interfaces.
 */
import net from 'node:net';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const originalListen = net.Server.prototype.listen;

function isLoopbackHost(host) {
  return typeof host === 'string' && LOOPBACK_HOSTS.has(host.toLowerCase());
}

net.Server.prototype.listen = function guardedListen(...args) {
  if (args.length === 0) {
    return originalListen.call(this, { port: 0, host: '127.0.0.1' });
  }

  const first = args[0];

  // server.listen(options[, callback])
  if (first !== null && typeof first === 'object' && !first.path && first.fd === undefined && !first.handle) {
    const nextOptions = { ...first };
    if (!isLoopbackHost(nextOptions.host)) {
      nextOptions.host = '127.0.0.1';
    }
    return originalListen.call(this, nextOptions, ...args.slice(1));
  }

  // server.listen(port[, host][, backlog][, callback])
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    const port = Number(first);
    const rest = args.slice(1);
    const callback = typeof rest[rest.length - 1] === 'function' ? rest.pop() : undefined;

    let host = '127.0.0.1';
    let backlog;

    if (typeof rest[0] === 'string') {
      if (isLoopbackHost(rest[0])) {
        host = rest[0];
      }
      if (typeof rest[1] === 'number') {
        backlog = rest[1];
      }
    } else if (typeof rest[0] === 'number') {
      backlog = rest[0];
    }

    const opts = backlog !== undefined ? { port, host, backlog } : { port, host };
    return callback ? originalListen.call(this, opts, callback) : originalListen.call(this, opts);
  }

  return originalListen.apply(this, args);
};
