// Runs the page's WesnothRelaySocket (extracted from index.html) against the real relay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { runInNewContext } from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { createRelay } from './relay.mjs';

const origin = 'http://127.0.0.1:8040';
const page = process.env.WESNOTH_INDEX_HTML ?? new URL('../../utils/dockerbuilds/emscripten/index.html', import.meta.url);
const source = readFileSync(page, 'utf8').match(/<script id="wesnoth-relay-socket">([\s\S]*?)<\/script>/)?.[1];

function loadRelaySocket() {
  const context = { setTimeout, clearTimeout, setInterval, clearInterval, DataView, Uint8Array, BigInt, Number, Math, Error, Boolean };
  context.globalThis = context;
  runInNewContext(source, context);
  return context.WesnothRelaySocket;
}

// Browser stand-ins: page visibility and connectivity events, and a socket we can break.
function browser() {
  const doc = new EventTarget(); doc.hidden = false;
  const win = new EventTarget();
  const nav = { onLine: true };
  const sockets = [];
  class TestSocket extends WebSocket {
    constructor(url, protocols) {
      super(url, protocols, { origin });
      this.blackhole = false;
      sockets.push(this);
    }
    send(data) { if (!this.blackhole) super.send(data); }
  }
  const show = () => { doc.hidden = false; doc.dispatchEvent(new Event('visibilitychange')); };
  const hide = () => { doc.hidden = true; doc.dispatchEvent(new Event('visibilitychange')); };
  return { doc, win, nav, sockets, show, hide, options: { WebSocket: TestSocket, document: doc, window: win, navigator: nav } };
}

async function waitFor(check, ms = 4000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await delay(10);
  }
}

async function setup(t, resume) {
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
  const relay = createRelay({ origin, resume, routes: [{ name: 'game.test', port: 15000, connectHost: '127.0.0.1', connectPort: upstream.address().port }] });
  const server = relay.listen(0);
  await once(server, 'listening');
  t.after(() => relay.close());
  return { url: `ws://127.0.0.1:${server.address().port}/game.test/15000`, peers, relay };
}

function track(socket) {
  const log = { opened: 0, closed: null, errors: 0, data: Buffer.alloc(0) };
  socket.onopen = () => { log.opened++; };
  socket.onmessage = e => { log.data = Buffer.concat([log.data, Buffer.from(new Uint8Array(e.data))]); };
  socket.onerror = () => { log.errors++; };
  socket.onclose = e => { log.closed = e; };
  return log;
}

test('index.html contains the relay socket', () => assert.ok(source, `No wesnoth-relay-socket script in ${page}`));

test('a suspended page resumes on return without the engine seeing a disconnect', { timeout: 10000 }, async t => {
  const RelaySocket = loadRelaySocket();
  const { url, peers, relay } = await setup(t);
  const b = browser();
  const socket = new RelaySocket(url, b.options);
  const log = track(socket);
  t.after(() => socket.close());
  await waitFor(() => log.opened === 1 && peers[0]);
  assert.equal(socket.resumable, true);
  socket.send(new Uint8Array([1, 2, 3]));
  await waitFor(() => peers[0].data.length === 3);
  peers[0].socket.write('turn 1;');
  await waitFor(() => log.data.length === 7);

  // iOS freezes the page and kills its socket.
  b.hide();
  b.sockets[0].terminate();
  await waitFor(() => relay.stats().detached === 1);
  peers[0].socket.write('turn 2;');
  socket.send(new Uint8Array([4, 5]));
  await delay(100);
  assert.equal(b.sockets.length, 1, 'no reconnect while hidden');

  b.show();
  await waitFor(() => log.data.toString() === 'turn 1;turn 2;' && peers[0].data.length === 5);
  assert.deepEqual([...peers[0].data], [1, 2, 3, 4, 5]);
  assert.equal(log.closed, null);
  assert.equal(log.errors, 0);
  assert.equal(log.opened, 1);
  assert.equal(socket.reconnects, 1);
  assert.equal(peers.length, 1);
  socket.close(1000);
  await waitFor(() => peers[0].closed);
});

