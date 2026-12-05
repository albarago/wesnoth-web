// Verify or discover the official multiplayer redirect and add-on endpoint for a candidate release.
//
//   node series-routes.mjs VERSION ADDONPORT
//       Verify through the production loopback relay configured by /etc/wesnoth/relay.json.
//   node series-routes.mjs VERSION ADDONPORT --discover MP_IPV4 ADDON_IPV4
//       Connect straight to the given public IPv4 addresses, authenticate the hardcoded
//       server names and print {"multiplayerPort":N,"addonPort":N} on success.
//   node series-routes.mjs VERSION ADDONPORT --staged /private/config.json /candidate/relay/dir
//       Start the candidate relay privately on an ephemeral loopback port and verify through it.
//
// No player credentials are sent. ws is only loaded for the relay modes.
import {once} from 'node:events';
import {readFileSync, realpathSync, statSync} from 'node:fs';
import {createRequire} from 'node:module';
import {connect as netConnect, isIPv4} from 'node:net';
import {isAbsolute, join, normalize} from 'node:path';
import {checkServerIdentity, connect as tlsConnect} from 'node:tls';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {gunzipSync, gzipSync} from 'node:zlib';

export const MP_HOST = 'server.wesnoth.org';
export const ADDON_HOST = 'add-ons.wesnoth.org';
export const MP_ENTRY_PORT = 15000;
export const MAX_FRAME = 256 * 1024;
export const MAX_TEXT = 256 * 1024;
export const EXCHANGE_MS = 12000;
const WS_HANDSHAKE_MS = 8000;
const MAX_DEPTH = 8;
const CURRENT_RELAY_DIR = '/opt/wesnoth/current/relay';
const CURRENT_CONFIG = '/etc/wesnoth/relay.json';
const USAGE = 'Usage: series-routes.mjs VERSION ADDONPORT [--discover MP_IPV4 ADDON_IPV4 | --staged CONFIG RELAYDIR]';

export class UsageError extends Error {}

// ---------- Argument validation ----------

export function parseVersion(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.test(value)) {
    throw new UsageError(`Invalid version ${JSON.stringify(value)}`);
  }
  return value;
}

// Canonical decimal, nonprivileged TCP port.
export function parsePort(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{3,4}$/.test(value)) throw new UsageError(`Invalid port ${JSON.stringify(value)}`);
  const port = Number(value);
  if (port < 1024 || port > 65535) throw new UsageError(`Port ${port} is outside 1024-65535`);
  return port;
}

const NON_PUBLIC_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const v4ToInt = text => text.split('.').reduce((n, part) => n * 256 + Number(part), 0);

export function parsePublicIPv4(value) {
  const octet = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
  if (typeof value !== 'string' || !new RegExp(`^${octet}(\\.${octet}){3}$`).test(value) || !isIPv4(value)) {
    throw new UsageError(`Invalid IPv4 address ${JSON.stringify(value)}`);
  }
  const n = v4ToInt(value);
  for (const [base, bits] of NON_PUBLIC_V4) {
    const size = 2 ** (32 - bits);
    const start = v4ToInt(base);
    if (n >= start && n < start + size) throw new UsageError(`${value} is not a public unicast IPv4 address`);
  }
  return value;
}

function parseAbsolutePath(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0') || normalize(value) !== value) {
    throw new UsageError(`Expected a normalized absolute path, got ${JSON.stringify(value)}`);
  }
  return value;
}

export function parseArgs(argv) {
  if (argv.length < 2) throw new UsageError(USAGE);
  const version = parseVersion(argv[0]);
  const addonPort = parsePort(argv[1]);
  if (argv.length === 2) return {mode: 'current', version, addonPort};
  if (argv.length === 5 && argv[2] === '--discover') {
    return {mode: 'discover', version, addonPort, mpAddress: parsePublicIPv4(argv[3]), addonAddress: parsePublicIPv4(argv[4])};
  }
  if (argv.length === 5 && argv[2] === '--staged') {
    return {mode: 'staged', version, addonPort, configPath: parseAbsolutePath(argv[3]), relayDir: parseAbsolutePath(argv[4])};
  }
  throw new UsageError(USAGE);
}

// ---------- Strict WML ----------

// Accept only tab/newline whitespace; reject CR, C0/C1 controls, DEL and invisible direction/line controls.
const FORBIDDEN_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
const NAME = '[a-z_][a-z0-9_]*';

