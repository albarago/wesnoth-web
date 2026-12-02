import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createConnection } from 'node:net';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WebSocketServer, createWebSocketStream } from 'ws';

export const lobbyCapacityProtocol = 1;

function reject(socket, status) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function lobbyCapacity(file) {
  const settings = [...readFileSync(file, 'utf8').matchAll(/^[ \t]*connections_allowed[ \t]*=[ \t]*(\d+)[ \t]*(?:#[^\r\n]*)?\r?$/gm)];
  const limit = Number(settings[0]?.[1]);
  if (settings.length !== 1 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('Lobby capacity requires one positive connections_allowed setting in the stock server configuration');
  }
  return { used: 0, limit };
}

function fullLobbyReply(limit) {
  const body = gzipSync(`[error]\nmessage="Server is at 100% capacity [${limit}/${limit} slots]. Please try again when a slot opens."\n[/error]\n`);
  const frame = Buffer.alloc(8 + body.length);
  // Four-byte stock handshake acknowledgement, then the length-prefixed WML document.
  frame.writeUInt32BE(body.length, 4);
  body.copy(frame, 8);
  return frame;
}

function refuseFullLobby(client, reply) {
  // The browser checks that its socket is still open before reading the handshake.
  // Let it consume the rejection and close normally, including on slower devices.
  const timeout = setTimeout(() => client.terminate(), 30000);
  client.once('close', () => clearTimeout(timeout));
  client.on('error', () => client.terminate());
  const hello = Buffer.alloc(4);
  let received = 0;
  function onHello(data, binary) {
    if (!binary || data.length > hello.length - received) return client.close(1002, 'Invalid Wesnoth handshake');
    received += data.copy(hello, received);
    if (received < hello.length) return;
    client.off('message', onHello);
    const version = hello.readUInt32BE(0);
    if (version > 1) return client.close(1002, 'Unknown Wesnoth handshake');
    if (version === 1) {
      // Native clients can request inner TLS. The local stock route supports plaintext
      // inside WSS, so use its normal TLS-declined response before the WML rejection.
      client.send(Buffer.concat([Buffer.alloc(4, 0xff), reply.subarray(4)]));
    } else {
      client.send(reply);
    }
  }
  client.on('message', onHello);
}

function allowedRoutes(config) {
  const routes = new Map();
  for (const { name, port, connectHost = name, connectPort = port, lobbyCapacityFile } of config) {
    if (!/^[a-z0-9.-]+$/i.test(name) || !/^[a-z0-9.:-]+$/i.test(connectHost)) {
      throw new Error('Invalid upstream host name');
    }
    for (const n of [port, connectPort]) {
      if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('Invalid upstream port');
    }
    const key = `/${name}/${port}`;
    if (routes.has(key)) throw new Error(`Duplicate upstream ${key}`);
    const route = { host: connectHost, port: connectPort };
    if (lobbyCapacityFile !== undefined) {
      if (key !== '/127.0.0.1/15000' || connectHost !== '127.0.0.1') throw new Error('Lobby capacity applies only to the local multiplayer route');
      route.lobby = lobbyCapacity(lobbyCapacityFile);
      route.fullReply = fullLobbyReply(route.lobby.limit);
    }
    routes.set(key, route);
  }
  return routes;
}

export function createRelay({ origin, routes, tls }) {
  const page = new URL(origin);
  if (page.origin !== origin || !['http:', 'https:'].includes(page.protocol)) {
    throw new Error('Set origin to the exact browser origin, including scheme and optional port');
  }
  const upstreams = allowedRoutes(routes);
  const lobby = upstreams.get('/127.0.0.1/15000')?.lobby;
  const respond = (request, response) => {
    if (request.url !== '/internal/lobby-capacity' || !lobby) return response.writeHead(404).end();
    if (request.method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end();
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(lobby));
  };
  const server = tls ? createHttpsServer(tls, respond) : createHttpServer(respond);
  const websocket = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
  const sessions = new Set();
  server.on('upgrade', (request, socket, head) => {
    if (request.headers.origin !== origin) return reject(socket, '403 Forbidden');
    const target = upstreams.get(request.url);
    if (!target) return reject(socket, '404 Not Found');
    websocket.handleUpgrade(request, socket, head, (client) => {
      sessions.add(client);
      client.once('close', () => sessions.delete(client));
      if (target.lobby) {
        if (target.lobby.used >= target.lobby.limit) return refuseFullLobby(client, target.fullReply);
        target.lobby.used++;
      }
      const upstream = createConnection({ host: target.host, port: target.port });
      const connectTimeout = setTimeout(() => upstream.destroy(new Error('Upstream connection timeout')), 10000);
      upstream.once('connect', () => clearTimeout(connectTimeout));
      upstream.once('close', () => clearTimeout(connectTimeout));
      upstream.setNoDelay();
      client.on('message', (_data, binary) => {
        if (!binary) {
          upstream.destroy();
          client.close(1003, 'Binary protocol required');
        }
      });
      const tunnel = createWebSocketStream(client);
      tunnel.on('error', () => upstream.destroy());
      upstream.on('error', () => client.close(1011, 'Upstream connection failed'));
      upstream.once('close', () => client.close());
      client.once('close', () => {
        if (target.lobby) target.lobby.used--;
        upstream.destroy();
      });
      tunnel.pipe(upstream).pipe(tunnel);
    });
  });
  return {
    listen(port = 8041) { return server.listen(port, '127.0.0.1'); },
    close() {
      for (const client of sessions) client.terminate();
      websocket.close();
      return new Promise((resolve, rejectClose) => server.close(error => error ? rejectClose(error) : resolve()));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(readFileSync(process.argv[2] ?? new URL('./relay.local.json', import.meta.url), 'utf8'));
  if (config.cert || config.key) {
    if (!(config.cert && config.key)) throw new Error('Both WSS certificate and key are required');
    config.tls = { cert: readFileSync(config.cert), key: readFileSync(config.key) };
  }
  const localPort = config.port ?? 8041;
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error('Invalid listening port');
  const relay = createRelay(config);
  const server = relay.listen(localPort);
  server.once('listening', () => console.log(`Wesnoth relay listening on ${config.tls ? 'wss' : 'ws'}://127.0.0.1:${localPort}`));
  const stop = () => relay.close().catch(() => { process.exitCode = 1; });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
