// Limits, backpressure and shutdown races of the resumable relay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { clientKey, createRelay, frameType as F, resumeRejected, resumeSubprotocol } from './relay.mjs';

const origin = 'http://127.0.0.1:8040';
const route = '/game.test/15000';
const lobbyRoute = '/127.0.0.1/15000';

const waitFor = async (check, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${check}`);
    await delay(10);
  }
};

async function setup(t, { lobby = 100, onPeer, ...options } = {}) {
  const peers = [];
  const upstream = createServer(socket => {
    const peer = { socket, bytes: 0, closed: false };
    socket.on('error', () => {});
    socket.on('close', () => { peer.closed = true; });
    if (onPeer) onPeer(socket);
    else socket.on('data', chunk => { peer.bytes += chunk.length; });
    peers.push(peer);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const dir = mkdtempSync(join(tmpdir(), 'wesnoth-limits-'));
  writeFileSync(join(dir, 'wesnothd.cfg'), `connections_allowed=${lobby}\n`);
  const connectPort = upstream.address().port;
  const relay = createRelay({ origin, ...options, routes: [
    { name: 'game.test', port: 15000, connectHost: '127.0.0.1', connectPort },
    { name: '127.0.0.1', port: 15000, connectPort, lobbyCapacityFile: join(dir, 'wesnothd.cfg') }] });
  const server = relay.listen(0);
  await once(server, 'listening');
  t.after(async () => {
    await relay.close();
    for (const peer of peers) peer.socket.destroy();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const { port } = server.address();
  const internal = async (path, headers) => {
    const response = await fetch(`http://127.0.0.1:${port}/internal/${path}`, { headers });
    return response.ok ? response.json() : response.status;
  };
  return { relay, peers, port, base: `ws://127.0.0.1:${port}`, internal };
}

function dial(url, address, protocols = [resumeSubprotocol]) {
  const ws = new WebSocket(url, protocols, { origin, headers: address ? { 'X-Wesnoth-Client': address } : {} });
  const state = { ws, token: null, resumed: null, data: [], bytes: 0, acked: 0, pongs: 0, ended: false, code: null, status: null };
  ws.on('error', error => { state.status = Number(/response: (\d+)/.exec(error.message)?.[1]) || null; });
  ws.on('close', code => { state.code = code; });
  ws.on('message', message => {
    if (message[0] === F.SESSION) state.token = message.subarray(1);
    else if (message[0] === F.RESUMED) state.resumed = Number(message.readBigUInt64BE(1));
    else if (message[0] === F.DATA) { state.data.push(message.subarray(1)); state.bytes += message.length - 1; }
    else if (message[0] === F.ACK) state.acked = Number(message.readBigUInt64BE(1));
    else if (message[0] === F.PONG) state.pongs++;
    else if (message[0] === F.END) state.ended = true;
  });
  state.send = (type, payload = Buffer.alloc(0)) => ws.send(Buffer.concat([Buffer.from([type]), payload]));
  state.text = () => Buffer.concat(state.data).toString();
  return state;
}

async function open(url, address) {
  const c = dial(url, address);
  await waitFor(() => c.ws.readyState === WebSocket.OPEN || c.code !== null);
  if (c.code === null) c.send(F.OPEN);
  await waitFor(() => c.token || c.code !== null);
  return c;
}

async function resume(url, token, received, address) {
  const c = dial(url, address);
  await once(c.ws, 'open');
  const count = Buffer.alloc(8);
  count.writeBigUInt64BE(BigInt(received));
  c.send(F.RESUME, Buffer.concat([token, count]));
  await waitFor(() => c.resumed !== null || c.code !== null);
  return c;
}

async function drop(relay, c) {
  const before = relay.stats().detached;
  c.ws.terminate();
  await waitFor(() => relay.stats().detached > before);
}

test('client keys group IPv6 by /64 and unwrap mapped IPv4', () => {
  assert.equal(clientKey('192.0.2.7'), '192.0.2.7');
  assert.equal(clientKey('::ffff:192.0.2.7'), '192.0.2.7');
  assert.equal(clientKey('2001:db8:1:2::1'), clientKey('2001:0DB8:1:2:ffff:1:2:3'));
  assert.notEqual(clientKey('2001:db8:1:2::1'), clientKey('2001:db8:1:3::1'));
  for (const bad of ['', 'localhost', 'fe80::1%en0', '1.2.3.4, 5.6.7.8']) assert.equal(clientKey(bad), null);
});

