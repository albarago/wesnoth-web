import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createRelay, frameType as F, resumeRejected, resumeSubprotocol } from './relay.mjs';

const origin = 'http://127.0.0.1:8040';
const route = '/game.test/15000';

async function setup(t, { resume, lobby } = {}) {
  const peers = [];
  const upstream = createServer(socket => {
    const peer = { socket, data: Buffer.alloc(0), closed: false };
    socket.on('data', chunk => { peer.data = Buffer.concat([peer.data, chunk]); });
    socket.on('close', () => { peer.closed = true; });
    peers.push(peer);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => { for (const peer of peers) peer.socket.destroy(); upstream.close(resolve); }));
  const routes = [{ name: 'game.test', port: 15000, connectHost: '127.0.0.1', connectPort: upstream.address().port },
    { name: 'other.test', port: 15000, connectHost: '127.0.0.1', connectPort: upstream.address().port }];
  if (lobby) {
    const dir = mkdtempSync(join(tmpdir(), 'wesnoth-resume-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'wesnothd.cfg'), `connections_allowed=${lobby}\n`);
    routes.push({ name: '127.0.0.1', port: 15000, connectPort: upstream.address().port, lobbyCapacityFile: join(dir, 'wesnothd.cfg') });
  }
  const relay = createRelay({ origin, routes, resume });
  const server = relay.listen(0);
  await once(server, 'listening');
  t.after(() => relay.close());
  return { base: `ws://127.0.0.1:${server.address().port}`, peers, relay };
}

// A minimal framed client that records what it has received.
function client(url) {
  const ws = new WebSocket(url, [resumeSubprotocol], { origin });
  const state = { ws, data: Buffer.alloc(0), token: null, resumed: null, acks: [], ended: false, waiters: [] };
  ws.on('message', message => {
    const type = message[0];
    if (type === F.SESSION) state.token = message.subarray(1);
    else if (type === F.RESUMED) state.resumed = Number(message.readBigUInt64BE(1));
    else if (type === F.DATA) state.data = Buffer.concat([state.data, message.subarray(1)]);
    else if (type === F.ACK) state.acks.push(Number(message.readBigUInt64BE(1)));
    else if (type === F.END) state.ended = true;
    for (const waiter of state.waiters.splice(0)) waiter();
  });
  state.until = async (check, ms = 3000) => {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for relay');
      await Promise.race([new Promise(resolve => state.waiters.push(resolve)), delay(20)]);
    }
  };
  state.send = (type, payload = Buffer.alloc(0)) => ws.send(Buffer.concat([Buffer.from([type]), payload]));
  state.resume = (token, received) => {
    const message = Buffer.alloc(41);
    message[0] = F.RESUME;
    token.copy(message, 1);
    message.writeBigUInt64BE(BigInt(received), 33);
    ws.send(message);
  };
  return state;
}

async function open(base, path = route) {
  const c = client(base + path);
  await once(c.ws, 'open');
  assert.equal(c.ws.protocol, resumeSubprotocol);
  c.send(F.OPEN);
  await c.until(() => c.token);
  return c;
}

const waitFor = async (check, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await delay(10);
  }
};

test('a dropped browser resumes and receives bytes sent while it was away', { timeout: 8000 }, async t => {
  const { base, peers, relay } = await setup(t);
  const first = await open(base);
  first.send(F.DATA, Buffer.from('hello'));
  await waitFor(() => peers[0]?.data.length === 5);
  await first.until(() => first.acks.includes(5));
  peers[0].socket.write('before');
  await first.until(() => first.data.length === 6);
  first.ws.terminate();
  await waitFor(() => relay.stats().detached === 1);
  peers[0].socket.write('-away');
  await delay(50);
  assert.equal(peers[0].closed, false, 'upstream stays open while the browser is away');

  const second = client(base + route);
  await once(second.ws, 'open');
  second.resume(first.token, first.data.length);
  await second.until(() => second.resumed !== null && second.data.length === 5);
  assert.equal(second.resumed, 5);
  assert.equal(second.data.toString(), '-away');
  assert.equal(relay.stats().detached, 0);
  second.send(F.DATA, Buffer.from('!'));
  await waitFor(() => peers[0].data.toString() === 'hello!');
  assert.equal(peers.length, 1, 'no second upstream connection');
});

