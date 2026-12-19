import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { WebSocket } from 'ws';
import { createRelay } from './relay.mjs';

const origin = 'http://127.0.0.1:8040';

async function setup(t, tls) {
  const upstream = createServer(socket => socket.pipe(socket));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const relay = createRelay({ origin, tls, routes: [{ name: 'game.test', port: 15000, connectHost: '127.0.0.1', connectPort: upstream.address().port }] });
  const server = relay.listen(0);
  await once(server, 'listening');
  assert.equal(server.address().address, '127.0.0.1');
  t.after(() => relay.close());
  return `${tls ? 'wss' : 'ws'}://127.0.0.1:${server.address().port}`;
}

async function expectDenied(url, options, status) {
  const client = new WebSocket(url, options);
  const [err] = await once(client, 'error');
  assert.match(err.message, new RegExp(`server response: ${status}`));
}

test('fork-compatible binary path accepts only the configured name, port and origin', { timeout: 5000 }, async t => {
  const base = await setup(t);
  for (const [path, suppliedOrigin, status] of [
    ['/game.test/15000', undefined, 403], ['/game.test/15000', 'https://unrelated.test', 403],
    ['/other.test/15000', origin, 404], ['/game.test/15001', origin, 404], ['/game.test/15000?other', origin, 404],
  ]) await expectDenied(base + path, { origin: suppliedOrigin }, status);
  const client = new WebSocket(base + '/game.test/15000', { origin });
  await once(client, 'open');
  const frame = Buffer.from([0, 1, 127, 128, 255]);
  const reply = once(client, 'message');
  client.send(frame);
  assert.deepEqual(await reply, [frame, true]);
  const close = once(client, 'close');
  client.send('not a binary game frame');
  const [code] = await close;
  assert.equal(code, 1003);
});

test('WSS accepts a trusted certificate and transports arbitrary binary bytes', { timeout: 8000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wesnoth-relay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyfile = join(dir, 'key.pem'); const certfile = join(dir, 'cert.pem');
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyfile,'-out',certfile,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const cert = readFileSync(certfile);
  const base = await setup(t, { key: readFileSync(keyfile), cert });
  const url = base + '/game.test/15000';
  const untrusted = new WebSocket(url, { origin });
  const [error] = await once(untrusted, 'error');
  assert.ok(error.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || error.code === 'SELF_SIGNED_CERT_IN_CHAIN');
  const client = new WebSocket(url, { ca: cert, origin });
  await once(client, 'open');
  const bytes = Buffer.alloc(65536, 0xfa);
  const response = new Promise(resolve => {
    const chunks = [];
    let length = 0;
    client.on('message', data => {
      chunks.push(data);
      length += data.length;
      if (length >= bytes.length) resolve(Buffer.concat(chunks));
    });
  });
  client.send(bytes);
  const received = await response;
  assert.deepEqual(received, bytes);
  const close = once(client, 'close'); client.close(); await close;
});

