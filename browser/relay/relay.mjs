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
const sendWindow = 256 * 1024; // Game bytes queued on one browser socket.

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
  // Node drops its own error handler before 'upgrade'; upgrade() has already added ours.
  socket.resume();
  setTimeout(() => socket.destroy(), 1000).unref();
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// One limit bucket per IPv4 address or IPv6 /64, the smallest block a subscriber controls.
export function clientKey(address) {
  const family = isIP(address);
  if (!family || address.includes('%')) return null;
  if (family === 4) return address;
  const [head, tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  if (groups.slice(0, 5).every(part => part === '0') && groups[5] === 'ffff') {
    return groups.slice(6).flatMap(part => [parseInt(part, 16) >> 8, parseInt(part, 16) & 255]).join('.');
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

// Browsers ping every 25 seconds and on waking. Anything far faster is a flood.
function pingAllowance() {
  let tokens = 30, last = performance.now();
  return () => {
    const now = performance.now();
    tokens = Math.min(30, tokens + (now - last) / 500);
    last = now;
    return --tokens >= 0;
  };
}

// Say why, then stop reading instead of parsing the rest of the flood.
function expel(client) {
  if (client.readyState !== client.OPEN) return;
  client.close(1008, 'Too many pings');
  client.pause();
  setTimeout(() => client.terminate(), 1000).unref();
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

export function createRelay({ origin, routes, tls, lobbyPeer, resume = {}, limits = {} }) {
  const page = new URL(origin);
  if (page.origin !== origin || !['http:', 'https:'].includes(page.protocol)) {
    throw new Error('Set origin to the exact browser origin, including scheme and optional port');
  }
  const graceMs = (resume.graceSeconds ?? 600) * 1000;
  const maxHeld = resume.maxHeld ?? 256;
  const maxBuffered = resume.maxBufferedBytes ?? 4 * 1024 * 1024;
  const heartbeatMs = resume.heartbeatSeconds === undefined ? 30000 : resume.heartbeatSeconds * 1000;
  // Close code 1001 means the page is going away. Allow a short return in case a browser
  // also sends it when suspending; a normal leave says BYE.
  const leaveMs = Math.min(graceMs, (resume.leaveSeconds ?? 20) * 1000);
  const maxHeldPerClient = resume.maxHeldPerClient ?? 32;
  // Per-client limits apply only when the proxy supplies the browser's address.
  const maxPerClient = limits.maxPerClient ?? 64; // Tunnels, including detached sessions.
  const maxSocketsPerClient = limits.maxSocketsPerClient ?? 128; // Leaves room to resume.
  const maxSockets = limits.maxSockets ?? 1024;
  const maxUpload = limits.maxUploadBytes ?? 1024 * 1024; // Browser bytes the server has not read.
  const maxTotalBuffered = limits.maxTotalBufferedBytes ?? 128 * 1024 * 1024;
  for (const [name, value, min] of [['resume.graceSeconds', graceMs, 0], ['resume.leaveSeconds', leaveMs, 0], ['resume.maxHeld', maxHeld, 0],
    ['resume.maxHeldPerClient', maxHeldPerClient, 1], ['resume.maxBufferedBytes', maxBuffered, 1], ['resume.heartbeatSeconds', heartbeatMs, 1],
    ['limits.maxPerClient', maxPerClient, 1], ['limits.maxSocketsPerClient', maxSocketsPerClient, 1], ['limits.maxSockets', maxSockets, 1],
    ['limits.maxUploadBytes', maxUpload, 1], ['limits.maxTotalBufferedBytes', maxTotalBuffered, 1]]) {
    if (!Number.isSafeInteger(value) || value < min) throw new Error(`Invalid ${name}`);
  }
  const upstreams = allowedRoutes(routes);
  const lobby = upstreams.get('/127.0.0.1/15000')?.lobby;
  const respond = (request, response) => {
    // The public proxy marks everything it forwards, so internal status stays on the host.
    const body = request.headers['x-wesnoth-client'] !== undefined ? undefined
      : request.url === '/internal/lobby-capacity' ? lobby
        : request.url === '/internal/sessions' ? { ...stats(), bufferedBytes: totalBuffered } : undefined;
    if (!body) return response.writeHead(404).end();
    if (request.method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end();
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
  };
  const server = tls ? createHttpsServer(tls, respond) : createHttpServer(respond);
  const websocket = new WebSocketServer({
    // The game writes at most about 16 KiB per message. Pongs are sent below, with a limit.
    noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 + 1, autoPong: false,
    // Browsers built before resumable tunnels offer no subprotocol and keep the plain path.
    // Resuming browsers also offer wesnoth-tunnel first, which older relays select.
    handleProtocols: offered => offered.has(resumeSubprotocol) ? resumeSubprotocol : offered.has('wesnoth-tunnel') ? 'wesnoth-tunnel' : false,
  });
  const sessions = new Set();
  const resumable = new Map(); // Token (hex) -> live resumable session.
  const clients = new Map(); // Client key -> group.
  const groups = new Set();
  let detached = 0;
  let totalBuffered = 0;
  const stats = () => ({ resumable: resumable.size, detached });

  // Connections without an address get a group of their own and no per-client limits.
  function clientGroup(key) {
    const known = key && clients.get(key);
    if (known) return known;
    const group = { key, sockets: 0, plain: 0, sessions: new Set() };
    if (key) clients.set(key, group);
    groups.add(group);
    return group;
  }
  function forgetIdle(group) {
    if (group.sockets || group.plain || group.sessions.size) return;
    groups.delete(group);
    if (group.key) clients.delete(group.key);
  }
  const heldBy = group => [...group.sessions].filter(session => session.detachedAt !== null)
    .sort((a, b) => a.detachedAt - b.detachedAt);
  function evictOldestHeld(group, wanted = () => true) {
    const session = heldBy(group).find(wanted);
    session?.finish();
    return Boolean(session);
  }
  // A client at its limit gives up its own oldest held session before being refused.
  const atClientLimit = group => Boolean(group.key) && group.sessions.size + group.plain >= maxPerClient && !evictOldestHeld(group);
  const lobbyFull = (target, group) => target.lobby.used >= target.lobby.limit
    && !(group.key && evictOldestHeld(group, session => session.holdsSeat()));
  function makeRoomToHold(group) {
    if (group.key && heldBy(group).length >= maxHeldPerClient) evictOldestHeld(group);
    if (detached < maxHeld) return;
    // Charge whoever holds the most, so one client cannot push out everyone else.
    let worst, most = 0, oldest = Infinity;
    for (const candidate of groups) {
      const held = heldBy(candidate);
      if (held.length > most || (held.length && held.length === most && held[0].detachedAt < oldest)) {
        [worst, most, oldest] = [candidate, held.length, held[0].detachedAt];
      }
    }
    if (worst) evictOldestHeld(worst);
  }
  function enforceMemory() {
    while (totalBuffered > maxTotalBuffered) {
      let worst, most = 0;
      for (const group of groups) {
        let bytes = 0;
        for (const session of group.sessions) bytes += session.bytes();
        if (bytes > most) [worst, most] = [group, bytes];
      }
      if (!worst) return;
      const [session] = [...worst.sessions].filter(candidate => candidate.bytes() > 0)
        .sort((a, b) => (b.detachedAt !== null) - (a.detachedAt !== null) || b.bytes() - a.bytes());
      session.finish(1013, 'Relay memory limit');
    }
  }

  function connectUpstream(target, preface) {
    const upstream = createConnection(preface ? { path: lobbyPeer.backendSocket } : { host: target.host, port: target.port });
    if (preface) upstream.write(preface);
    const connectTimeout = setTimeout(() => upstream.destroy(new Error('Upstream connection timeout')), 10000);
    upstream.once('connect', () => clearTimeout(connectTimeout));
    upstream.once('close', () => clearTimeout(connectTimeout));
    upstream.setNoDelay();
    return upstream;
  }

  function plainTunnel(client, group, target, preface) {
    if (atClientLimit(group)) return client.close(1013, 'Too many connections');
    if (target.lobby) {
      if (lobbyFull(target, group)) return refuseFullLobby(rawChannel(client), target.fullReply);
      target.lobby.used++;
    }
    group.plain++;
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
      group.plain--;
      forgetIdle(group);
      upstream.destroy();
    });
    tunnel.pipe(upstream).pipe(tunnel);
  }

  function openSession(client, group, key, gateway, target, preface) {
    if (atClientLimit(group)) return client.close(1013, 'Too many connections');
    if (target.lobby && lobbyFull(target, group)) {
      // An unregistered token: the refusal ends with END and the browser never resumes it.
      client.send(frame(frameType.SESSION, randomBytes(tokenBytes)));
      return refuseFullLobby(framedChannel(client), target.fullReply);
    }
    if (target.lobby) target.lobby.used++;
    let seated = Boolean(target.lobby);
    const token = randomBytes(tokenBytes);
    const id = token.toString('hex');
    const upstream = connectUpstream(target, preface);
    const pending = []; // Upstream bytes the browser has not acknowledged.
    let next = 0; // Index in pending of the first chunk not yet handed to this browser socket.
    let base = 0; // Stream offset of pending[0].
    let position = 0; // Stream offset of pending[next].
    let sent = 0; // Highest stream offset ever handed to a browser socket.
    let buffered = 0;
    let uploading = 0; // Browser bytes waiting for the upstream socket.
    let received = 0; // Browser bytes forwarded upstream.
    let acked = 0;
    let inFlight = 0; // Bytes queued on the current browser socket.
    let ackTimer, graceTimer, attached = null;
    let ended = false, failed = false, closing = false, throttled = false, corked = false, finished = false;

    const session = { key, gateway, attach, finish, detachedAt: null, bytes: () => buffered + uploading, holdsSeat: () => seated };
    resumable.set(id, session);
    group.sessions.add(session);

    function setDetached(value) {
      if ((session.detachedAt !== null) !== value) detached += value ? 1 : -1;
      session.detachedAt = value ? performance.now() : null;
    }

    function releaseSeat() {
      if (seated) target.lobby.used--;
      seated = false;
    }

    function finish(code = 1000, reason, reading = true) {
      if (finished) return;
      finished = true;
      resumable.delete(id);
      group.sessions.delete(session);
      setDetached(false);
      clearTimeout(ackTimer);
      clearTimeout(graceTimer);
      totalBuffered -= buffered + uploading;
      buffered = uploading = 0;
      pending.length = 0;
      upstream.destroy();
      releaseSeat();
      if (attached) {
        const client = attached;
        attached = null;
        if (reading) client.resume(); // A paused socket could not complete the closing handshake.
        client.close(code, reason);
      }
      forgetIdle(group);
    }

    function trim(count) {
      const before = buffered;
      while (pending.length && base + pending[0].length <= count) {
        base += pending[0].length;
        buffered -= pending.shift().length;
        next = Math.max(0, next - 1);
      }
      if (pending.length && count > base) {
        pending[0] = pending[0].subarray(count - base);
        buffered -= count - base;
        base = count;
      }
      position = Math.max(position, base);
      totalBuffered -= before - buffered;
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

    // Keep little queued on the browser socket, so pongs stay prompt on slow links and
    // buffered bytes are not held twice.
    function pump() {
      const client = attached;
      if (!client || closing) return;
      while (next < pending.length && inFlight < sendWindow) {
        const chunk = pending[next++];
        position += chunk.length;
        sent = Math.max(sent, position);
        inFlight += chunk.length;
        client.send(frame(frameType.DATA, chunk), () => {
          if (attached !== client) return;
          inFlight -= chunk.length;
          pump();
        });
      }
      if (ended && next === pending.length) {
        // END tells the browser this close is final. Its closing reply proves that it
        // read everything before it; otherwise the session waits for a resume.
        closing = true;
        client.send(frame(frameType.END));
        client.close(failed ? 1011 : 1000, failed ? 'Upstream connection failed' : undefined);
      }
    }

    function setThrottled(value) {
      throttled = value;
      if (value) attached?.pause();
      else attached?.resume();
    }

    function upload(bytes) {
      received += bytes.length;
      if (ended || !bytes.length) return;
      uploading += bytes.length;
      totalBuffered += bytes.length;
      if (!corked) {
        // Many small messages in one read become one system call.
        corked = true;
        upstream.cork();
        process.nextTick(() => { corked = false; upstream.uncork(); });
      }
      upstream.write(bytes, () => {
        if (finished) return;
        uploading -= bytes.length;
        totalBuffered -= bytes.length;
        if (throttled && uploading <= maxUpload / 2) setThrottled(false);
      });
      if (!throttled && uploading > maxUpload) setThrottled(true);
      enforceMemory();
    }

    upstream.on('data', chunk => {
      pending.push(chunk);
      buffered += chunk.length;
      totalBuffered += chunk.length;
      pump();
      if (buffered > maxBuffered) upstream.pause();
      enforceMemory();
    });
    upstream.on('error', () => { failed = true; });
    upstream.once('close', () => {
      if (finished) return;
      ended = true;
      releaseSeat();
      if (throttled) setThrottled(false);
      if (attached) pump();
      else if (buffered === 0) finish();
    });

    function onMessage(client, data, binary) {
      if (client !== attached) return;
      if (!binary || data.length === 0) return finish(1003, 'Binary protocol required');
      const type = data[0];
      if (type === frameType.DATA) {
        upload(data.subarray(1));
        if (finished) return;
        if (received - acked >= 65536) sendAck();
        else ackTimer ??= setTimeout(sendAck, 200);
      } else if (type === frameType.ACK && data.length === 9) {
        const count = Number(data.readBigUInt64BE(1));
        if (count < base || count > sent) return finish(1002, 'Invalid acknowledgement');
        trim(count);
      } else if (type === frameType.PING && data.length === 1) {
        if (!client.allowPing()) {
          expel(client);
          return finish(1008, 'Too many pings', false);
        }
        client.send(frame(frameType.PONG));
      } else if (type === frameType.BYE && data.length === 1) {
        finish();
      } else {
        finish(1002, 'Invalid resume frame');
      }
    }

    function bind(client) {
      const previous = attached;
      attached = client;
      if (previous && previous !== client) previous.terminate();
      inFlight = 0;
      closing = false;
      setDetached(false);
      clearTimeout(graceTimer);
      if (throttled) client.pause();
      client.on('message', (data, binary) => onMessage(client, data, binary));
      client.once('close', code => {
        if (attached !== client) return;
        attached = null;
        clearTimeout(ackTimer);
        ackTimer = undefined;
        if (finished) return;
        if (ended && (buffered === 0 || (closing && code === (failed ? 1011 : 1000)))) return finish();
        if (graceMs === 0 || maxHeld === 0) return finish();
        makeRoomToHold(group);
        setDetached(true);
        graceTimer = setTimeout(() => finish(), code === 1001 ? leaveMs : graceMs);
      });
    }

    function attach(client, clientReceived) {
      const count = Number(clientReceived);
      if (count < base || count > sent) {
        client.close(resumeRejected, 'Resume offset unavailable');
        return finish();
      }
      trim(count);
      next = 0;
      position = base;
      bind(client);
      acked = received;
      client.send(countFrame(frameType.RESUMED, received));
      pump();
    }

    client.send(frame(frameType.SESSION, token));
    bind(client);
  }

  function resumableTunnel(client, group, key, gateway, target, preface) {
    const timeout = setTimeout(() => client.terminate(), 15000);
    client.once('close', () => clearTimeout(timeout));
    client.once('message', (data, binary) => {
      clearTimeout(timeout);
      if (binary && data.length === 1 && data[0] === frameType.OPEN) return openSession(client, group, key, gateway, target, preface);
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
    // Without a handler, a browser that has already left would crash the relay.
    socket.on('error', () => socket.destroy());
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
    // Caddy overwrites this header and admission forwards only a validated copy. Direct
    // loopback callers, such as the add-on gateway, send none.
    const address = request.headers[trustedGateway ? 'x-wesnoth-peer' : 'x-wesnoth-client'];
    const key = address === undefined ? undefined : clientKey(address);
    if (key === null) return reject(socket, '400 Bad Request');
    if (sessions.size >= maxSockets) return reject(socket, '503 Service Unavailable');
    if (key && (clients.get(key)?.sockets ?? 0) >= maxSocketsPerClient) return reject(socket, '429 Too Many Requests');
    websocket.handleUpgrade(request, socket, head, websocketClient => accept(websocketClient, request.url, trustedGateway, target, preface, key));
  }

  function accept(client, url, trustedGateway, target, preface, address) {
    const group = clientGroup(address);
    group.sockets++;
    sessions.add(client);
    client.isAlive = true;
    const allowPing = client.allowPing = pingAllowance();
    client.on('ping', data => allowPing() ? client.pong(data) : expel(client));
    // Any traffic proves the browser is there, even while a pong waits behind game data.
    client.on('message', () => { client.isAlive = true; });
    client.on('pong', () => { client.isAlive = true; });
    client.on('error', () => client.terminate());
    client.once('close', () => {
      sessions.delete(client);
      group.sockets--;
      forgetIdle(group);
    });
    if (client.protocol === resumeSubprotocol) resumableTunnel(client, group, url, trustedGateway, target, preface);
    else plainTunnel(client, group, target, preface);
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
    stats,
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