export function parseWml(text) {
  if (typeof text !== 'string') throw new Error('WML must be text');
  text = text.replace(/\0+$/, '');
  if (FORBIDDEN_CHARS.test(text)) throw new Error('WML contains a control character');
  const root = {name: '', attrs: new Map(), children: []};
  const stack = [root];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^[ \t]+|[ \t]+$/g, '');
    if (!line) continue;
    const top = stack[stack.length - 1];
    let m;
    if ((m = new RegExp(`^\\[(${NAME})\\]$`).exec(line))) {
      if (stack.length > MAX_DEPTH) throw new Error('WML nesting too deep');
      const node = {name: m[1], attrs: new Map(), children: []};
      top.children.push(node);
      stack.push(node);
    } else if ((m = new RegExp(`^\\[/(${NAME})\\]$`).exec(line))) {
      if (stack.length < 2 || top.name !== m[1]) throw new Error(`Unbalanced WML close [/${m[1]}]`);
      stack.pop();
    } else if ((m = new RegExp(`^(${NAME})="((?:[^"]|"")*)"$`).exec(line))) {
      if (stack.length < 2) throw new Error('WML attribute outside a tag');
      if (top.attrs.has(m[1])) throw new Error(`Duplicate WML attribute ${m[1]}`);
      top.attrs.set(m[1], m[2].replaceAll('""', '"'));
    } else {
      throw new Error('Malformed WML line');
    }
  }
  if (stack.length !== 1) throw new Error('Unclosed WML tag');
  return root.children;
}

export function expectTag(text, name) {
  const nodes = parseWml(text);
  if (nodes.length !== 1) throw new Error(`Expected exactly one [${name}], got ${nodes.length} top-level tags`);
  if (nodes[0].name !== name) throw new Error(`Expected [${name}], got [${nodes[0].name}]`);
  return nodes[0];
}

export function parseRedirect(node) {
  if (node.name !== 'redirect' || node.children.length) throw new Error('Malformed redirect');
  if (!node.attrs.has('host') || !node.attrs.has('port') ||
      [...node.attrs.keys()].some(key => !['host','port','version'].includes(key))) {
    throw new Error('Redirect must contain host and port and may advertise a version pattern');
  }
  if (node.attrs.get('host') !== MP_HOST) throw new Error(`Redirect host must be exactly ${MP_HOST}`);
  return parsePort(node.attrs.get('port'));
}

export function classifyEntry(text) {
  const nodes = parseWml(text);
  if (nodes.length !== 1) throw new Error(`Ambiguous multiplayer reply with ${nodes.length} top-level tags`);
  const [node] = nodes;
  if (node.name === 'mustlogin') {
    if (node.children.length) throw new Error('Malformed mustlogin');
    return {kind: 'mustlogin'};
  }
  if (node.name === 'redirect') return {kind: 'redirect', port: parseRedirect(node)};
  throw new Error(`Unexpected multiplayer reply [${node.name}]`);
}

export const versionRequest = version => `[version]\nclient_source="web stable updater"\nversion="${parseVersion(version)}"\n[/version]\n`;
export const SERVER_ID_REQUEST = '[server_id]\n[/server_id]\n';

// campaignd writes plain numeric ids and a multi-line, quoted license_notice.
// Parse its flat attribute grammar without treating tags in quoted notices as commands.
export function verifyAddonReply(text, version) {
  text = text.replace(/\0+$/, '').trim();
  const section = /^\[server_id\]\n([\s\S]*)\n\[\/server_id\]$/.exec(text);
  if (!section || FORBIDDEN_CHARS.test(text)) throw new Error('Invalid campaignd server identification');
  const body = section[1]+'\n';
  const attribute = /[ \t]*([a-z_][a-z0-9_]*)=(?:"((?:[^"]|"")*)"|([A-Za-z0-9._+-]+))[ \t]*\n/y;
  const values = new Map();
  let position = 0;
  while (position < body.length) {
    attribute.lastIndex = position;
    const match = attribute.exec(body);
    if (!match || values.has(match[1])) throw new Error('Malformed campaignd identification');
    values.set(match[1], match[2] ?? match[3]);
    position = attribute.lastIndex;
  }
  if (values.get('id') !== version.split('.').slice(0,2).join('.')) {
    throw new Error('Official add-on server advertised a different Wesnoth series');
  }
}

// Shared verification flow. exchange({host, port, request, hello}) resolves to the reply text.
export async function verifyRoutes(version, addonPort, exchange) {
  const request = versionRequest(version);
  parsePort(String(addonPort));
  const entry = classifyEntry(await exchange({host: MP_HOST, port: MP_ENTRY_PORT, request, hello: true}));
  let multiplayerPort = MP_ENTRY_PORT;
  if (entry.kind === 'redirect') {
    multiplayerPort = entry.port;
    const second = classifyEntry(await exchange({host: MP_HOST, port: multiplayerPort, request, hello: true}));
    if (second.kind !== 'mustlogin') throw new Error('Rejected a second multiplayer redirect');
  }
  verifyAddonReply(await exchange({host: ADDON_HOST, port: addonPort, request: SERVER_ID_REQUEST, hello: false}),version);
  return {multiplayerPort, addonPort};
}