test('local multiplayer capacity reserves seats, returns a stock error and releases seats on disconnect', { timeout: 10000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'wesnoth-lobby-'));
  const config = join(directory, 'wesnothd.cfg');
  writeFileSync(config, '# Stock lobby setting\nconnections_allowed=2\n');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let connections = 0;
  const stock = createServer(socket => { connections++; socket.pipe(socket); });
  stock.listen(0, '127.0.0.1');
  await once(stock, 'listening');
  const local = { name: '127.0.0.1', port: 15000, connectPort: stock.address().port, lobbyCapacityFile: config };
  const addon = { name: 'addon.test', port: 15018, connectHost: '127.0.0.1', connectPort: stock.address().port };
  const relay = createRelay({ origin, routes: [local, addon] });
  const server = relay.listen(0);
  await once(server, 'listening');
  const base = `127.0.0.1:${server.address().port}`;
  const statusUrl = `http://${base}/internal/lobby-capacity`;
  const clients = new Set();
  t.after(async () => {
    for (const client of clients) client.terminate();
    await relay.close();
    await new Promise(resolve => stock.close(resolve));
  });
  const open = async (route = '/127.0.0.1/15000') => {
    const ws = new WebSocket(`ws://${base}${route}`, { origin }); clients.add(ws);
    await once(ws, 'open'); return ws;
  };
  const status = async () => {
    const res = await fetch(statusUrl);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return res.json();
  };
  assert.deepEqual(await status(), { used: 0, limit: 2 });
  assert.equal((await fetch(statusUrl, { method: 'POST' })).status, 405);
  const [first] = await Promise.all([open(), open()]);
  const addonClient = await open('/addon.test/15018');
  const echoed = once(addonClient, 'message'); addonClient.send(Buffer.from([52])); await echoed;
  assert.deepEqual(await status(), { used: 2, limit: 2 });
  const refused = await Promise.all([open(), open()]);
  for (const [version, ws] of refused.entries()) {
    const result = once(ws, 'message');
    ws.send(Buffer.alloc(2)); ws.send(Buffer.from([0, version]));
    const [bytes] = await result;
    assert.equal(bytes.readUInt32BE(0), version ? 0xffffffff : 0);
    assert.equal(bytes.readUInt32BE(4), bytes.length - 8);
    assert.match(gunzipSync(bytes.subarray(8)).toString(), /\[error\]\nmessage="Server is at 100% capacity \[2\/2 slots\]\./);
    assert.equal(ws.readyState, WebSocket.OPEN);
  }
  assert.equal(connections, 3);
  assert.deepEqual(await status(), { used: 2, limit: 2 });
  const closed = once(first, 'close'); first.close(); await closed;
  assert.deepEqual(await status(), { used: 1, limit: 2 });
  const next = await open(); const nextEcho = once(next, 'message'); next.send(Buffer.from([18])); await nextEcho;
  assert.deepEqual(await status(), { used: 2, limit: 2 });
  assert.equal(connections, 4);
});

test('only the private gateway socket carries peer addresses to the local lobby', { timeout: 5000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peer-'));
  const gatewaySocket = join(dir, 'gateway');
  const backendSocket = join(dir, 'stock');
  const backend = createServer(socket => socket.pipe(socket));
  backend.listen(backendSocket);
  await once(backend, 'listening');
  const relay = createRelay({ origin, routes: [{ name: '127.0.0.1', port: 15000 }], lobbyPeer: { gatewaySocket, backendSocket } });
  const server = relay.listen(0);
  await once(server, 'listening');
  t.after(async () => {
    await relay.close();
    await new Promise(resolve => backend.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const route = '/127.0.0.1/15000';
  const privateUrl = `ws+unix://${gatewaySocket}:${route}`;
  const headers = { 'X-Wesnoth-Peer': '192.0.2.43', 'X-Wesnoth-Port': '54321' };
  await expectDenied(`ws://127.0.0.1:${server.address().port}${route}`, { origin, headers }, 403);
  await expectDenied(privateUrl, { origin }, 400);
  for (const [address, family, destination] of [['192.0.2.43', 4, '127.0.0.1'], ['2001:db8::43', 6, '::1']]) {
    const client = new WebSocket(privateUrl, { origin, headers: { ...headers, 'X-Wesnoth-Peer': address } });
    const expected = Buffer.concat([Buffer.from(`PROXY TCP${family} ${address} ${destination} 54321 15000\r\n`), Buffer.alloc(4)]);
    const chunks = [];
    let size = 0;
    const received = new Promise(resolve => client.on('message', data => {
      chunks.push(data);
      size += data.length;
      if (size >= expected.length) resolve(Buffer.concat(chunks));
    }));
    await once(client, 'open');
    client.send(Buffer.alloc(4));
    assert.deepEqual(await received, expected);
    const closed = once(client, 'close');
    client.close();
    await closed;
  }
});
