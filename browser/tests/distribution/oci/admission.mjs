// Admission gateway for the Wesnoth deployment. Node built-ins only.
//
// Public listener (loopback only, behind Caddy): title page, relay WebSocket proxy,
// anonymous maintenance status and per-tab lease stream.
// Control listener: owner-only Unix socket used by root to close admission when idle
// and to reopen it.
//
// Crash recovery design: the gateway owns its marker (default
// /var/lib/wesnoth-admission/closed). POST /close-if-idle writes and fsyncs the marker
// with synchronous calls and then flips the phase, all inside one event-loop turn, so no
// tab or relay can be admitted between the idle check, the marker write and the phase
// change. On startup the phase is CLOSED when that marker exists or when the optional
// updater marker (ADMISSION_EXTERNAL_MARKER, e.g. /var/lib/wesnoth-update/closed) exists.
// The gateway never removes the updater marker; POST /open refuses while it exists.
//
// Reconnect grace: browsers that just loaded (or are reloading) the page have no lease
// yet, so POST /close-if-idle also refuses until ADMISSION_GRACE_MS (default 90 s) has
// passed since the last of: process startup, POST /open, a tab or relay disconnect, or a
// GET of the ready title page (/ or /index.html, including 304 revalidations and
// prefetches). HEAD never extends it, so maintenance-page polling cannot hold admission
// open. The grace check is part of the same synchronous turn as the idle check. A page
// GET only pushes the countdown forward; it is never counted as an active client.
//
// Public phases are 'ready' and 'updating'; the control socket keeps 'open'/'closed'.

import http from 'node:http';
import { packageRequest, downloadPackage } from './addon-download.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { isRelease, makeRecorder } from './compatibility.mjs';
import { performance } from 'node:perf_hooks';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const RELAY_PATH = /^\/relay(\/[A-Za-z0-9.-]{1,253}\/[0-9]{1,5})$/;
const MAX_URL = 1024;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const FORWARDED_HEADERS = new Set([
  'host', 'upgrade', 'origin',
  'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions',
]);
const DOCUMENT_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const SESSION_LINK = '</maintenance/session>; rel="wesnoth-session"';
const publicPhase = (phase) => (phase === 'open' ? 'ready' : 'updating');

export function configFromEnv(env = process.env) {
  const num = (name, fallback) => {
    if (env[name] === undefined || env[name] === '') return fallback;
    const value = Number(env[name]);
    if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
    return value;
  };
  return {
    host: env.ADMISSION_HOST || '127.0.0.1',
    port: num('PORT', num('ADMISSION_PORT', 8042)),
    relayHost: env.ADMISSION_RELAY_HOST || '127.0.0.1',
    relayPort: num('ADMISSION_RELAY_PORT', 8041),
    developmentRelayConfig: env.ADMISSION_DEVELOPMENT_RELAY_CONFIG,
    edgeSocket: env.ADMISSION_LOBBY_EDGE_SOCKET,
    lobbyRelaySocket: env.ADMISSION_LOBBY_RELAY_SOCKET,
    current: env.ADMISSION_CURRENT || '/opt/wesnoth/current',
    siteDir: env.ADMISSION_SITE_DIR || undefined,
    compatibilityDB: env.ADMISSION_COMPATIBILITY_DB || undefined,
    maintenancePage: env.ADMISSION_MAINTENANCE_PAGE || '/opt/wesnoth/deploy/maintenance.html',
    controlSocket: env.ADMISSION_CONTROL_SOCKET || '/run/wesnoth-admission/control.sock',
    progressFile: env.ADMISSION_PROGRESS_FILE || '/run/wesnoth-update-progress/status.json',
    marker: env.ADMISSION_MARKER || '/var/lib/wesnoth-admission/closed',
    externalMarker: env.ADMISSION_EXTERNAL_MARKER || undefined,
    origin: env.ADMISSION_ORIGIN || undefined,
    retryAfter: num('ADMISSION_RETRY_AFTER', 15),
    graceMs: num('ADMISSION_GRACE_MS', 90000),
    heartbeatMs: num('ADMISSION_HEARTBEAT_MS', 15000),
    maxActive: num('ADMISSION_MAX_ACTIVE', 1024),
    maxConnections: num('ADMISSION_MAX_CONNECTIONS', 4096),
    connectTimeoutMs: num('ADMISSION_CONNECT_TIMEOUT_MS', 5000),
    handshakeTimeoutMs: num('ADMISSION_HANDSHAKE_TIMEOUT_MS', 15000),
  };
}