test('rejected upgrades from browsers that already left do not kill the relay', { timeout: 20000 }, async () => {
  const code = `import {createRelay} from ${JSON.stringify(new URL('./relay.mjs', import.meta.url).href)};
    const server = createRelay({origin:${JSON.stringify(origin)},routes:[]}).listen(0);
    server.on('listening', () => console.log(server.address().port));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const port = Number((await once(child.stdout, 'data'))[0]);
    const request = `GET /nope.test/1 HTTP/1.1\r\nHost: x\r\nOrigin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`;
    for (let i = 0; i < 600; i++) {
      const socket = connect(port, '127.0.0.1');
      socket.on('error', () => {});
      await Promise.race([once(socket, 'connect'), once(socket, 'close')]);
      socket.write(request, () => i % 2 ? socket.destroy() : socket.resetAndDestroy());
      if (i % 20 === 0) await delay(1);
    }
    await delay(200);
    assert.equal(child.exitCode, null);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  } finally { child.kill(); }
});

test('a page that left is released soon, while a dropped connection keeps the full grace', { timeout: 8000 }, async t => {
  const { base, relay, peers } = await setup(t, { resume: { leaveSeconds: 0.3 } });
  const dropped = await open(base + route);
  const back = await open(base + route);
  const left = await open(base + route);
  await waitFor(() => peers.length === 3);
  await drop(relay, dropped);
  back.ws.close(1001);
  left.ws.close(1001);
  await waitFor(() => relay.stats().detached === 3);
  const again = await resume(base + route, back.token, 0); // A quick return still works.
  assert.equal(again.resumed, 0);
  await waitFor(() => relay.stats().resumable === 2);
  await delay(400);
  assert.deepEqual(relay.stats(), { resumable: 2, detached: 1 });
});

test('one client cannot push out another client\'s held session', { timeout: 10000 }, async t => {
  const { base, relay } = await setup(t, { resume: { maxHeld: 4, maxHeldPerClient: 3 } });
  const victim = await open(base + route, '192.0.2.1');
  await drop(relay, victim);
  const greedy = [];
  for (let i = 0; i < 8; i++) {
    greedy.push(await open(base + route, '198.51.100.9'));
    greedy[i].ws.terminate();
    await waitFor(() => relay.stats().resumable === relay.stats().detached);
  }
  assert.deepEqual(relay.stats(), { resumable: 4, detached: 4 });
  // A second busy address reaches the global limit; the busiest client pays, not the victim.
  await drop(relay, await open(base + route, '198.51.100.8')).catch(() => {});
  await waitFor(() => relay.stats().detached === 4);
  assert.equal((await resume(base + route, victim.token, 0, '192.0.2.1')).resumed, 0);
  assert.equal((await resume(base + route, greedy[0].token, 0, '198.51.100.9')).code, resumeRejected);
  assert.equal((await resume(base + route, greedy[7].token, 0, '198.51.100.9')).resumed, 0);
});

test('a client at its limit loses its oldest held session first and is then refused; others are unaffected', { timeout: 10000 }, async t => {
  const { base, relay } = await setup(t, { limits: { maxPerClient: 2, maxSocketsPerClient: 3 } });
  const address = '2001:db8:0:1::1';
  const first = await open(base + route, address);
  await open(base + route, '2001:db8:0:1::2');
  const refused = await open(base + route, address);
  assert.equal(refused.token, null);
  await waitFor(() => refused.code === 1013);
  await drop(relay, first);
  assert.ok((await open(base + route, address)).token);
  assert.equal((await resume(base + route, first.token, 0, address)).code, resumeRejected);
  const idle = dial(base + route, address);
  await once(idle.ws, 'open');
  assert.equal((await open(base + route, address)).status, 429);
  assert.ok((await open(base + route, '2001:db8:0:2::1')).token);
  for (let i = 0; i < 5; i++) assert.ok((await open(base + route)).token, 'internal callers have no address');
  assert.equal((await open(base + route, 'spoof')).status, 400);
});

test('a full lobby reuses the same client\'s held seat but nobody else\'s', { timeout: 8000 }, async t => {
  const { base, relay, internal } = await setup(t, { lobby: 1 });
  await drop(relay, await open(base + lobbyRoute, '192.0.2.1'));
  const other = await open(base + lobbyRoute, '192.0.2.2');
  other.send(F.DATA, Buffer.alloc(4));
  await waitFor(() => other.ended);
  assert.equal(relay.stats().detached, 1);
  const again = await open(base + lobbyRoute, '192.0.2.1');
  again.send(F.DATA, Buffer.alloc(4));
  await waitFor(() => again.acked === 4);
  assert.deepEqual(await internal('lobby-capacity'), { used: 1, limit: 1 });
  assert.equal(relay.stats().detached, 0);
});

test('a server that stops reading pauses the browser, across a resume, without losing bytes', { timeout: 20000 }, async t => {
  const { base, peers, internal } = await setup(t, { onPeer: socket => socket.pause() });
  const first = await open(base + route);
  const chunk = Buffer.alloc(65536, 7);
  const total = 40 * 1024 * 1024;
  for (let i = 0; i < total; i += chunk.length) first.send(F.DATA, chunk);
  await delay(500);
  const held = (await internal('sessions')).bufferedBytes;
  assert.ok(held > 0 && held < 3 * 1024 * 1024, `relay holds ${held} bytes`);
  const accepted = first.acked;
  // The relay is not reading this socket, so it learns of the drop from the resume.
  first.ws.terminate();
  const second = await resume(base + route, first.token, 0);
  assert.ok(second.resumed >= accepted);
  let offset = second.resumed;
  while (offset < total) {
    const size = Math.min(chunk.length, total - offset);
    second.send(F.DATA, chunk.subarray(0, size));
    offset += size;
  }
  await delay(300);
  assert.ok((await internal('sessions')).bufferedBytes < 3 * 1024 * 1024);
  let bytes = 0;
  peers[0].socket.on('data', data => { bytes += data.length; });
  peers[0].socket.resume();
  await waitFor(() => bytes === total && second.acked === total, 15000);
  assert.equal((await internal('sessions')).bufferedBytes, 0);
});

test('the memory budget drops the client holding the most', { timeout: 10000 }, async t => {
  const { base, relay, peers, internal } = await setup(t, { limits: { maxTotalBufferedBytes: 300000 }, resume: { maxBufferedBytes: 200000 } });
  const quiet = await open(base + route, '192.0.2.1');
  await waitFor(() => peers.length === 1);
  await drop(relay, quiet);
  peers[0].socket.write(Buffer.alloc(1000, 1));
  for (let i = 0; i < 3; i++) {
    await drop(relay, await open(base + route, '192.0.2.2'));
    await waitFor(() => peers.length === i + 2);
    peers[i + 1].socket.write(Buffer.alloc(190000));
    await delay(100);
  }
  assert.ok((await internal('sessions')).bufferedBytes <= 300000);
  const back = await resume(base + route, quiet.token, 0, '192.0.2.1');
  await waitFor(() => back.bytes === 1000);
});

test('the last server bytes survive a dead link and free the lobby seat at once', { timeout: 8000 }, async t => {
  const { base, port, peers, relay, internal } = await setup(t);
  let cut = false;
  const links = [];
  const proxy = createServer(socket => {
    const up = connect(port, '127.0.0.1');
    links.push(socket, up);
    for (const s of [socket, up]) s.on('error', () => {});
    socket.on('data', data => cut || up.write(data));
    up.on('data', data => cut || socket.write(data));
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => { for (const link of links) link.destroy(); proxy.close(); });
  const first = await open(`ws://127.0.0.1:${proxy.address().port}${lobbyRoute}`);
  await waitFor(() => peers[0]);
  cut = true;
  peers[0].socket.end('You have been kicked');
  await waitFor(async () => (await internal('lobby-capacity')).used === 0);
  assert.equal(relay.stats().resumable, 1);
  const second = await resume(base + lobbyRoute, first.token, 0);
  await waitFor(() => second.code !== null);
  assert.equal(second.text(), 'You have been kicked');
  assert.equal(second.ended, true);
  assert.equal(second.code, 1000);
  await waitFor(() => relay.stats().resumable === 0);
});

