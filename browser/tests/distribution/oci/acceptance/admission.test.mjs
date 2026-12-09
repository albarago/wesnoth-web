import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { createAdmission, configFromEnv } from '../admission.mjs';

const RELEASE = 'wesnoth-web-1.2.3-abcdef123456';
const ORIGIN = 'https://play.example.test';
const SESSION_LINK = '</maintenance/session>; rel="wesnoth-session"';

function fixture() {
  // Short /tmp path keeps the Unix socket under the macOS sun_path limit.
  const dir = fs.mkdtempSync('/tmp/wadm-');
  const site = path.join(dir, 'releases', RELEASE, 'site');
  fs.mkdirSync(site, { recursive: true });
  fs.writeFileSync(path.join(site, 'index.html'), '<!doctype html><title>game</title>');
  fs.symlinkSync(path.join(dir, 'releases', RELEASE), path.join(dir, 'current'));
  fs.writeFileSync(path.join(dir, 'maintenance.html'), '<!doctype html><title>maintenance</title>');
  fs.mkdirSync(path.join(dir, 'state'), { mode: 0o700 });
  fs.mkdirSync(path.join(dir, 'update'), { mode: 0o700 });
  return {
    dir,
    marker: path.join(dir, 'state', 'closed'),
    externalMarker: path.join(dir, 'update', 'closed'),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function relayFixture(mode = 'echo') {
  const requests = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    let upgraded = false;
    socket.on('data', (chunk) => {
      if (upgraded) return socket.write(chunk);
      buffer += chunk.toString('latin1');
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      if (buffer.startsWith('GET /internal/lobby-capacity ')) {
        const body = JSON.stringify(mode === 'bad-capacity' ? { used: 151, limit: 150 } : { used: 7, limit: 150 });
        return socket.end(`HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      }
      requests.push(buffer.slice(0, end));
      upgraded = true;
      if (mode === 'echo') {
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        if (buffer.length > end + 4) socket.write(buffer.slice(end + 4), 'latin1');
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    requests,
    sockets,
    close: () => { for (const s of sockets) s.destroy(); return new Promise((r) => server.close(r)); },
  })));
}

async function start(t, options = {}) {
  const fx = fixture();
  const relay = await relayFixture(options.relayMode);
  if (options.before) options.before(fx); // Markers must exist before construction.
  const gateway = createAdmission({
    port: 0,
    current: path.join(fx.dir, 'current'),
    maintenancePage: path.join(fx.dir, 'maintenance.html'),
    controlSocket: path.join(fx.dir, 'c.sock'),
    marker: fx.marker,
    progressFile: path.join(fx.dir, 'update', 'progress.json'),
    externalMarker: fx.externalMarker,
    relayPort: relay.port,
    heartbeatMs: 50,
    retryAfter: 30,
    graceMs: 0, // Instant closure unless a test opts into the reconnect grace.
    connectTimeoutMs: 1000,
    handshakeTimeoutMs: 1000,
    ...options.gateway,
  });
  const { port } = await gateway.start();
  t.after(async () => { await gateway.close(); await relay.close(); fx.cleanup(); });
  return { fx, relay, gateway, port };
}

function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function admin(socketPath, method, p, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path: p, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const status = async (port) => JSON.parse((await request(port, { path: '/maintenance/status' })).body);

test('a release switch keeps a connected lease and pairs each shell with its own asset prefix', async (t) => {
  const { fx, gateway, port } = await start(t);
  const next = 'wesnoth-web-1.2.3-aaaaaaaaaaaa';
  for (const release of [RELEASE, next]) {
    const site = path.join(fx.dir, 'releases', release, 'site');
    const assets = path.join(site, `assets-${release.slice(-12)}`);
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, 'wesnoth.wasm'), '');
    fs.writeFileSync(path.join(site, 'index.html'), `<head></head><body>${release}</body>`);
  }
  const lease = await openLease(port);
  t.after(() => lease.close());
  await lease.until('event: ready');
  fs.symlinkSync(path.join(fx.dir, 'releases', next), path.join(fx.dir, 'next'));
  gateway.publicServer.once('request', () => {
    fs.renameSync(path.join(fx.dir, 'next'), path.join(fx.dir, 'current'));
  });
  for (const release of [RELEASE, next]) {
    const response = await request(port);
    assert.ok(response.body.includes(`>${release}<`));
    assert.match(response.body, new RegExp(`<base href="/assets-${release.slice(-12)}/">`));
  }
  assert.equal((await status(port)).release, next);
  assert.equal((await status(port)).connectedTabs, 1);
});

async function waitFor(check, message) {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(message);
}

function openLease(port, headers = {}, path = '/maintenance/session') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
      let text = '';
      const waiters = [];
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; for (const w of waiters.splice(0)) w(); });
      const until = (needle) => new Promise((done) => {
        const check = () => (text.includes(needle) ? done(text) : waiters.push(check));
        check();
      });
      res.on('error', () => {});
      resolve({ res, req, until, text: () => text, close: () => req.destroy() });
    });
    req.on('error', (e) => (e.code === 'ECONNRESET' ? undefined : reject(e)));
    req.end();
  });
}

function rawUpgrade(port, p, extraHeaders = '') {
  const socket = typeof port === 'string' ? net.connect(port) : net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  let text = '';
  const waiters = [];
  socket.on('data', (c) => { text += c.toString('latin1'); for (const w of waiters.splice(0)) w(); });
  socket.write(`GET ${p} HTTP/1.1\r\nHost: play.example.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extraHeaders}\r\n`);
  const until = (needle) => new Promise((done) => {
    const check = () => (text.includes(needle) ? done(text) : waiters.push(check));
    check();
  });
  const closed = new Promise((r) => socket.once('close', r));
  return { socket, until, closed, text: () => text };
}

test('serves the active title page with caching headers and validates methods, paths and bodies', async (t) => {
  const { port } = await start(t);
  const page = await request(port);
  assert.equal(page.status, 200);
  assert.ok(page.body.startsWith('<!doctype html><title>game</title>'));
  assert.match(page.body, /wesnoth-maintenance-notice/);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.headers['cache-control'], 'private, no-cache');
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['cross-origin-embedder-policy'], 'require-corp');
  assert.match(page.headers.etag, /^W\/"/);
  assert.equal(page.headers.link, SESSION_LINK);
  const again = await request(port, { path: '/index.html', headers: { 'If-None-Match': page.headers.etag } });
  assert.equal(again.status, 304);
  assert.equal(again.body, '');
  assert.equal(again.headers.link, SESSION_LINK);
  const head = await request(port, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.link, SESSION_LINK);
  assert.equal(head.headers['content-length'], String(Buffer.byteLength(page.body)));
  assert.equal(head.body, '');
  assert.equal((await request(port, { method: 'POST' })).status, 405);
  assert.equal((await request(port, { method: 'DELETE', path: '/maintenance/status' })).status, 405);
  assert.equal((await request(port, { method: 'HEAD', path: '/maintenance/session' })).status, 405);
  assert.equal((await request(port, { method: 'GET', path: '/', headers: { 'Content-Length': '2' }, body: 'xx' })).status, 413);
  assert.equal((await request(port, { path: '/wesnoth.wasm' })).status, 404);
  assert.equal((await request(port, { path: '/close-if-idle', method: 'POST' })).status, 404); // No control endpoints on HTTP
  assert.equal((await request(port, { path: `/${'a'.repeat(2000)}` })).status, 414);
  assert.equal((await request(port, { path: '/relay/127.0.0.1/15000' })).status, 426);
});

test('an operator notice holds new page loads and keeps existing tabs and relays alive', async t => {
  const {port,gateway,fx} = await start(t);
  const sock = gateway.config.controlSocket;
  const lease = await openLease(port);
  const ws = rawUpgrade(port, '/relay/127.0.0.1/15000', `Origin: ${ORIGIN}\r\n`);
  t.after(() => { lease.req.destroy(); ws.socket.destroy(); });
  assert.match(await ws.until('\r\n\r\n'), /^HTTP\/1\.1 101 /);
  assert.equal((await request(port, {path:'/announce',method:'POST'})).status,404);
  const scheduled = await admin(sock,'POST','/announce');
  assert.equal(scheduled.status,200);
  assert.ok(scheduled.json.noticeRemainingMs > 299000);
  const deadline = fs.readFileSync(fx.marker+'.notice','utf8');
  await admin(sock,'POST','/announce');
  assert.equal(fs.readFileSync(fx.marker+'.notice','utf8'),deadline);
  assert.equal((await request(port)).status,503);
  assert.equal((await status(port)).phase,'updating');
  ws.socket.write('still connected');
  await ws.until('still connected');
  const counts = (await admin(sock,'GET','/status')).json;
  assert.equal(counts.tabs,1);
  assert.equal(counts.relays,1);
  lease.req.destroy(); ws.socket.destroy();
  await waitFor(async () => (await status(port)).online === 0,'clients disconnected');
  assert.equal((await admin(sock,'POST','/close-if-idle')).json.reason,'countdown');
  await admin(sock,'POST','/cancel-notice');
  assert.equal((await request(port)).status,200);
  assert.ok(!fs.existsSync(fx.marker+'.notice'));
});

test('public status reports reserved local lobby slots and the published client version and date', async (t) => {
  const { port } = await start(t);
  const res = await request(port, { path: '/maintenance/status' });
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/json');
  assert.equal(res.headers['cache-control'], 'no-store');
  const { clientUpdatedAt, ...rest } = JSON.parse(res.body);
  assert.ok(Number.isFinite(Date.parse(clientUpdatedAt)));
  assert.deepEqual(rest, { phase: 'ready', online: 0, connectedTabs: 0, stableTabs: 0, developmentTabs: 0, release: RELEASE, lobby: { used: 7, limit: 150 }, gameVersion: '1.2.3' });
});

test('invalid capacity data does not hide the release or report an empty lobby', async (t) => {
  const { port } = await start(t, { relayMode: 'bad-capacity' });
  const data = await status(port);
  assert.equal(data.phase, 'ready');
  assert.equal(data.gameVersion, '1.2.3');
  assert.equal(data.lobby, null);
});

test('a tab lease blocks closure, is counted once and is released on disconnect', async (t) => {
  const { port, gateway, fx } = await start(t);
  const sock = gateway.config.controlSocket;
  const lease = await openLease(port);
  assert.equal(lease.res.statusCode, 200);
  assert.equal(lease.res.headers['content-type'], 'text/event-stream; charset=utf-8');
  const ready = await lease.until('event: ready');
  assert.match(ready, new RegExp(`data: \\{"phase":"ready","release":"${RELEASE}"\\}`));
  await lease.until('event: heartbeat');
  assert.equal((await status(port)).online, 1);
  assert.equal((await status(port)).connectedTabs, 1);

  const refused = await admin(sock, 'POST', '/close-if-idle');
  assert.equal(refused.status, 409);
  assert.equal(refused.json.closed, false);
  assert.equal(refused.json.tabs, 1);
  assert.equal(fs.existsSync(fx.marker), false);
  // Still admitting while occupied.
  assert.equal((await request(port)).status, 200);

  lease.close();
  await waitFor(async () => (await status(port)).online === 0, 'lease not released');
  assert.equal((await status(port)).connectedTabs, 0);
  const closed = await admin(sock, 'POST', '/close-if-idle');
  assert.equal(closed.status, 200);
  assert.equal(closed.json.closed, true);
  assert.equal(closed.json.already, false);
  assert.equal(fs.existsSync(fx.marker), true);
});

test('closed phase serves maintenance, refuses leases and relays, keeps status, reopens', async (t) => {
  const { port, gateway, fx, relay } = await start(t);
  const sock = gateway.config.controlSocket;
  assert.equal((await admin(sock, 'POST', '/close-if-idle')).status, 200);
  const repeat = await admin(sock, 'POST', '/close-if-idle');
  assert.equal(repeat.status, 200);
  assert.equal(repeat.json.already, true);

  const page = await request(port);
  assert.equal(page.status, 503);
  assert.equal(page.headers['retry-after'], '30');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.body, '<!doctype html><title>maintenance</title>');
  assert.equal(page.headers.link, undefined);
  const lease = await request(port, { path: '/maintenance/session' });
  assert.equal(lease.status, 503);
  assert.equal(lease.headers['retry-after'], '30');
  assert.deepEqual(JSON.parse(lease.body), { phase: 'updating' });
  const ws = rawUpgrade(port, '/relay/127.0.0.1/15000', `Origin: ${ORIGIN}\r\n`);
  assert.match(await ws.until('\r\n\r\n'), /^HTTP\/1\.1 503 /);
  await ws.closed;
  assert.equal(relay.requests.length, 0);
  const { clientUpdatedAt, ...rest } = await status(port);
  assert.ok(Number.isFinite(Date.parse(clientUpdatedAt)));
  assert.deepEqual(rest, { phase: 'updating', online: 0, connectedTabs: 0, stableTabs: 0, developmentTabs: 0, release: RELEASE, lobby: { used: 7, limit: 150 }, gameVersion: '1.2.3' });

  const opened = await admin(sock, 'POST', '/open');
  assert.equal(opened.status, 200);
  assert.equal(fs.existsSync(fx.marker), false);
  assert.equal((await request(port)).status, 200);
  assert.equal((await admin(sock, 'POST', '/open')).status, 200);
});

test('relay upgrade forwards raw bytes, filters credentials, preserves Origin and counts while connecting', async (t) => {
  const { port, relay, gateway } = await start(t);
  const sock = gateway.config.controlSocket;
  const ws = rawUpgrade(port, '/relay/127.0.0.1/15000',
    `Origin: ${ORIGIN}\r\nAuthorization: Basic c2VjcmV0\r\nCookie: a=b\r\nX-Forwarded-For: 203.0.113.9\r\nUser-Agent: test\r\n`);
  await ws.until('101 Switching Protocols');
  assert.equal(relay.requests.length, 1);
  const forwarded = relay.requests[0];
  assert.match(forwarded, /^GET \/127\.0\.0\.1\/15000 HTTP\/1\.1\r\n/);
  assert.match(forwarded, new RegExp(`\r\nOrigin: ${ORIGIN}`));
  assert.match(forwarded, /\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==/);
  assert.doesNotMatch(forwarded, /authorization|cookie|forwarded|user-agent/i);
  ws.socket.write(Buffer.from([0x82, 0x01, 0x2a]));
  await waitFor(() => ws.text().includes('\x82\x01\x2a'), 'bytes not echoed');
  assert.equal((await status(port)).online, 1);
  assert.equal((await status(port)).connectedTabs, 0);
  const lease = await openLease(port);
  await lease.until('event: ready');
  const playing = await status(port);
  assert.equal(playing.online, 2);
  assert.equal(playing.connectedTabs, 1);
  lease.close();
  assert.equal((await admin(sock, 'POST', '/close-if-idle')).status, 409);
  ws.socket.destroy();
  await waitFor(async () => (await status(port)).online === 0, 'relay not released');
  await waitFor(() => relay.sockets.size === 0, 'upstream not closed');
});

test('local peer metadata is accepted only from the private edge and never sent to other routes', async (t) => {
  const options = { origin: ORIGIN };
  const { port, relay } = await start(t, { gateway: options, before(fx) {
    options.edgeSocket = path.join(fx.dir, 'edge.sock');
    options.lobbyRelaySocket = path.join(fx.dir, 'relay.sock');
  } });
  const headers = `Origin: ${ORIGIN}\r\nX-Wesnoth-Peer: 192.0.2.15\r\nX-Wesnoth-Port: 54321\r\n`;
  const local = '/relay/127.0.0.1/15000';
  for (const [entry, route, supplied, status] of [
    [port, local, headers, 403], [options.edgeSocket, local, `Origin: ${ORIGIN}\r\n`, 400],
    [options.edgeSocket, '/relay/game.test/15000', headers, 400],
  ]) {
    const request = rawUpgrade(entry, route, supplied);
    assert.match(await request.until('\r\n\r\n'), new RegExp(`^HTTP/1.1 ${status} `));
    await request.closed;
  }
  const other = rawUpgrade(port, '/relay/game.test/15000', headers);
  await other.until('101 Switching Protocols');
  assert.equal(relay.requests.length, 1);
  assert.doesNotMatch(relay.requests[0], /x-wesnoth-(peer|port)/i);
  other.socket.destroy();
});

test('a connecting relay socket counts before the upstream answers and releases on timeout', async (t) => {
  const { port, relay, gateway } = await start(t, { relayMode: 'silent', gateway: { handshakeTimeoutMs: 300 } });
  const ws = rawUpgrade(port, '/relay/127.0.0.1/15000', `Origin: ${ORIGIN}\r\n`);
  await waitFor(() => relay.requests.length === 1, 'upstream not reached');
  assert.equal((await status(port)).online, 1);
  assert.equal((await admin(gateway.config.controlSocket, 'POST', '/close-if-idle')).status, 409);
  assert.match(await ws.until('\r\n\r\n'), /^HTTP\/1\.1 504 /);
  await ws.closed;
  await waitFor(async () => (await status(port)).online === 0, 'timed-out relay not released');
});

test('an unreachable relay yields 502 and releases the count', async (t) => {
  const { port } = await start(t, { gateway: { relayPort: 1 } });
  const ws = rawUpgrade(port, '/relay/127.0.0.1/15000', `Origin: ${ORIGIN}\r\n`);
  assert.match(await ws.until('\r\n\r\n'), /^HTTP\/1\.1 502 /);
  await ws.closed;
  await waitFor(async () => (await status(port)).online === 0, 'failed relay not released');
});

test('invalid upgrades are rejected without reaching the relay', async (t) => {
  const { port, relay } = await start(t, { gateway: { origin: ORIGIN } });
  for (const [p, headers, code] of [
    ['/relay/../etc/1', `Origin: ${ORIGIN}\r\n`, 404],
    ['/relay/127.0.0.1/15000?x=1', `Origin: ${ORIGIN}\r\n`, 404],
    ['/other', `Origin: ${ORIGIN}\r\n`, 404],
    ['/relay/127.0.0.1/15000', 'Origin: https://evil.example\r\n', 403],
    ['/relay/127.0.0.1/15000', '', 403],
  ]) {
    const ws = rawUpgrade(port, p, headers);
    assert.match(await ws.until('\r\n\r\n'), new RegExp(`^HTTP/1\\.1 ${code} `), p);
    await ws.closed;
  }
  assert.equal(relay.requests.length, 0);
  assert.equal((await status(port)).online, 0);
});

test('leases from another origin or cross-site fetches are refused', async (t) => {
  const { port } = await start(t, { gateway: { origin: ORIGIN } });
  assert.equal((await request(port, { path: '/maintenance/session', headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await request(port, { path: '/maintenance/session', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const lease = await openLease(port, { Origin: ORIGIN });
  assert.equal(lease.res.statusCode, 200);
  lease.close();
  await waitFor(async () => (await status(port)).online === 0, 'lease not released');
});

test('lease capacity is enforced', async (t) => {
  const { port } = await start(t, { gateway: { maxActive: 1 } });
  const lease = await openLease(port);
  await lease.until('event: ready');
  assert.equal((await request(port, { path: '/maintenance/session' })).status, 503);
  lease.close();
  await waitFor(async () => (await status(port)).online === 0, 'lease not released');
});

test('restart with the gateway marker present starts closed (crash recovery)', async (t) => {
  const { port, gateway } = await start(t, { before: (fx) => fs.writeFileSync(fx.marker, '{}\n') });
  assert.equal((await status(port)).phase, 'updating');
  assert.equal((await request(port)).status, 503);
  assert.equal((await admin(gateway.config.controlSocket, 'GET', '/status')).json.phase, 'closed');
  assert.equal((await admin(gateway.config.controlSocket, 'POST', '/open')).status, 200);
  assert.equal((await status(port)).phase, 'ready');
});

test('the updater marker forces closed and blocks reopening until removed', async (t) => {
  const { port, gateway, fx } = await start(t, { before: (f) => fs.writeFileSync(f.externalMarker, '') });
  const sock = gateway.config.controlSocket;
  assert.equal((await status(port)).phase, 'updating');
  const refused = await admin(sock, 'POST', '/open');
  assert.equal(refused.status, 409);
  assert.equal((await status(port)).phase, 'updating');
  fs.unlinkSync(fx.externalMarker);
  assert.equal((await admin(sock, 'POST', '/open')).status, 200);
  assert.equal((await status(port)).phase, 'ready');
});

test('control socket is owner-only and validates methods, paths and bodies', async (t) => {
  const { gateway } = await start(t);
  const sock = gateway.config.controlSocket;
  const st = fs.lstatSync(sock);
  assert.ok(st.isSocket());
  assert.equal(st.mode & 0o777, 0o600);
  assert.equal(st.uid, process.getuid());
  assert.equal((await admin(sock, 'GET', '/close-if-idle')).status, 405);
  assert.equal((await admin(sock, 'GET', '/open')).status, 405);
  assert.equal((await admin(sock, 'POST', '/status')).status, 405);
  assert.equal((await admin(sock, 'POST', '/nope')).status, 404);
  assert.equal((await admin(sock, 'POST', '/close-if-idle', 'x')).status, 413);
  assert.equal(gateway.state.phase, 'open');
  const detail = await admin(sock, 'GET', '/status');
  assert.deepEqual(detail.json, {
    phase: 'open', active: 0, tabs: 0, relays: 0, release: RELEASE, marker: false, externalMarker: false,
    graceRemainingMs: 0, releasePinning: true,
  });
});

test('refuses a non-loopback public bind', () => {
  assert.throws(() => createAdmission({ host: '0.0.0.0' }), /loopback/);
});

// ---- Defaults, reconnect grace, stream lifetime and WebSocket refusal ----

const closeIfIdle = (gateway) => admin(gateway.config.controlSocket, 'POST', '/close-if-idle');
const grace = async (gateway) => (await admin(gateway.config.controlSocket, 'GET', '/status')).json.graceRemainingMs;

function fakeClock(start = 1000) {
  const clock = { t: start, now: () => clock.t, advance: (ms) => { clock.t += ms; } };
  return clock;
}

test('defaults: Retry-After 15 s and a 90 s reconnect grace, both configurable', () => {
  const defaults = configFromEnv({});
  assert.equal(defaults.retryAfter, 15);
  assert.equal(defaults.graceMs, 90000);
  assert.equal(configFromEnv({ ADMISSION_GRACE_MS: '0' }).graceMs, 0);
  assert.equal(configFromEnv({ ADMISSION_GRACE_MS: '2500' }).graceMs, 2500);
  assert.throws(() => configFromEnv({ ADMISSION_GRACE_MS: '-1' }), /ADMISSION_GRACE_MS/);
  assert.equal(createAdmission({ host: '127.0.0.1' }).config.retryAfter, 15);
});

test('grace from startup refuses closure until it elapses; reopening starts a new window', async (t) => {
  const clock = fakeClock();
  const { gateway, fx } = await start(t, { gateway: { graceMs: 90000, now: clock.now } });
  let r = await closeIfIdle(gateway);
  assert.equal(r.status, 409);
  assert.equal(r.json.reason, 'grace');
  assert.equal(r.json.closed, false);
  assert.equal(r.json.graceRemainingMs, 90000);
  assert.equal(fs.existsSync(fx.marker), false);
  clock.advance(89999);
  r = await closeIfIdle(gateway);
  assert.equal(r.status, 409);
  assert.equal(r.json.graceRemainingMs, 1);
  clock.advance(1);
  r = await closeIfIdle(gateway);
  assert.equal(r.status, 200);
  assert.equal(r.json.closed, true);
  assert.equal(fs.existsSync(fx.marker), true);

  clock.advance(500000);
  assert.equal((await admin(gateway.config.controlSocket, 'POST', '/open')).status, 200);
  assert.equal(await grace(gateway), 90000);
  assert.equal((await closeIfIdle(gateway)).json.reason, 'grace');
});

test('a restarted gateway grants a fresh grace even though no lease survived the restart', async (t) => {
  const clock = fakeClock();
  const first = await start(t, { gateway: { graceMs: 1000, now: clock.now } });
  clock.advance(1000);
  const lease = await openLease(first.port);
  await lease.until('event: ready');
  assert.equal((await closeIfIdle(first.gateway)).json.reason, 'active');
  clock.advance(60000);
  await first.gateway.close(); // Crash/restart: the tab loses its stream and will reconnect.

  const second = createAdmission({ ...first.gateway.config, now: clock.now });
  const { port } = await second.start();
  t.after(() => second.close());
  assert.equal((await status(port)).online, 0);
  let r = await closeIfIdle(second);
  assert.equal(r.status, 409);
  assert.equal(r.json.reason, 'grace');
  assert.equal(r.json.graceRemainingMs, 1000);
  const back = await openLease(port); // The tab reconnects within the grace.
  await back.until('event: ready');
  assert.equal((await closeIfIdle(second)).json.reason, 'active');
  back.close();
  await waitFor(async () => (await status(port)).online === 0, 'lease not released');
  clock.advance(1000);
  assert.equal((await closeIfIdle(second)).status, 200);
});

test('a lease or relay disconnect restarts the grace; time spent active does not count', async (t) => {
  const clock = fakeClock();
  const { port, gateway } = await start(t, { gateway: { graceMs: 1000, now: clock.now } });
  clock.advance(1000);
  assert.equal(await grace(gateway), 0);

  const lease = await openLease(port);
  await lease.until('event: ready');
  clock.advance(5000); // Far beyond the grace while still connected.
  assert.equal((await closeIfIdle(gateway)).json.reason, 'active');
  lease.close();
  await waitFor(async () => (await status(port)).online === 0, 'lease not released');
  let r = await closeIfIdle(gateway);
  assert.equal(r.status, 409);
  assert.equal(r.json.reason, 'grace');
  assert.equal(r.json.graceRemainingMs, 1000);
  clock.advance(999);
  assert.equal((await closeIfIdle(gateway)).status, 409);
  clock.advance(1);
  assert.equal(await grace(gateway), 0);

  const ws = rawUpgrade(port, '/relay/127.0.0.1/15000', `Origin: ${ORIGIN}\r\n`);
  await ws.until('101 Switching Protocols');
  clock.advance(5000);
  ws.socket.destroy();
  await waitFor(async () => (await status(port)).online === 0, 'relay not released');
  assert.equal(await grace(gateway), 1000);
  clock.advance(1000);
  assert.equal((await closeIfIdle(gateway)).status, 200);
});

test('real title-page GETs push the grace forward; HEAD probes and status polls do not', async (t) => {
  const clock = fakeClock();
  const { port, gateway } = await start(t, { gateway: { graceMs: 1000, now: clock.now } });
  clock.advance(1000);
  assert.equal(await grace(gateway), 0);

  // Maintenance-page polling must not hold admission open.
  assert.equal((await request(port, { method: 'HEAD' })).status, 200);
  assert.equal((await request(port, { method: 'HEAD', path: '/index.html' })).status, 200);
  assert.equal((await request(port, { path: '/maintenance/status' })).status, 200);
  assert.equal((await request(port, { method: 'HEAD', path: '/maintenance/status' })).status, 200);
  assert.equal(await grace(gateway), 0);

  // A legacy or new browser loading the page will open its lease shortly.
  const page = await request(port);
  assert.equal(page.status, 200);
  assert.equal(await grace(gateway), 1000);
  assert.equal((await status(port)).online, 0); // Countdown only; never counted as online.
  clock.advance(600);
  const revalidated = await request(port, { path: '/index.html', headers: { 'If-None-Match': page.headers.etag } });
  assert.equal(revalidated.status, 304);
  assert.equal(await grace(gateway), 1000);
  clock.advance(600);
  // A speculative prefetch is treated conservatively, like a real load.
  assert.equal((await request(port, { headers: { 'Sec-Purpose': 'prefetch' } })).status, 200);
  assert.equal(await grace(gateway), 1000);
  clock.advance(999);
  assert.equal((await request(port, { method: 'HEAD' })).status, 200);
  assert.equal((await closeIfIdle(gateway)).json.reason, 'grace');
  clock.advance(1);
  assert.equal((await closeIfIdle(gateway)).status, 200);

  // While closed, the maintenance page GET does not extend anything.
  clock.advance(5000);
  assert.equal((await request(port)).status, 503);
  assert.equal(await grace(gateway), 0);
});

test('an open lease stream holds after its request completes and its events are consumed', async (t) => {
  const { port, gateway } = await start(t);
  const lease = await openLease(port);
  await lease.until('event: ready');
  // The request side is long finished; keep consuming several heartbeats.
  await waitFor(() => (lease.text().match(/event: heartbeat/g) || []).length >= 4, 'heartbeats not received');
  assert.equal(lease.req.writableFinished, true);
  assert.equal((await status(port)).online, 1);
  assert.equal(gateway.state.tabs, 1);
  const refused = await closeIfIdle(gateway);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.reason, 'active');
  lease.close();
  await waitFor(async () => (await status(port)).online === 0, 'lease not released on stream close');
  assert.equal(gateway.state.tabs, 0);
  assert.equal((await closeIfIdle(gateway)).status, 200);
});

function proxyUpgrade(port, p, headers = {}) {
  // What a reverse proxy does: forward the upgrade as an HTTP request and relay a non-101
  // answer as an ordinary response.
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: p, agent: false,
      headers: {
        Host: 'play.example.test', Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13', ...headers,
      },
    });
    req.on('upgrade', (_res, socket) => { socket.destroy(); reject(new Error('unexpected upgrade')); });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('a refused WebSocket while closed is a complete Connection: close response a proxy can relay', async (t) => {
  const { port, gateway, relay } = await start(t);
  assert.equal((await closeIfIdle(gateway)).status, 200);

  const viaProxy = await proxyUpgrade(port, '/relay/127.0.0.1/15000', { Origin: ORIGIN });
  assert.equal(viaProxy.status, 503);
  assert.equal(viaProxy.headers.connection, 'close');
  assert.equal(viaProxy.headers['retry-after'], '30');
  assert.equal(viaProxy.headers['content-length'], '0');
  assert.equal(viaProxy.headers['cache-control'], 'no-store');
  assert.equal(viaProxy.body, '');

  // A client that already pipelined frame bytes after the handshake still gets the status.
  const ws = rawUpgrade(port, '/relay/127.0.0.1/15000', `Origin: ${ORIGIN}\r\n`);
  ws.socket.write(Buffer.from([0x81, 0x85, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
  const raw = await ws.until('\r\n\r\n');
  assert.match(raw, /^HTTP\/1\.1 503 Service Unavailable\r\n/);
  assert.match(raw, /\r\nConnection: close\r\n/);
  assert.match(raw, /\r\nRetry-After: 30\r\n/);
  await ws.closed;

  // Other refusals keep their status through the same path.
  assert.equal((await proxyUpgrade(port, '/relay/../x/1', { Origin: ORIGIN })).status, 404);
  assert.equal(relay.requests.length, 0);
  assert.equal((await status(port)).online, 0);
});


test('maintenance progress is scoped to the current closure and reports an ETA range when supported', async (t) => {
  const { gateway, port } = await start(t);
  const socket = gateway.config.controlSocket;
  const { json: { closure } } = await admin(socket, 'POST', '/close-if-idle');
  const head = async () => (await request(port, { method: 'HEAD' })).headers;
  const key = 'x-wesnoth-update-eta';
  const file = gateway.config.progressFile;
  const stamp = Date.now() / 1000;
  const snapshot = { closure, mode: 'browser', stage: 'switching', started: stamp - 1,
    stageStarted: stamp - 1, samples: Array.from({ length: 10 }, () => [30, 36]) };
  assert.equal((await head())[key], undefined);
  fs.writeFileSync(file, 'bad state');
  assert.equal((await head())[key], undefined);
  fs.writeFileSync(file, JSON.stringify({ ...snapshot, closure: 'previous' }));
  assert.equal((await head())['x-wesnoth-update-stage'], undefined);
  fs.writeFileSync(file, JSON.stringify({ ...snapshot, samples: snapshot.samples.slice(1) }));
  assert.equal((await head())[key], undefined);
  fs.writeFileSync(file, JSON.stringify(snapshot));
  assert.equal((await head())[key], '30,35');
  assert.equal((await head())['x-wesnoth-update-stage'], 'switching');
  assert.equal((await request(port)).headers['x-wesnoth-update-stage'], 'switching');
  fs.writeFileSync(file, JSON.stringify({ ...snapshot, started: stamp - 40, stageStarted: stamp - 40 }));
  assert.equal((await head())[key], 'overdue');
  fs.writeFileSync(file, JSON.stringify({ ...snapshot, stage: 'rollback' }));
  assert.equal((await head())[key], undefined);
  assert.equal((await head())['x-wesnoth-update-stage'], 'rollback');
  assert.equal((await admin(socket, 'GET', '/status')).json.active, 0);
  await admin(socket, 'POST', '/open');
  assert.equal((await head())['x-wesnoth-update-stage'], undefined);
});


test('the splash resumes matching progress after restarting the gateway', async (t) => {
  const { gateway } = await start(t);
  const { json: { closure } } = await admin(gateway.config.controlSocket, 'POST', '/close-if-idle');
  const now = Date.now() / 1000;
  fs.writeFileSync(gateway.config.progressFile, JSON.stringify({ closure, mode: 'server', stage: 'preparing',
    started: now, stageStarted: now, samples: [] }));
  await gateway.close();
  const restarted = createAdmission(gateway.config);
  const { port } = await restarted.start();
  t.after(() => restarted.close());
  const splash = await request(port, { method: 'HEAD' });
  assert.equal(splash.status, 503);
  assert.equal(splash.headers['x-wesnoth-update-stage'], 'preparing');
  assert.equal(splash.headers['x-wesnoth-update-eta'], undefined);
});


test('development sessions are counted across stable maintenance and release on close', async t => {
  const {gateway, port} = await start(t, {gateway: {developmentRelayConfig: '/etc/wesnoth/development-relay.json'}});
  const path = '/maintenance/development-session';
  const first = await openLease(port, {}, path);
  t.after(first.close);
  await first.until('event: ready');
  assert.equal((await status(port)).developmentTabs, 1);
  assert.equal((await closeIfIdle(gateway)).status, 200);
  assert.equal((await request(port, {path:'/maintenance/session'})).status, 503);
  const second = await openLease(port, {}, path);
  t.after(second.close);
  await second.until('event: ready');
  assert.equal((await status(port)).connectedTabs, 2);
  first.close(); second.close();
  await waitFor(async () => (await status(port)).connectedTabs === 0, 'Development leases should close');
});