// ---------- Framing and transport ----------

export function encodeFrame(text) {
  const data = gzipSync(Buffer.from(text, 'utf8'));
  if (data.length > MAX_FRAME) throw new Error('Request too large');
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  return Buffer.concat([size, data]);
}

function waitReadable(stream, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off('readable', onDone); stream.off('end', onDone); stream.off('close', onDone); stream.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onDone = () => { cleanup(); resolve(); };
    const onError = error => { cleanup(); reject(error); };
    const onAbort = () => onError(signal.reason ?? new Error('Aborted'));
    stream.on('readable', onDone); stream.on('end', onDone); stream.on('close', onDone); stream.on('error', onError);
    signal?.addEventListener('abort', onAbort, {once: true});
    if (signal?.aborted) onAbort();
  });
}

export async function readExact(stream, length, signal) {
  for (;;) {
    signal?.throwIfAborted();
    const data = stream.read(length);
    if (data !== null) {
      if (data.length !== length) throw new Error('Upstream closed mid-message');
      return data;
    }
    if (stream.destroyed || stream.readableEnded) throw new Error('Upstream closed');
    await waitReadable(stream, signal);
  }
}

const utf8 = new TextDecoder('utf-8', {fatal: true});
export async function readDocument(stream, signal) {
  const length = (await readExact(stream, 4, signal)).readUInt32BE(0);
  if (length < 1 || length > MAX_FRAME) throw new Error(`Unexpected WML document size ${length}`);
  const data = await readExact(stream, length, signal);
  return utf8.decode(gunzipSync(data, {maxOutputLength: MAX_TEXT}));
}

export async function withDeadline(ms, run) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Exchange timed out after ${ms} ms`)), ms);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

// Stock Wesnoth TLS upgrade over an established transport, then one request/reply.
export async function negotiate(transport, {serverName, request, hello, signal, ca, readReply = readDocument}) {
  transport.write(Buffer.from([0, 0, 0, 1]));
  if (!(await readExact(transport, 4, signal)).equals(Buffer.alloc(4))) throw new Error('Upstream declined TLS');
  const tls = tlsConnect({socket: transport, servername: serverName, ca, rejectUnauthorized: true, minVersion: 'TLSv1.2'});
  tls.on('error', () => {});
  const abort = () => tls.destroy();
  signal?.addEventListener('abort', abort, {once: true});
  try {
    await once(tls, 'secureConnect', {signal});
    if (!tls.authorized) throw new Error(`Untrusted certificate for ${serverName}`);
    const identity = checkServerIdentity(serverName, tls.getPeerCertificate());
    if (identity) throw identity;
    if (hello) expectTag(await readDocument(tls, signal), 'version');
    tls.write(encodeFrame(request));
    return await readReply(tls, signal);
  } finally {
    signal?.removeEventListener('abort', abort);
    tls.destroy();
  }
}

const noLookup = (_host, _options, callback) => callback(new Error('DNS resolution is disabled'));

export function directExchange({address, port, serverName, request, hello}, ms = EXCHANGE_MS) {
  if (!isIPv4(address)) throw new Error('Direct exchange requires an IPv4 literal');
  return withDeadline(ms, async signal => {
    const socket = netConnect({host: address, port, family: 4, lookup: noLookup, noDelay: true});
    socket.on('error', () => {});
    signal.addEventListener('abort', () => socket.destroy(), {once: true});
    try {
      await once(socket, 'connect', {signal});
      return await negotiate(socket, {serverName, request, hello, signal});
    } finally {
      socket.destroy();
    }
  });
}

// Map only the two hardcoded server names to their validated addresses.
export function discoveryTargets(mpAddress, addonAddress) {
  const targets = new Map([[MP_HOST, parsePublicIPv4(mpAddress)], [ADDON_HOST, parsePublicIPv4(addonAddress)]]);
  return host => {
    const address = targets.get(host);
    if (!address) throw new Error(`Refusing unknown host ${host}`);
    return address;
  };
}

export async function discover(version, addonPort, mpAddress, addonAddress, transport = directExchange) {
  const target = discoveryTargets(mpAddress, addonAddress);
  return verifyRoutes(version, addonPort, ({host, port, request, hello}) =>
    transport({address: target(host), port, serverName: host, request, hello}));
}

// ---------- Relay modes ----------

export function readRelayConfig(path) {
  const config = JSON.parse(readFileSync(path, 'utf8'));
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Relay config must be an object');
  const origins = config.origins ?? [config.origin];
  if (!Array.isArray(origins) || !origins.length || !origins.every(o => typeof o === 'string' && new URL(o).origin === o)) {
    throw new Error('Relay config needs exact origin(s)');
  }
  if (!Array.isArray(config.routes)) throw new Error('Relay config needs routes');
  return {config, origins};
}

export function loadWs(relayDir) {
  const require = createRequire(join(relayDir, 'package.json'));
  const {WebSocket, createWebSocketStream} = require('ws');
  if (typeof WebSocket !== 'function' || typeof createWebSocketStream !== 'function') throw new Error('Unusable ws module');
  return {WebSocket, createWebSocketStream};
}

export function relayExchanger({WebSocket, createWebSocketStream}, base, origin, routes, ms = EXCHANGE_MS) {
  return ({host, port, request, hello, signal: caller, readReply}) => {
    if (!routes.some(r => r && r.name === host && r.port === port)) {
      return Promise.reject(new Error(`Configure ${host}:${port} before promoting this release`));
    }
    return withDeadline(ms, async deadline => {
      const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
      signal.throwIfAborted();
      const ws = new WebSocket(`${base}/${host}/${port}`, {origin, handshakeTimeout: WS_HANDSHAKE_MS, perMessageDeflate: false, maxPayload: 4 * MAX_FRAME, followRedirects: false});
      ws.on('error', () => {});
      signal.addEventListener('abort', () => ws.terminate(), {once: true});
      try {
        await once(ws, 'open', {signal});
        const stream = createWebSocketStream(ws);
        stream.on('error', () => {});
        return await negotiate(stream, {serverName: host, request, hello, signal, readReply});
      } finally {
        ws.terminate();
      }
    });
  };
}

export async function verifyCurrent(version, addonPort) {
  const {config, origins} = readRelayConfig(CURRENT_CONFIG);
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('Invalid relay port');
  const ws = loadWs(CURRENT_RELAY_DIR);
  return verifyRoutes(version, addonPort, relayExchanger(ws, `ws://127.0.0.1:${config.port}`, origins[0], config.routes));
}