test('ping floods end the session; ordinary pings do not', { timeout: 8000 }, async t => {
  const { base, relay } = await setup(t);
  const normal = await open(base + route);
  for (let i = 0; i < 10; i++) normal.send(F.PING);
  await waitFor(() => normal.pongs === 10);
  const flood = await open(base + route);
  for (let i = 0; i < 5000; i++) flood.send(F.PING);
  await waitFor(() => flood.code !== null);
  assert.equal(flood.code, 1008);
  assert.ok(flood.pongs <= 40);
  const control = await open(base + route);
  for (let i = 0; i < 5000; i++) control.ws.ping();
  await waitFor(() => control.code !== null);
  assert.equal(control.code, 1008);
  assert.equal(normal.code, null);
});

test('traffic counts as proof of life when pongs are delayed', { timeout: 8000 }, async t => {
  const { base } = await setup(t, { resume: { heartbeatSeconds: 0.15 } });
  const busy = await open(base + route);
  busy.ws._receiver.removeAllListeners('ping'); // This browser never answers protocol pings.
  const timer = setInterval(() => { if (busy.code === null) busy.send(F.DATA, Buffer.from([1])); }, 40);
  await delay(900);
  clearInterval(timer);
  assert.equal(busy.code, null);
  await waitFor(() => busy.code !== null);
});

test('internal status is hidden from proxied requests', { timeout: 5000 }, async t => {
  const { internal } = await setup(t);
  assert.deepEqual(await internal('sessions'), { resumable: 0, detached: 0, bufferedBytes: 0 });
  for (const path of ['sessions', 'lobby-capacity']) assert.equal(await internal(path, { 'X-Wesnoth-Client': '192.0.2.1' }), 404);
});
