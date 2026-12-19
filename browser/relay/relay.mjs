import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { randomBytes } from 'node:crypto';
import { createConnection, isIP } from 'node:net';
import { chmodSync, lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WebSocketServer, createWebSocketStream } from 'ws';

export const lobbyCapacityProtocol = 1;
export const lobbyPeerProtocol = 1;
export const resumeProtocol = 1;

// Resumable tunnels (WebSocket subprotocol wesnoth-resume.1). Every message starts with a
// frame type. The relay keeps the upstream connection for a grace period after the
// browser drops, and both sides retransmit bytes the other has not acknowledged. TLS
// still runs end to end between the game and wesnothd, so the payload stays opaque.
export const resumeSubprotocol = 'wesnoth-resume.1';
export const frameType = Object.freeze({ OPEN: 1, SESSION: 2, RESUME: 3, RESUMED: 4, DATA: 5, ACK: 6, PING: 7, PONG: 8, END: 9, BYE: 10 });
export const resumeRejected = 4404;
const tokenBytes = 32;

function frame(type, payload) {
  const message = Buffer.allocUnsafe(1 + (payload?.length ?? 0));
  message[0] = type;
  payload?.copy(message, 1);
  return message;
}

function countFrame(type, count) {
  const message = Buffer.alloc(9);
  message[0] = type;
  message.writeBigUInt64BE(BigInt(count), 1);
  return message;
}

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

// A channel carries game bytes over either the plain binary tunnel or resume frames.
function rawChannel(client) {
  return {
    client,
    onData(listener) { client.on('message', (data, binary) => listener(binary ? data : null)); },
    offData() { client.removeAllListeners('message'); },
    sendFinal: data => client.send(data),
  };
}

function framedChannel(client) {
  return {
    client,
    onData(listener) {
      client.on('message', (data, binary) => listener(binary && data[0] === frameType.DATA ? data.subarray(1) : null));
    },
    offData() { client.removeAllListeners('message'); },
    // The refusal is the last message, so tell the browser not to resume afterwards.
    sendFinal(data) {
      client.send(frame(frameType.DATA, data));
      client.send(frame(frameType.END));
    },
  };
}