export async function verifyStaged(version, addonPort, configPath, relayDir) {
  if (!statSync(relayDir).isDirectory()) throw new Error('Candidate relay directory is missing');
  const {config, origins} = readRelayConfig(configPath);
  const ws = loadWs(relayDir);
  const {createRelay} = await import(pathToFileURL(join(relayDir, 'relay.mjs')).href);
  if (typeof createRelay !== 'function') throw new Error('Candidate relay lacks createRelay');
  // Plain loopback only: the private relay never inherits a listening port or certificate.
  const {port: _port, cert: _cert, key: _key, tls: _tls, ...options} = config;
  const relay = createRelay(options);
  let failed = true;
  try {
    const server = relay.listen(0);
    await once(server, 'listening');
    const {address, port} = server.address();
    if (address !== '127.0.0.1') throw new Error(`Staged relay bound ${address}`);
    let result;
    for (const origin of origins) {
      result = await verifyRoutes(version, addonPort, relayExchanger(ws, `ws://127.0.0.1:${port}`, origin, config.routes));
    }
    failed = false;
    return result;
  } finally {
    await relay.close().catch(error => { if (!failed) throw error; });
  }
}

// ---------- CLI ----------

export async function main(argv) {
  const args = parseArgs(argv);
  if (args.mode === 'discover') {
    const result = await discover(args.version, args.addonPort, args.mpAddress, args.addonAddress);
    process.stdout.write(JSON.stringify({multiplayerPort: result.multiplayerPort, addonPort: result.addonPort}) + '\n');
  } else if (args.mode === 'staged') {
    const result = await verifyStaged(args.version, args.addonPort, args.configPath, args.relayDir);
    console.log(`Verified staged ${args.version} multiplayer route ${result.multiplayerPort} and add-on route ${result.addonPort}`);
  } else {
    await verifyCurrent(args.version, args.addonPort);
    console.log(`Verified ${args.version} multiplayer and add-on route ${args.addonPort}`);
  }
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main(process.argv.slice(2)).then(
    () => { process.exitCode = 0; },
    error => {
      process.stderr.write(`series-routes: ${error?.message ?? error}\n`);
      process.exitCode = error instanceof UsageError ? 2 : 1;
    },
  );
}
