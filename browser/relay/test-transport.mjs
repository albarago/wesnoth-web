import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { TLSSocket, createSecureContext } from 'node:tls';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createWebSocketStream, WebSocket } from 'ws';
import { createRelay } from './relay.mjs';

const origin = 'http://127.0.0.1:8040';
const here = fileURLToPath(new URL('.', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'wesnoth-transport-'));
const ca = join(dir, 'cert.pem');
const key = join(dir, 'key.pem');
const publicTrust = join(here, '../../data/certificates/cacert.pem');
let context;

before(() => {
  const prefix = process.env.OPENSSL_PREFIX || (process.platform === 'darwin' && execFileSync('brew', ['--prefix', 'openssl'], { encoding: 'utf8' }).trim());
  const flags = prefix ? [`-I${prefix}/include`, `-L${prefix}/lib`] : [];
  execFileSync(process.env.CXX || 'c++', ['-std=c++17', '-Wall', '-Wextra', ...flags, '-I' + join(here, '../../src'), join(here, 'transport-probe.cpp'), '-lssl', '-lcrypto', '-o', join(dir, 'probe')]);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', ca, '-days', '1', '-subj', '/CN=game.test', '-addext', 'subjectAltName=DNS:game.test'], { stdio: 'ignore' });
  context = createSecureContext({ cert: readFileSync(ca), key: readFileSync(key) });
});
after(() => rmSync(dir, { recursive: true, force: true }));

function readBytes(stream) {
  const iterator = stream[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  return async size => {
    while (buffer.length < size) {
      const next = await iterator.next();
      if (next.done) throw new Error('Fixture connection closed');
      buffer = Buffer.concat([buffer, next.value]);
    }
    const bytes = buffer.subarray(0, size);
    buffer = buffer.subarray(size);
    return bytes;
  };
}

async function startProbe(t, host, trust = ca, options = {}) {
  const rawBytes = [];
  let upstreamPort = options.stockPort;
  let upstream;
  if (!upstreamPort) {
    upstream = createServer(socket => {
      socket.on('error', () => {});
      socket.once('data', bytes => {
        assert.equal(bytes.readUInt32BE(), 1);
        socket.write(Buffer.alloc(4, options.decline ? 0xff : 0));
        if (options.decline) return;
        const secure = new TLSSocket(socket, { secureContext: context, isServer: true });
        secure.on('error', () => {});
        secure.pipe(secure);
      });
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    upstreamPort = upstream.address().port;
  }
  const relay = createRelay({ origin, routes: [{ name: host, port: 15000, connectHost: '127.0.0.1', connectPort: upstreamPort }] });
  const server = relay.listen(0);
  await once(server, 'listening');
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/${host}/15000`, { origin });
  await once(ws, 'open');
  const wire = createWebSocketStream(ws);
  const child = spawn(join(dir, 'probe'), [host, trust], { stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  child.stdout.on('data', bytes => rawBytes.push(bytes));
  wire.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stdout.pipe(wire, { end: false });
  wire.pipe(child.stdin);
  const exit = once(child, 'exit');
  child.on('exit', code => { if (code && !options.decline) t.diagnostic(stderr.trim()); });
  t.after(async () => {
    child.kill();
    ws.terminate();
    await Promise.all([exit, relay.close()]);
    if (upstream) await new Promise(resolve => upstream.close(resolve));
  });
  return { read: readBytes(child.stdio[3]), send: bytes => child.stdio[4].write(bytes), rawBytes, exit, error: () => stderr };
}

test('verified upstream TLS survives the binary relay and keeps the application bytes private', { timeout: 8000 }, async t => {
  const probe = await startProbe(t, 'game.test');
  assert.deepEqual(await probe.read(1), Buffer.from([1]));
  const payload = Buffer.from('private game test data '.repeat(3000));
  probe.send(payload);
  assert.deepEqual(await probe.read(payload.length), payload);
  assert.equal(Buffer.concat(probe.rawBytes).includes(Buffer.from('private game test data')), false);
});

for (const [label, host, trust, options, error] of [
  ['wrong certificate hostname', 'other.test', ca, {}, 'TLS peer verification failed'],
  ['untrusted certificate', 'game.test', publicTrust, {}, 'TLS peer verification failed'],
  ['server refusing TLS', 'game.test', ca, { decline: true }, 'Server declined upstream TLS'],
]) test(`client rejects ${label}`, { timeout: 8000 }, async t => {
  const probe = await startProbe(t, host, trust, options);
  assert.equal((await probe.exit)[0], 1);
  assert.match(probe.error(), new RegExp(error));
});

for (const [host, trust, port, encrypted] of [
  ['127.0.0.1', publicTrust, process.env.STOCK_PORT, false],
  ['game.test', process.env.STOCK_TLS_CA, process.env.STOCK_TLS_PORT, true],
]) test(`stock 1.18.8 guest reaches the lobby via ${encrypted ? 'verified upstream TLS' : 'loopback'}`, { skip: !port, timeout: 10000 }, async t => {
  const probe = await startProbe(t, host, trust, { stockPort: Number(port) });
  assert.deepEqual(await probe.read(1), Buffer.from([Number(encrypted)]));
  async function receive() {
    const length = (await probe.read(4)).readUInt32BE();
    assert.ok(length < 1024 * 1024);
    return gunzipSync(await probe.read(length)).toString();
  }
  function send(wml) {
    const body = gzipSync(wml);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    probe.send(Buffer.concat([length, body]));
  }
  assert.match(await receive(), /\[version\]/);
  send('[version]\nclient_source="WebTransportTest"\nversion="1.18.8"\n[/version]\n');
  assert.match(await receive(), /\[mustlogin\]/);
  send(`[login]\nusername="WebTest${process.pid}"\n[/login]\n`);
  assert.match(await receive(), /\[join_lobby\]/);
  assert.match(await receive(), /\[gamelist\]/);
});