function refuseFullLobby(channel, reply) {
  const { client } = channel;
  // The browser checks that its socket is still open before reading the handshake.
  // Let it consume the rejection and close normally, including on slower devices.
  const timeout = setTimeout(() => client.terminate(), 30000);
  client.once('close', () => clearTimeout(timeout));
  client.on('error', () => client.terminate());
  const hello = Buffer.alloc(4);
  let received = 0;
  channel.onData(data => {
    if (!data || data.length > hello.length - received) return client.close(1002, 'Invalid Wesnoth handshake');
    received += data.copy(hello, received);
    if (received < hello.length) return;
    channel.offData();
    const version = hello.readUInt32BE(0);
    if (version > 1) return client.close(1002, 'Unknown Wesnoth handshake');
    if (version === 1) {
      // Native clients can request inner TLS. The local stock route supports plaintext
      // inside WSS, so use its normal TLS-declined response before the WML rejection.
      channel.sendFinal(Buffer.concat([Buffer.alloc(4, 0xff), reply.subarray(4)]));
    } else {
      channel.sendFinal(reply);
    }
  });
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

export function createRelay({ origin, routes, tls, lobbyPeer, resume = {} }) {
  const page = new URL(origin);
  if (page.origin !== origin || !['http:', 'https:'].includes(page.protocol)) {
    throw new Error('Set origin to the exact browser origin, including scheme and optional port');
  }
  const graceMs = (resume.graceSeconds ?? 600) * 1000;
  const maxHeld = resume.maxHeld ?? 256;
  const maxBuffered = resume.maxBufferedBytes ?? 4 * 1024 * 1024;
  const heartbeatMs = resume.heartbeatSeconds === undefined ? 30000 : resume.heartbeatSeconds * 1000;
  for (const [name, value, min] of [['graceSeconds', graceMs, 0], ['maxHeld', maxHeld, 0], ['maxBufferedBytes', maxBuffered, 1], ['heartbeatSeconds', heartbeatMs, 1]]) {
    if (!Number.isSafeInteger(value) || value < min) throw new Error(`Invalid resume.${name}`);
  }
  const upstreams = allowedRoutes(routes);
  const lobby = upstreams.get('/127.0.0.1/15000')?.lobby;
  const respond = (request, response) => {
    if (request.url !== '/internal/lobby-capacity' || !lobby) return response.writeHead(404).end();
    if (request.method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end();
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(lobby));
  };
  const server = tls ? createHttpsServer(tls, respond) : createHttpServer(respond);
  const websocket = new WebSocketServer({
    noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024,
    // Browsers built before resumable tunnels offer no subprotocol and keep the plain path.
    // Resuming browsers also offer wesnoth-tunnel first, which older relays select.
    handleProtocols: offered => offered.has(resumeSubprotocol) ? resumeSubprotocol : offered.has('wesnoth-tunnel') ? 'wesnoth-tunnel' : false,
  });
  const sessions = new Set();
  const resumable = new Map(); // Token (hex) -> live resumable session.
  let detached = 0;

  function connectUpstream(target, preface) {
    const upstream = createConnection(preface ? { path: lobbyPeer.backendSocket } : { host: target.host, port: target.port });
    if (preface) upstream.write(preface);
    const connectTimeout = setTimeout(() => upstream.destroy(new Error('Upstream connection timeout')), 10000);
    upstream.once('connect', () => clearTimeout(connectTimeout));
    upstream.once('close', () => clearTimeout(connectTimeout));
    upstream.setNoDelay();
    return upstream;
  }

  function plainTunnel(client, target, preface) {
    if (target.lobby) {
      if (target.lobby.used >= target.lobby.limit) return refuseFullLobby(rawChannel(client), target.fullReply);
      target.lobby.used++;
    }
    const upstream = connectUpstream(target, preface);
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
  }

  function openSession(client, key, gateway, target, preface) {
    if (target.lobby && target.lobby.used >= target.lobby.limit) {
      // An unregistered token: the refusal ends with END and the browser never resumes it.
      client.send(frame(frameType.SESSION, randomBytes(tokenBytes)));
      return refuseFullLobby(framedChannel(client), target.fullReply);
    }
    if (target.lobby) target.lobby.used++;
    const token = randomBytes(tokenBytes);
    const id = token.toString('hex');
    const upstream = connectUpstream(target, preface);
    const pending = []; // Upstream bytes the browser has not acknowledged.
    let base = 0; // Stream offset of pending[0].
    let sent = 0; // Upstream bytes received so far.
    let buffered = 0;
    let received = 0; // Browser bytes forwarded upstream.
    let acked = 0;
    let ackTimer, graceTimer, attached = null, isDetached = false, ended = false, failed = false, finished = false;

    const session = { key, gateway, attach, finish };
    resumable.set(id, session);

    function setDetached(value) {
      if (isDetached !== value) detached += value ? 1 : -1;
      isDetached = value;
    }

    function finish(code = 1000, reason) {
      if (finished) return;
      finished = true;
      resumable.delete(id);
      setDetached(false);
      clearTimeout(ackTimer);
      clearTimeout(graceTimer);
      upstream.destroy();
      if (target.lobby) target.lobby.used--;
      if (attached) {
        const client = attached;
        attached = null;
        if (ended && code < 4000) client.send(frame(frameType.END));
        client.close(code, reason);
      }
    }

    function trim(count) {
      while (pending.length && base + pending[0].length <= count) {
        base += pending[0].length;
        buffered -= pending.shift().length;
      }
      if (pending.length && count > base) {
        pending[0] = pending[0].subarray(count - base);
        buffered -= count - base;
        base = count;
      }
      if (upstream.isPaused() && buffered <= maxBuffered / 2) upstream.resume();
    }

    function sendAck() {
      clearTimeout(ackTimer);
      ackTimer = undefined;
      if (attached && acked !== received) {
        acked = received;
        attached.send(countFrame(frameType.ACK, received));
      }
    }

    function endIfDrained() {
      // Everything has been sent; END tells the browser this close is final.
      if (ended && attached) finish(failed ? 1011 : 1000, failed ? 'Upstream connection failed' : undefined);
      else if (ended && buffered === 0) finish();
    }

    upstream.on('data', chunk => {
      pending.push(chunk);
      buffered += chunk.length;
      sent += chunk.length;
      attached?.send(frame(frameType.DATA, chunk));
      if (buffered > maxBuffered) upstream.pause();
    });
    upstream.on('error', () => { failed = true; });
    upstream.once('close', () => {
      ended = true;
      endIfDrained();
    });

    function onMessage(client, data, binary) {
      if (client !== attached) return;
      if (!binary || data.length === 0) return finish(1003, 'Binary protocol required');
      const type = data[0];
      if (type === frameType.DATA) {
        upstream.write(data.subarray(1));
        received += data.length - 1;
        if (received - acked >= 65536) sendAck();
        else ackTimer ??= setTimeout(sendAck, 200);
      } else if (type === frameType.ACK && data.length === 9) {
        const count = Number(data.readBigUInt64BE(1));
        if (count < base || count > sent) return finish(1002, 'Invalid acknowledgement');
        trim(count);
      } else if (type === frameType.PING && data.length === 1) {
        client.send(frame(frameType.PONG));
      } else if (type === frameType.BYE && data.length === 1) {
        finish();
      } else {
        finish(1002, 'Invalid resume frame');
      }
    }

    function bind(client) {
      if (attached && attached !== client) attached.terminate();
      attached = client;
      setDetached(false);
      clearTimeout(graceTimer);
      client.on('message', (data, binary) => onMessage(client, data, binary));
      client.once('close', () => {
        if (attached !== client) return;
        attached = null;
        clearTimeout(ackTimer);
        ackTimer = undefined;
        if (finished) return;
        if (ended && buffered === 0) return finish();
        if (graceMs === 0 || detached >= maxHeld) return finish();
        setDetached(true);
        graceTimer = setTimeout(() => finish(), graceMs);
      });
    }

    function attach(client, clientReceived) {
      const count = Number(clientReceived);
      if (count < base || count > sent) {
        client.close(resumeRejected, 'Resume offset unavailable');
        return finish();
      }
      trim(count);
      bind(client);
      acked = received;
      client.send(countFrame(frameType.RESUMED, received));
      for (const chunk of pending) client.send(frame(frameType.DATA, chunk));
      endIfDrained();
    }

    client.send(frame(frameType.SESSION, token));
    bind(client);
  }

  function resumableTunnel(client, key, gateway, target, preface) {
    const timeout = setTimeout(() => client.terminate(), 15000);
    client.once('close', () => clearTimeout(timeout));
    client.once('message', (data, binary) => {
      clearTimeout(timeout);
      if (binary && data.length === 1 && data[0] === frameType.OPEN) return openSession(client, key, gateway, target, preface);
      if (binary && data.length === 1 + tokenBytes + 8 && data[0] === frameType.RESUME) {
        const session = resumable.get(data.subarray(1, 1 + tokenBytes).toString('hex'));
        // A token resumes only on the route and listener that created it.
        if (!session || session.key !== key || session.gateway !== gateway) return client.close(resumeRejected, 'Unknown session');
        return session.attach(client, data.readBigUInt64BE(1 + tokenBytes));
      }
      client.close(1002, 'Invalid resume handshake');
    });
  }

  function upgrade(request, socket, head, trustedGateway = false) {
    if (request.headers.origin !== origin) return reject(socket, '403 Forbidden');
    const target = upstreams.get(request.url);
    if (!target) return reject(socket, '404 Not Found');
    const local = request.url === '/127.0.0.1/15000';
    if (lobbyPeer && local && !trustedGateway) return reject(socket, '403 Forbidden');
    let preface;
    if (trustedGateway) {
      const address = request.headers['x-wesnoth-peer'];
      const port = request.headers['x-wesnoth-port'];
      const family = isIP(address);
      if (!local || !family || address.includes('%') || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return reject(socket, '400 Bad Request');
      const destination = family === 6 ? '::1' : '127.0.0.1';
      preface = `PROXY TCP${family} ${address} ${destination} ${port} 15000\r\n`;
    }
    websocket.handleUpgrade(request, socket, head, (client) => {
      sessions.add(client);
      client.isAlive = true;
      client.on('pong', () => { client.isAlive = true; });
      client.on('error', () => client.terminate());
      client.once('close', () => sessions.delete(client));
      if (client.protocol === resumeSubprotocol) resumableTunnel(client, request.url, trustedGateway, target, preface);
      else plainTunnel(client, target, preface);
    });
  }
  server.on('upgrade', upgrade);
  let gateway;
  if (lobbyPeer) {
    if (!lobbyPeer.gatewaySocket || !lobbyPeer.backendSocket) throw Error('Configure both private lobby sockets');
    gateway = createHttpServer((_req, res) => res.writeHead(404).end());
    gateway.on('upgrade', (req, socket, head) => upgrade(req, socket, head, true));
  }
  // Resumable browsers answer pings; a silent one is detached so its session can wait.
  const heartbeat = setInterval(() => {
    for (const client of sessions) {
      if (client.protocol !== resumeSubprotocol) continue;
      if (!client.isAlive) { client.terminate(); continue; }
      client.isAlive = false;
      client.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();
  return {
    stats: () => ({ resumable: resumable.size, detached }),
    listen(port = 8041) {
      if (gateway) {
        const file = lobbyPeer.gatewaySocket;
        if (lstatSync(file, { throwIfNoEntry: false })?.isSocket()) unlinkSync(file);
        gateway.listen(file, () => chmodSync(file, 0o660));
      }
      return server.listen(port, '127.0.0.1');
    },
    close() {
      clearInterval(heartbeat);
      for (const session of [...resumable.values()]) session.finish(1001, 'Relay stopping');
      for (const client of sessions) client.terminate();
      websocket.close();
      return Promise.all([server, gateway].filter(Boolean).map(listener => new Promise((resolve, rejectClose) => listener.close(error => error ? rejectClose(error) : resolve()))));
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
  if (process.env.WESNOTH_LOBBY_GATEWAY_SOCKET || process.env.WESNOTH_LOBBY_BACKEND_SOCKET) {
    config.lobbyPeer = { gatewaySocket: process.env.WESNOTH_LOBBY_GATEWAY_SOCKET, backendSocket: process.env.WESNOTH_LOBBY_BACKEND_SOCKET };
  }
  const relay = createRelay(config);
  const server = relay.listen(localPort);
  server.once('listening', () => console.log(`Wesnoth relay listening on ${config.tls ? 'wss' : 'ws'}://127.0.0.1:${localPort}`));
  const stop = () => relay.close().catch(() => { process.exitCode = 1; });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