test('unacknowledged bytes are replayed from the offset the browser reports', { timeout: 8000 }, async t => {
  const { base, peers } = await setup(t);
  const first = await open(base);
  await waitFor(() => peers[0]);
  peers[0].socket.write('abcdef');
  await first.until(() => first.data.length === 6);
  first.ws.terminate();
  // Pretend only "abc" reached the page before the drop.
  const second = client(base + route);
  await once(second.ws, 'open');
  second.resume(first.token, 3);
  await second.until(() => second.data.length === 3);
  assert.equal(second.data.toString(), 'def');
});

test('unknown tokens, foreign routes and unavailable offsets are rejected', { timeout: 8000 }, async t => {
  const { base } = await setup(t);
  const first = await open(base);
  first.ws.terminate();
  for (const [path, token, received] of [[route, Buffer.alloc(32, 7), 0], ['/other.test/15000', first.token, 0], [route, first.token, 99]]) {
    const attempt = client(base + path);
    await once(attempt.ws, 'open');
    attempt.resume(token, received);
    const [code] = await once(attempt.ws, 'close');
    assert.equal(code, resumeRejected);
  }
  // The rejected offset ended the session too.
  const late = client(base + route);
  await once(late.ws, 'open');
  late.resume(first.token, 0);
  const [code] = await once(late.ws, 'close');
  assert.equal(code, resumeRejected);
});

test('the grace period expires, closing upstream and releasing the lobby slot', { timeout: 8000 }, async t => {
  const { base, peers, relay } = await setup(t, { resume: { graceSeconds: 0.2 }, lobby: 1 });
  const capacity = async () => (await fetch(base.replace('ws:', 'http:') + '/internal/lobby-capacity')).json();
  const first = await open(base, '/127.0.0.1/15000');
  await waitFor(() => peers[0]);
  assert.deepEqual(await capacity(), { used: 1, limit: 1 });
  first.ws.terminate();
  await waitFor(() => relay.stats().detached === 1);
  assert.deepEqual(await capacity(), { used: 1, limit: 1 }, 'a held session keeps its slot');
  await waitFor(() => peers[0].closed);
  assert.deepEqual(await capacity(), { used: 0, limit: 1 });
  assert.deepEqual(relay.stats(), { resumable: 0, detached: 0 });
});

test('upstream closing while detached delivers the remainder, then END', { timeout: 8000 }, async t => {
  const { base, peers } = await setup(t);
  const first = await open(base);
  await waitFor(() => peers[0]);
  first.ws.terminate();
  await delay(50);
  peers[0].socket.end('goodbye');
  await delay(50);
  const second = client(base + route);
  await once(second.ws, 'open');
  second.resume(first.token, 0);
  const [code] = await once(second.ws, 'close');
  assert.equal(code, 1000);
  assert.equal(second.data.toString(), 'goodbye');
  assert.equal(second.ended, true);
});

test('BYE closes the upstream connection immediately', { timeout: 8000 }, async t => {
  const { base, peers, relay } = await setup(t);
  const first = await open(base);
  await waitFor(() => peers[0]);
  first.send(F.BYE);
  await waitFor(() => peers[0].closed);
  assert.deepEqual(relay.stats(), { resumable: 0, detached: 0 });
});

test('PING is answered and malformed frames end the session', { timeout: 8000 }, async t => {
  const { base, peers } = await setup(t);
  const first = await open(base);
  const pong = once(first.ws, 'message');
  first.send(F.PING);
  assert.equal((await pong)[0][0], F.PONG);
  first.send(99);
  const [code] = await once(first.ws, 'close');
  assert.equal(code, 1002);
  await waitFor(() => peers[0].closed);
});

test('a full lobby refuses a resumable browser with the stock reply and END', { timeout: 8000 }, async t => {
  const { base } = await setup(t, { lobby: 1 });
  await open(base, '/127.0.0.1/15000');
  const second = await open(base, '/127.0.0.1/15000');
  second.send(F.DATA, Buffer.alloc(4));
  await second.until(() => second.ended);
  assert.equal(second.data.readUInt32BE(0), 0);
  assert.ok(second.data.length > 8);
});

test('browsers without the subprotocol keep the plain binary tunnel', { timeout: 8000 }, async t => {
  const { base } = await setup(t);
  const plain = new WebSocket(base + route, { origin });
  await once(plain, 'open');
  assert.equal(plain.protocol, '');
  const placeholder = new WebSocket(base + route, ['wesnoth-tunnel'], { origin });
  await once(placeholder, 'open');
  assert.equal(placeholder.protocol, 'wesnoth-tunnel');
  placeholder.close();
  plain.send(Buffer.from([1, 2, 3]));
  await delay(20);
  // The test upstream records rather than echoes, so only confirm the tunnel stays open.
  assert.equal(plain.readyState, WebSocket.OPEN);
  plain.close();
});