function exists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    return true; // Unreadable state fails closed.
  }
}

function hasBody(req) {
  if (req.headers['transfer-encoding'] !== undefined) return true;
  const length = req.headers['content-length'];
  return length !== undefined && length !== '0';
}

function send(req, res, status, body = '', headers = {}) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const out = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
    'Content-Length': buffer.length,
  };
  if (hasBody(req)) out.Connection = 'close';
  res.writeHead(status, out);
  res.end(req.method === 'HEAD' ? undefined : buffer);
}

function sendJson(req, res, status, value, headers = {}) {
  send(req, res, status, `${JSON.stringify(value)}\n`, { 'Content-Type': 'application/json', ...headers });
}

function rawReject(socket, status, extra = '') {
  if (socket.destroyed) return;
  // A complete HTTP/1.1 response with Connection: close, then a half-close (FIN). Unread
  // client bytes are drained so the kernel does not reset the connection before a proxy
  // has read the status line.
  socket.resume();
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n` +
    `Cache-Control: no-store\r\n${extra}\r\n`);
  setTimeout(() => socket.destroy(), 1000).unref();
}

export function createAdmission(options = {}) {
  const config = { ...configFromEnv({}), ...options };
  if (!LOOPBACK.has(config.host)) throw new Error('The public listener must bind a loopback address');
  if (config.origin !== undefined && new URL(config.origin).origin !== config.origin) {
    throw new Error('ADMISSION_ORIGIN must be an exact origin');
  }
  const siteDir = () => config.siteDir ?? path.join(config.current, 'site');
  const recorder = config.compatibilityDB && config.origin ? makeRecorder(config.compatibilityDB) : null;
  const compatibilityScript = recorder ? fs.readFileSync(new URL('compatibility.js', import.meta.url), 'utf8') : '';
  const splashFile = new URL('maintenance-notice.js', import.meta.url);
  const noticeScript = fs.readFileSync(splashFile, 'utf8');
  const splashUpdatedMs = fs.statSync(splashFile).mtimeMs;
  const scriptVersion = createHash('sha256').update(noticeScript).update(compatibilityScript).digest('hex').slice(0, 16);
  const noticeFile = `${config.marker}.notice`;
  let noticeDeadline = fs.existsSync(noticeFile) ? Number(fs.readFileSync(noticeFile, 'utf8')) : null;
  if (noticeDeadline !== null && !Number.isSafeInteger(noticeDeadline)) throw new Error('Invalid maintenance notice');
  const notice = () => noticeDeadline === null ? {} : {noticeRemainingMs: Math.max(0, noticeDeadline - Date.now())};
  // Monotonic clock; injectable (options.now) for deterministic tests.
  const now = typeof options.now === 'function' ? options.now : () => performance.now();

  const state = {
    phase: exists(config.marker) || (config.externalMarker && exists(config.externalMarker)) ? 'closed' : 'open',
    tabs: 0,
    relays: 0,
    graceFrom: now(), // Process startup starts the first grace window.
  };
  let developmentTabs = 0;
  let developmentTransfers = 0;
  const active = () => state.tabs + state.relays; // Work which requires the stable backend.
  const totalActive = () => active() + developmentTabs + developmentTransfers;
  const touchGrace = () => { state.graceFrom = Math.max(state.graceFrom, now()); };
  const graceRemaining = () => Math.max(0, Math.ceil(state.graceFrom + config.graceMs - now()));
  const leasedSockets = new WeakSet();
  const streams = new Set();
  const tunnels = new Set();
  let packageTransfers = 0;

  function release() {
    try {
      const name = path.basename(fs.realpathSync(config.current));
      return /^[A-Za-z0-9._-]{1,128}$/.test(name) ? name : null;
    } catch {
      return null;
    }
  }

  function clientUpdatedAt() {
    try {
      // Activation atomically replaces the current symlink. Its own mtime records
      // publication, while the file it points to may have an earlier build date.
      const activation = fs.lstatSync(config.current);
      const gameUpdatedMs = activation.isSymbolicLink() ? activation.mtimeMs
        : fs.statSync(path.join(siteDir(), 'index.html')).mtimeMs;
      return new Date(Math.max(gameUpdatedMs, splashUpdatedMs)).toISOString();
    } catch {
      return null;
    }
  }

  let capacityRequest;
  let capacityExpires = 0;
  function lobbyCapacity() {
    if (!capacityRequest || now() >= capacityExpires) {
      capacityExpires = now() + 1000;
      const host = config.relayHost.includes(':') ? `[${config.relayHost}]` : config.relayHost;
      capacityRequest = fetch(`http://${host}:${config.relayPort}/internal/lobby-capacity`, {
        signal: AbortSignal.timeout(700), redirect: 'error',
      }).then(async response => {
        if (!response.ok) { await response.body?.cancel(); return null; }
        const { used, limit } = await response.json();
        return Number.isSafeInteger(limit) && limit > 0 && Number.isSafeInteger(used)
          && used >= 0 && used <= limit ? { used, limit } : null;
      }).catch(() => null);
    }
    return capacityRequest;
  }

  function originAllowed(req, required) {
    if (req.headers['sec-fetch-site'] === 'cross-site') return false;
    const origin = req.headers.origin;
    if (config.origin === undefined) return true; // The relay still enforces its exact origin.
    if (origin === undefined) return !required;
    return origin === config.origin;
  }

  function assetBase(build, site = siteDir()) {
    if (!build || !isRelease(build)) return '';
    const directory = `assets-${build.slice(-12)}`;
    return fs.existsSync(path.join(site, directory, 'wesnoth.wasm')) ? `/${directory}/` : '';
  }

  function currentClosure() {
    try {
      return JSON.parse(fs.readFileSync(config.marker, 'utf8')).closure;
    } catch {
      return undefined;
    }
  }

  function progressHeaders() {
    try {
      if (fs.statSync(config.progressFile).size > 8192) return {};
      const progress = JSON.parse(fs.readFileSync(config.progressFile, 'utf8'));
      const { closure, mode, stage, started, stageStarted, samples } = progress;
      if (typeof closure !== 'string' || closure !== currentClosure()) return {};
      const stages = mode === 'browser' ? ['switching', 'checking', 'rollback']
        : mode === 'server' ? ['preparing', 'switching', 'checking', 'rollback'] : [];
      if (!stages.includes(stage) || !Number.isFinite(started) || !Number.isFinite(stageStarted)
          || started > stageStarted) return {};
      const stamp = Date.now() / 1000;
      const elapsed = Math.floor(stamp - started);
      if (elapsed < 0 || elapsed > 86400) return {};
      const headers = { 'X-Wesnoth-Update-Path': mode, 'X-Wesnoth-Update-Stage': stage,
        'X-Wesnoth-Update-Elapsed': String(elapsed) };
      if (stage !== 'rollback' && Array.isArray(samples) && samples.length <= 30) {
        const stageElapsed = Math.max(0, stamp - stageStarted);
        const valid = samples.filter(sample => Array.isArray(sample) && sample.length === 2
          && sample.every(Number.isFinite) && sample[0] >= 0 && sample[0] <= sample[1] && sample[1] <= 86400);
        const remaining = valid.filter(sample => sample[0] > stageElapsed)
          .map(sample => sample[1] - stageElapsed).sort((a, b) => a - b);
        if (remaining.length >= 10) {
          const rank = fraction => remaining[Math.ceil(remaining.length * fraction) - 1];
          headers['X-Wesnoth-Update-ETA'] = `${Math.floor(rank(.25) / 5) * 5},${Math.ceil(rank(.8) / 5) * 5}`;
        } else if (valid.length >= 10) headers['X-Wesnoth-Update-ETA'] = 'overdue';
      }
      return headers;
    } catch {
      return {};
    }
  }

  function writeMarker() {
    const dir = path.dirname(config.marker);
    const temporary = `${config.marker}.${process.pid}.tmp`;
    const fd = fs.openSync(temporary, 'w', 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify({ closure: randomUUID(), closedAt: new Date().toISOString(), release: release() })}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, config.marker);
    const dirFd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  }

  async function serveFile(req, res, file, status, headers, snapshot) {
    let handle;
    try {
      handle = await fsp.open(file, 'r');
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_PAGE_BYTES) throw new Error('Unusable page');
      const compatibilityPage = req.url === '/?compatibility=1' || req.url === '/index.html?compatibility=1';
      const build = snapshot?.build;
      const prefix = snapshot?.prefix || '';
      const baseTag = prefix ? `<base href="${prefix}">` : '';
      const compat = build && compatibilityPage && recorder && isRelease(build) ? `<script data-build="${build}">${compatibilityScript}</script>` : '';
      const script = snapshot ? `<script>${noticeScript}</script>${compat}` : '';
      const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}-${scriptVersion}${prefix || compat ? '-' + build : ''}${compat ? '-compat' : ''}"`;
      const common = { 'Content-Type': 'text/html; charset=utf-8', ...DOCUMENT_HEADERS, ...headers };
      if (snapshot) {
        common.ETag = etag;
        common['Last-Modified'] = stat.mtime.toUTCString();
        const match = req.headers['if-none-match'];
        if (match && match.split(',').some((tag) => tag.trim() === etag || tag.trim() === '*')) {
          delete common['Content-Type'];
          res.writeHead(304, common);
          return res.end();
        }
      }
      if (req.method === 'HEAD') {
        res.writeHead(status, { ...common, 'Content-Length': stat.size + Buffer.byteLength(script + baseTag) });
        return res.end();
      }
      let content = await handle.readFile();
      if (baseTag) {
        const head = content.indexOf('<head>');
        if (head === -1) throw new Error('The browser shell needs a document head');
        const at = head + 6;
        content = Buffer.concat([content.subarray(0, at), Buffer.from(baseTag), content.subarray(at)]);
      }
      if (!script) return send(req, res, status, content, common);
      const end = content.lastIndexOf('</body>');
      const at = end >= 0 ? end : content.length;
      return send(req, res, status, Buffer.concat([content.subarray(0, at), Buffer.from(script), content.subarray(at)]), common);
    } catch {
      if (status === 503) {
        return send(req, res, 503, 'Maintenance in progress. Please retry shortly.\n', headers);
      }
      return send(req, res, 500, 'Page unavailable.\n');
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  function root(req, res) {
    if (state.phase === 'closed' || noticeDeadline !== null) {
      return serveFile(req, res, config.maintenancePage, 503,
        { 'Retry-After': String(config.retryAfter), 'Cache-Control': 'no-store', ...progressHeaders() });
    }
    // A real page load (legacy or new client) is about to establish a lease. Extend the
    // grace synchronously, before any async I/O, so a concurrent close-if-idle refuses.
    // HEAD (maintenance-page polling) deliberately does not extend it.
    if (req.method === 'GET') touchGrace();
    let current;
    try { current = fs.realpathSync(config.current); } catch {}
    const build = current ? path.basename(current) : null;
    const site = config.siteDir ?? path.join(current ?? config.current, 'site');
    return serveFile(req, res, path.join(site, 'index.html'), 200,
      { 'Cache-Control': 'private, no-cache', Link: SESSION_LINK }, { build, prefix: assetBase(build, site) });
  }

  function session(req, res, development) {
    if (!originAllowed(req, false)) return send(req, res, 403, 'Forbidden.\n');
    if ((!development && state.phase !== 'open') || totalActive() >= config.maxActive) {
      return sendJson(req, res, 503, { phase: publicPhase(state.phase) }, { 'Retry-After': String(config.retryAfter) });
    }
    const socket = req.socket;
    if (leasedSockets.has(socket)) return send(req, res, 409, 'Lease already held on this connection.\n');
    leasedSockets.add(socket);
    if (development) developmentTabs++;
    else {
      state.tabs++;
      recorder?.tab(req.headers, release());
    }
    let released = false;
    let timer;
    const done = () => {
      if (released) return;
      released = true;
      if (development) developmentTabs--;
      else { state.tabs--; touchGrace(); }
      leasedSockets.delete(socket);
      streams.delete(res);
      clearInterval(timer);
    };
    streams.add(res);
    // Release only when the stream itself closes. IncomingMessage 'close' fires as soon as
    // the (empty) request has been consumed, which says nothing about the open response.
    res.once('close', done);
    socket.once('close', done);
    req.resume(); // Complete the request side deterministically; the lease must survive it.
    socket.setTimeout(0);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    res.write(`retry: 5000\nevent: ready\ndata: ${JSON.stringify(development ? {phase: 'ready'} : {phase: 'ready', release: release()})}\n\n`);
    timer = setInterval(() => {
      if (socket.writableLength > 65536) return socket.destroy();
      res.write('event: heartbeat\ndata: {}\n\n');
    }, Math.max(config.heartbeatMs, 10));
  }

  function onPublicRequest(req, res) {
    req.socket.on('error', () => {});
    if (req.url.length > MAX_URL) return send(req, res, 414, 'URI too long.\n');
    if (hasBody(req)) return send(req, res, 413, 'Request bodies are not accepted.\n');
    const pathname = req.url.split('?', 1)[0];
    const readOnly = req.method === 'GET' || req.method === 'HEAD';
    if (pathname.startsWith('/relay/addons/')) {
      if (req.method !== 'GET') return send(req, res, 405, '', {Allow: 'GET'});
      if (!originAllowed(req, false)) return send(req, res, 403);
      const request = packageRequest(req.url);
      if (!request) return send(req, res, 404);
      const development = Boolean(config.developmentRelayConfig && request.port === 15019);
      if ((!development && state.phase !== 'open') || packageTransfers >= 8) return send(req, res, 503);
      const abort = new AbortController();
      res.once('close', () => abort.abort());
      packageTransfers++;
      if (development) developmentTransfers++;
      else state.relays++;
      void downloadPackage(request, res, abort.signal, config, development ? config.developmentRelayConfig : undefined).catch(() => {
        if (res.destroyed) return;
        if (res.headersSent) res.destroy();
        else send(req, res, 502);
      }).finally(() => {
        packageTransfers--;
        if (development) developmentTransfers--;
        else { state.relays--; touchGrace(); }
      });
      return;
    }
    if (pathname === '/maintenance/compatibility' && recorder) {
      if (req.method !== 'POST') return send(req, res, 405, '', { Allow: 'POST' });
      if (!originAllowed(req, true)) return send(req, res, 403);
      return send(req, res, recorder.record(req.headers, release()));
    }
    if (pathname === '/' || pathname === '/index.html' || pathname === '/maintenance/status') {
      if (!readOnly) return send(req, res, 405, 'Method not allowed.\n', { Allow: 'GET, HEAD' });
      if (pathname !== '/maintenance/status') return root(req, res);
      return void lobbyCapacity().then(lobby => {
        if (res.destroyed) return;
        const build = release();
        const prefix = assetBase(build);
        sendJson(req, res, 200, {
          phase: noticeDeadline !== null ? 'updating' : publicPhase(state.phase),
          online: totalActive(), connectedTabs: state.tabs + developmentTabs, stableTabs: state.tabs, developmentTabs, release: build, ...(prefix ? {assetBase: prefix} : {}), ...notice(),
          lobby, gameVersion: isRelease(build) ? build.split('-')[2] : null,
          clientUpdatedAt: build ? clientUpdatedAt() : null,
        });
      });
    }
    const development = Boolean(config.developmentRelayConfig && pathname === '/maintenance/development-session');
    if (pathname === '/maintenance/session' || development) {
      if (req.method !== 'GET') return send(req, res, 405, 'Method not allowed.\n', { Allow: 'GET' });
      return session(req, res, development);
    }
    if (RELAY_PATH.test(pathname)) return send(req, res, 426, 'Upgrade required.\n', { Upgrade: 'websocket' });
    return send(req, res, 404, 'Not found.\n');
  }

  function onUpgrade(req, socket, head, trustedEdge = false) {
    socket.on('error', () => {});
    socket.setTimeout(0);
    const match = req.url.length <= MAX_URL ? RELAY_PATH.exec(req.url) : null;
    if (!match) return rawReject(socket, 404);
    if (req.method !== 'GET' || hasBody(req)) return rawReject(socket, 400);
    if (String(req.headers.upgrade).toLowerCase() !== 'websocket') return rawReject(socket, 400);
    if (!originAllowed(req, true)) return rawReject(socket, 403);
    if (state.phase !== 'open' || totalActive() >= config.maxActive) {
      return rawReject(socket, 503, `Retry-After: ${config.retryAfter}\r\n`);
    }

    const localLobby = match[1] === '/127.0.0.1/15000';
    if (config.edgeSocket && localLobby && !trustedEdge) return rawReject(socket, 403);
    if (trustedEdge && (!localLobby || !net.isIP(req.headers['x-wesnoth-peer']) ||
        !/^[1-9]\d{0,4}$/.test(req.headers['x-wesnoth-port']) || Number(req.headers['x-wesnoth-port']) > 65535)) {
      return rawReject(socket, 400);
    }

    state.relays += 1; // Counted from the moment of the upgrade, while still connecting.
    let released = false;
    let answered = false;
    const upstream = net.connect(trustedEdge ? { path: config.lobbyRelaySocket } : { host: config.relayHost, port: config.relayPort });
    const tunnel = { socket, upstream };
    tunnels.add(tunnel);
    const done = () => {
      if (released) return;
      released = true;
      state.relays -= 1;
      touchGrace();
      tunnels.delete(tunnel);
      clearTimeout(connectTimer);
      clearTimeout(handshakeTimer);
      upstream.destroy();
      socket.destroy();
    };
    const fail = (status) => {
      if (!answered && !socket.destroyed) {
        answered = true;
        socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, done);
        setTimeout(done, 1000).unref();
      } else {
        done();
      }
    };
    const connectTimer = setTimeout(() => fail(504), config.connectTimeoutMs);
    const handshakeTimer = setTimeout(() => fail(504), config.handshakeTimeoutMs);
    socket.once('close', done);
    upstream.on('error', () => fail(502));
    upstream.once('close', () => (answered ? done() : fail(502)));
    upstream.once('data', () => {
      answered = true;
      clearTimeout(handshakeTimer);
    });
    upstream.once('connect', () => {
      clearTimeout(connectTimer);
      upstream.setNoDelay(true);
      socket.setNoDelay(true);
      const lines = [`GET ${match[1]} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (FORWARDED_HEADERS.has(req.rawHeaders[i].toLowerCase())) {
          lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        }
      }
      if (trustedEdge) lines.push(`X-Wesnoth-Peer: ${req.headers['x-wesnoth-peer']}`, `X-Wesnoth-Port: ${req.headers['x-wesnoth-port']}`);
      lines.push('Connection: Upgrade', '', '');
      upstream.write(lines.join('\r\n'));
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
  }

  function onAdminRequest(req, res) {
    if (hasBody(req)) return send(req, res, 413, 'Request bodies are not accepted.\n');
    const detail = () => ({
      phase: state.phase, active: active(), tabs: state.tabs, relays: state.relays, release: release(),
      marker: exists(config.marker), releasePinning: true,
      externalMarker: config.externalMarker ? exists(config.externalMarker) : null,
      graceRemainingMs: graceRemaining(),
      ...notice(),
    });
    if (req.url === '/status') {
      if (req.method !== 'GET') return send(req, res, 405, 'Method not allowed.\n', { Allow: 'GET' });
      return sendJson(req, res, 200, detail());
    }
    if (req.url === '/announce' || req.url === '/cancel-notice') {
      if (req.method !== 'POST') return send(req, res, 405, '', { Allow: 'POST' });
      if (state.phase !== 'open') return sendJson(req, res, 409, detail());
      try {
        if (req.url === '/announce' && noticeDeadline === null) {
          const deadline = Date.now() + 300000;
          fs.writeFileSync(`${noticeFile}.tmp`, `${deadline}\n`, { mode: 0o600, flush: true });
          fs.renameSync(`${noticeFile}.tmp`, noticeFile);
          noticeDeadline = deadline;
        } else if (req.url === '/cancel-notice') {
          fs.rmSync(noticeFile, { force: true });
          noticeDeadline = null;
        }
      } catch {
        return sendJson(req, res, 500, { error: 'maintenance notice storage' });
      }
      return sendJson(req, res, 200, detail());
    }
    if (req.url === '/close-if-idle') {
      if (req.method !== 'POST') return send(req, res, 405, 'Method not allowed.\n', { Allow: 'POST' });
      // Everything from the idle check to the phase change is synchronous.
      if (state.phase === 'closed') {
        try {
          if (!exists(config.marker)) writeMarker();
        } catch (error) {
          return sendJson(req, res, 500, { ...detail(), closed: true, error: error.code || 'marker' });
        }
        return sendJson(req, res, 200, { ...detail(), closed: true, already: true, closure: currentClosure() });
      }
      if (active() !== 0) return sendJson(req, res, 409, { ...detail(), closed: false, reason: 'active' });
      if (noticeDeadline > Date.now()) return sendJson(req, res, 409, { ...detail(), closed: false, reason: 'countdown' });
      if (graceRemaining() > 0) return sendJson(req, res, 409, { ...detail(), closed: false, reason: 'grace' });
      try {
        writeMarker();
      } catch (error) {
        return sendJson(req, res, 500, { ...detail(), closed: false, error: error.code || 'marker' });
      }
      state.phase = 'closed';
      return sendJson(req, res, 200, { ...detail(), closed: true, already: false, closure: currentClosure() });
    }
    if (req.url === '/open') {
      if (req.method !== 'POST') return send(req, res, 405, 'Method not allowed.\n', { Allow: 'POST' });
      if (config.externalMarker && exists(config.externalMarker)) {
        return sendJson(req, res, 409, { ...detail(), open: false, error: 'external marker present' });
      }
      if (state.phase === 'closed' && noticeDeadline !== null) {
        try { fs.rmSync(noticeFile, { force: true }); }
        catch { return sendJson(req, res, 500, { error: 'maintenance notice storage' }); }
        noticeDeadline = null;
      }
      try {
        fs.unlinkSync(config.marker);
      } catch (error) {
        if (error.code !== 'ENOENT') {
          return sendJson(req, res, 500, { ...detail(), open: false, error: error.code || 'marker' });
        }
      }
      if (state.phase !== 'open') touchGrace(); // Waiting browsers reconnect after reopening.
      state.phase = 'open';
      return sendJson(req, res, 200, { ...detail(), open: true });
    }
    return send(req, res, 404, 'Not found.\n');
  }

  const publicServer = http.createServer({ maxHeaderSize: 16384, requestTimeout: 15000 }, onPublicRequest);
  publicServer.headersTimeout = 10000;
  publicServer.keepAliveTimeout = 5000;
  publicServer.maxHeadersCount = 64;
  publicServer.maxConnections = config.maxConnections;
  publicServer.on('upgrade', onUpgrade);
  publicServer.on('clientError', (_error, socket) => rawReject(socket, 400));

  const adminServer = http.createServer({ maxHeaderSize: 8192, requestTimeout: 5000 }, onAdminRequest);
  adminServer.headersTimeout = 5000;
  adminServer.maxHeadersCount = 32;
  adminServer.maxConnections = 16;
  adminServer.on('clientError', (_error, socket) => rawReject(socket, 400));

  if (Boolean(config.edgeSocket) !== Boolean(config.lobbyRelaySocket)) throw Error('Configure both private lobby sockets');
  const edgeServer = http.createServer({ maxHeaderSize: 16384, requestTimeout: 15000 }, (_req, res) => res.writeHead(404).end());
  edgeServer.on('upgrade', (req, socket, head) => onUpgrade(req, socket, head, true));
  edgeServer.on('clientError', (_error, socket) => rawReject(socket, 400));

  function listenUnix(server, file, mode) {
    try {
      if (fs.lstatSync(file).isSocket()) fs.unlinkSync(file);
      else throw new Error(`${file} exists and is not a socket`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return new Promise((resolve, reject) => {
      const previous = process.umask(0o177);
      server.once('error', reject);
      try {
        server.listen(file, () => {
          server.off('error', reject);
          fs.chmodSync(file, mode);
          resolve();
        });
      } finally {
        process.umask(previous);
      }
    });
  }

  return {
    config,
    state,
    publicServer,
    adminServer,
    async start() {
      await listenUnix(adminServer, config.controlSocket, 0o600);
      if (config.edgeSocket) await listenUnix(edgeServer, config.edgeSocket, 0o660);
      await new Promise((resolve, reject) => {
        publicServer.once('error', reject);
        publicServer.listen(config.port, config.host, () => {
          publicServer.off('error', reject);
          resolve();
        });
      });
      return { port: publicServer.address().port, controlSocket: config.controlSocket };
    },
    async close() {
      recorder?.close();
      for (const res of streams) res.destroy();
      for (const { socket, upstream } of tunnels) { socket.destroy(); upstream.destroy(); }
      publicServer.closeAllConnections();
      adminServer.closeAllConnections();
      await Promise.all([publicServer, edgeServer, adminServer].map((server) => new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      })));
      try { fs.unlinkSync(config.controlSocket); } catch {}
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const gateway = createAdmission(configFromEnv());
  gateway.start().then(({ port, controlSocket }) => {
    console.log(`Wesnoth admission listening on http://${gateway.config.host}:${port}, control ${controlSocket}, phase ${gateway.state.phase}`);
  }, (error) => {
    console.error(`Wesnoth admission failed to start: ${error.message}`);
    process.exit(1);
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => gateway.close().then(() => process.exit(0)));
  }
}