test('an apparently open socket that stopped answering is replaced', { timeout: 10000 }, async t => {
  const RelaySocket = loadRelaySocket();
  const { url, peers } = await setup(t);
  const b = browser();
  const socket = new RelaySocket(url, { ...b.options, pongMs: 150 });
  const log = track(socket);
  t.after(() => socket.close());
  await waitFor(() => log.opened === 1 && peers[0]);
  b.sockets[0].blackhole = true; // Messages vanish, as on a stale mobile connection.
  socket.send(new Uint8Array([9]));
  b.win.dispatchEvent(new Event('pageshow'));
  await waitFor(() => b.sockets.length === 2 && socket.reconnects === 1);
  await waitFor(() => peers[0].data.length === 1);
  assert.equal(log.closed, null);
});

test('reconnecting retries while the relay is unreachable and waits for the network', { timeout: 10000 }, async t => {
  const RelaySocket = loadRelaySocket();
  const { url, peers } = await setup(t);
  const b = browser();
  const socket = new RelaySocket(url, b.options);
  const log = track(socket);
  t.after(() => socket.close());
  await waitFor(() => log.opened === 1 && peers[0]);
  b.nav.onLine = false;
  b.sockets[0].terminate();
  await delay(100);
  assert.equal(b.sockets.length, 1, 'no attempts while offline');
  b.nav.onLine = true;
  b.win.dispatchEvent(new Event('online'));
  await waitFor(() => socket.reconnects === 1);
  assert.equal(log.closed, null);
});

test('an expired session reports a normal disconnect to the engine', { timeout: 10000 }, async t => {
  const RelaySocket = loadRelaySocket();
  const { url, peers } = await setup(t, { graceSeconds: 0.1 });
  const b = browser();
  const socket = new RelaySocket(url, b.options);
  const log = track(socket);
  t.after(() => socket.close());
  await waitFor(() => log.opened === 1 && peers[0]);
  b.hide();
  b.sockets[0].terminate();
  await waitFor(() => peers[0].closed);
  b.show();
  await waitFor(() => log.closed);
  assert.equal(log.errors, 1);
  assert.equal(socket.readyState, 3);
});

test('the client gives up after its own grace period', { timeout: 10000 }, async t => {
  const RelaySocket = loadRelaySocket();
  const { url, peers } = await setup(t);
  const b = browser();
  const socket = new RelaySocket(url, { ...b.options, graceMs: 100 });
  const log = track(socket);
  t.after(() => socket.close());
  await waitFor(() => log.opened === 1 && peers[0]);
  b.hide();
  b.sockets[0].terminate();
  await waitFor(() => log.closed);
  assert.equal(log.errors, 1);
});

test('the upstream closing ends the socket without a resume attempt', { timeout: 10000 }, async t => {
  const RelaySocket = loadRelaySocket();
  const { url, peers } = await setup(t);
  const b = browser();
  const socket = new RelaySocket(url, b.options);
  const log = track(socket);
  t.after(() => socket.close());
  await waitFor(() => log.opened === 1 && peers[0]);
  peers[0].socket.end('bye');
  await waitFor(() => log.closed);
  assert.equal(log.data.toString(), 'bye');
  assert.equal(log.errors, 0);
  assert.equal(b.sockets.length, 1);
});

test('a relay without the subprotocol gets the plain tunnel', { timeout: 10000 }, async t => {
  const RelaySocket = loadRelaySocket();
  // ws's default subprotocol choice is the first offer, as in relays before resumption.
  const legacy = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(legacy, 'listening');
  t.after(() => new Promise(resolve => legacy.close(resolve)));
  legacy.on('connection', ws => ws.on('message', data => ws.send(data)));
  const b = browser();
  const socket = new RelaySocket(`ws://127.0.0.1:${legacy.address().port}/game.test/15000`, b.options);
  const log = track(socket);
  t.after(() => socket.close());
  await waitFor(() => log.opened === 1);
  assert.equal(socket.resumable, false);
  assert.equal(b.sockets[0].protocol, 'wesnoth-tunnel');
  socket.send(new Uint8Array([7, 8]));
  await waitFor(() => log.data.length === 2);
  assert.deepEqual([...log.data], [7, 8]);
  socket.close(1000);
  await waitFor(() => log.closed);
});

test('a refused connection reports an error and close like a WebSocket', { timeout: 10000 }, async t => {
  const RelaySocket = loadRelaySocket();
  const { url } = await setup(t);
  const b = browser();
  const socket = new RelaySocket(url.replace('game.test', 'unknown.test'), b.options);
  const log = track(socket);
  t.after(() => socket.close());
  await waitFor(() => log.closed);
  assert.equal(log.opened, 0);
  assert.equal(log.errors, 1);
});
