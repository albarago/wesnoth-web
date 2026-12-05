// Offline unit tests for series-routes.mjs: validation, strict WML, discovery flow and transport bounds.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';
import {
  ADDON_HOST, MAX_FRAME, MP_ENTRY_PORT, MP_HOST, SERVER_ID_REQUEST, UsageError,
  classifyEntry, discover, discoveryTargets, encodeFrame, expectTag, negotiate, parseArgs,
  parsePort, parsePublicIPv4, parseVersion, parseWml, readDocument, verifyAddonReply, verifyStaged, versionRequest, withDeadline,
} from '../series-routes.mjs';

const IP = '95.217.86.148';
const redirect = port => `[redirect]\nhost="server.wesnoth.org"\nport="${port}"\n[/redirect]\n`;
const MUSTLOGIN = '[mustlogin]\n[/mustlogin]\n';
const SERVER_ID = '[server_id]\n\tcap="auth"\n\tid="1.18"\n\tversion="1.18.8"\n[/server_id]\n';

test('version validation', () => {
  for (const ok of ['1.18.8', '1.20.0', '0.0.1']) assert.equal(parseVersion(ok), ok);
  for (const bad of ['1.18', '1.18.8.1', '01.18.8', '1.18.08', '1.18.8 ', '1.18.8"\n[x]', '1.1000.0', '', 1.18, undefined]) {
    assert.throws(() => parseVersion(bad), UsageError, String(bad));
  }
  assert.throws(() => versionRequest('1.18.8"'), UsageError);
  assert.match(versionRequest('1.18.8'), /^\[version\]\n.*\nversion="1\.18\.8"\n\[\/version\]\n$/s);
});

test('port parsing is canonical and nonprivileged', () => {
  assert.equal(parsePort('15018'), 15018);
  assert.equal(parsePort('1024'), 1024);
  assert.equal(parsePort('65535'), 65535);
  for (const bad of ['80', '443', '1023', '0', '65536', '99999', '015000', '+15000', '1e4', ' 15000', '15000 ', '15000\n', '0x3a98', '', 15000, null]) {
    assert.throws(() => parsePort(bad), UsageError, JSON.stringify(bad));
  }
});

test('public IPv4 validation', () => {
  for (const ok of [IP, '1.1.1.1', '172.32.0.1', '100.128.0.1', '192.169.0.1', '223.255.255.254']) assert.equal(parsePublicIPv4(ok), ok);
  for (const bad of [
    '10.0.0.1', '127.0.0.1', '0.0.0.0', '192.168.1.254', '172.16.0.1', '172.31.255.255', '100.64.0.1', '169.254.169.254',
    '192.0.0.1', '192.0.2.1', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.5', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '095.217.86.148', '95.217.86', '95.217.86.148.1', '95.217.86.256', ' 95.217.86.148', '95.217.86.148 ', '::1', '::ffff:95.217.86.148',
    'server.wesnoth.org', '0x5f.217.86.148', '', undefined,
  ]) assert.throws(() => parsePublicIPv4(bad), UsageError, String(bad));
});

test('argument modes', () => {
  assert.deepEqual(parseArgs(['1.18.8', '15018']), {mode: 'current', version: '1.18.8', addonPort: 15018});
  assert.deepEqual(parseArgs(['1.18.8', '15018', '--discover', IP, '1.1.1.1']),
    {mode: 'discover', version: '1.18.8', addonPort: 15018, mpAddress: IP, addonAddress: '1.1.1.1'});
  assert.deepEqual(parseArgs(['1.18.8', '15018', '--staged', '/private/config.json', '/candidate/relay']),
    {mode: 'staged', version: '1.18.8', addonPort: 15018, configPath: '/private/config.json', relayDir: '/candidate/relay'});
  for (const bad of [
    [], ['1.18.8'], ['1.18.8', '15018', 'extra'], ['1.18.8', '80'],
    ['1.18.8', '15018', '--discover', IP], ['1.18.8', '15018', '--discover', IP, IP, 'x'],
    ['1.18.8', '15018', '--discover', 'server.wesnoth.org', IP], ['1.18.8', '15018', '--discover', IP, '10.0.0.1'],
    ['1.18.8', '15018', '--staged', 'config.json', '/relay'], ['1.18.8', '15018', '--staged', '/a/../config.json', '/relay'],
    ['1.18.8', '15018', '--staged', '/config.json', 'relay'], ['1.18.8', '15018', '--host', 'x', 'y'],
    ['1.18.8', '15018', '--discover=1', IP, IP],
  ]) assert.throws(() => parseArgs(bad), UsageError, JSON.stringify(bad));
});

test('strict redirect and mustlogin classification', () => {
  assert.deepEqual(classifyEntry(redirect(14998)), {kind: 'redirect', port: 14998});
  assert.deepEqual(classifyEntry(`[redirect]\n\thost="server.wesnoth.org"\n\tport="14998"\n[/redirect]\n\0`), {kind: 'redirect', port: 14998});
  assert.deepEqual(classifyEntry(`[redirect]\nport="14998"\nhost="server.wesnoth.org"\n[/redirect]`), {kind: 'redirect', port: 14998});
  assert.deepEqual(classifyEntry(MUSTLOGIN), {kind: 'mustlogin'});
  const invalid = {
    otherHost: '[redirect]\nhost="evil.example"\nport="14998"\n[/redirect]\n',
    hostCase: '[redirect]\nhost="Server.wesnoth.org"\nport="14998"\n[/redirect]\n',
    trailingDot: '[redirect]\nhost="server.wesnoth.org."\nport="14998"\n[/redirect]\n',
    hostWithPort: '[redirect]\nhost="server.wesnoth.org:1"\nport="14998"\n[/redirect]\n',
    ipHost: '[redirect]\nhost="95.217.86.148"\nport="14998"\n[/redirect]\n',
    subdomain: '[redirect]\nhost="x.server.wesnoth.org"\nport="14998"\n[/redirect]\n',
    duplicateHost: '[redirect]\nhost="server.wesnoth.org"\nhost="server.wesnoth.org"\nport="14998"\n[/redirect]\n',
    duplicatePort: '[redirect]\nhost="server.wesnoth.org"\nport="14998"\nport="14999"\n[/redirect]\n',
    missingPort: '[redirect]\nhost="server.wesnoth.org"\n[/redirect]\n',
    missingHost: '[redirect]\nport="14998"\n[/redirect]\n',
    extraAttr: '[redirect]\nhost="server.wesnoth.org"\nport="14998"\nother="1"\n[/redirect]\n',
    nested: '[redirect]\nhost="server.wesnoth.org"\nport="14998"\n[x]\n[/x]\n[/redirect]\n',
    twoRedirects: redirect(14998) + redirect(14999),
    redirectAndLogin: redirect(14998) + MUSTLOGIN,
    privilegedPort: redirect(443),
    zeroPort: redirect(0),
    hugePort: redirect(70000),
    paddedPort: redirect('014998'),
    portList: redirect('14998,15000'),
    spacedPort: redirect(' 14998'),
    unquoted: '[redirect]\nhost=server.wesnoth.org\nport="14998"\n[/redirect]\n',
    embeddedQuote: '[redirect]\nhost="server.wesnoth.org"x"\nport="14998"\n[/redirect]\n',
    translatable: '[redirect]\nhost=_"server.wesnoth.org"\nport="14998"\n[/redirect]\n',
    carriageReturn: redirect(14998).replaceAll('\n', '\r\n'),
    control: '[redirect]\nhost="server.wesnoth.org\x01"\nport="14998"\n[/redirect]\n',
    embeddedNul: '[redirect]\nhost="server.wesnoth.org\0"\nport="14998"\n[/redirect]\n',
    bidi: '[redirect]\nhost="server.wesnoth.org\u202e"\nport="14998"\n[/redirect]\n',
    lineSeparator: '[redirect]\nhost="server.wesnoth.org" port="1"\nport="14998"\n[/redirect]\n',
    unclosed: '[redirect]\nhost="server.wesnoth.org"\nport="14998"\n',
    mismatched: '[redirect]\nhost="server.wesnoth.org"\nport="14998"\n[/mustlogin]\n',
    topLevelAttr: 'host="server.wesnoth.org"\n' + redirect(14998),
    empty: '',
    other: '[error]\nmessage="no"\n[/error]\n',
    loginWithChild: '[mustlogin]\n[x]\n[/x]\n[/mustlogin]\n',
    garbage: 'redirect host=server.wesnoth.org port=14998',
  };
  for (const [name, text] of Object.entries(invalid)) assert.throws(() => classifyEntry(text), Error, name);
});

test('parseWml bounds nesting and unescapes doubled quotes', () => {
  assert.equal(parseWml('[a]\nk="say ""hi"""\n[/a]')[0].attrs.get('k'), 'say "hi"');
  assert.throws(() => parseWml('[a]\n'.repeat(20) + '[/a]\n'.repeat(20)), /too deep/);
  assert.equal(expectTag(SERVER_ID, 'server_id').attrs.get('id'), '1.18');
  assert.throws(() => expectTag(SERVER_ID + SERVER_ID, 'server_id'));
  assert.throws(() => expectTag('[error]\n[/error]\n', 'server_id'));
});

function fakeTransport(replies) {
  const calls = [];
  const transport = async call => {
    calls.push(call);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return {calls, transport};
}

test('discovery follows one strict redirect to the login challenge', async () => {
  const {calls, transport} = fakeTransport([redirect(14998), MUSTLOGIN, SERVER_ID]);
  assert.deepEqual(await discover('1.18.8', 15018, IP, '1.1.1.1', transport), {multiplayerPort: 14998, addonPort: 15018});
  assert.deepEqual(calls, [
    {address: IP, port: MP_ENTRY_PORT, serverName: MP_HOST, request: versionRequest('1.18.8'), hello: true},
    {address: IP, port: 14998, serverName: MP_HOST, request: versionRequest('1.18.8'), hello: true},
    {address: '1.1.1.1', port: 15018, serverName: ADDON_HOST, request: SERVER_ID_REQUEST, hello: false},
  ]);
});

test('discovery accepts direct mustlogin on the stock port', async () => {
  const {calls, transport} = fakeTransport([MUSTLOGIN, SERVER_ID]);
  assert.deepEqual(await discover('1.18.8', 15018, IP, IP, transport), {multiplayerPort: 15000, addonPort: 15018});
  assert.equal(calls.length, 2);
  assert.equal(calls[1].serverName, ADDON_HOST);
});

test('discovery rejects second redirects, bad replies and failures', async () => {
  const cases = {
    secondRedirect: [redirect(14998), redirect(14997)],
    selfRedirect: [redirect(15000), redirect(15000)],
    offsiteRedirect: ['[redirect]\nhost="evil.example"\nport="14998"\n[/redirect]\n'],
    secondNotLogin: [redirect(14998), '[error]\n[/error]\n'],
    addonWrongTag: [MUSTLOGIN, '[error]\nmessage="x"\n[/error]\n'],
    addonTwoTags: [MUSTLOGIN, SERVER_ID + SERVER_ID],
    transportError: [new Error('Exchange timed out after 12000 ms')],
  };
  for (const [name, replies] of Object.entries(cases)) {
    const {transport} = fakeTransport(replies);
    await assert.rejects(discover('1.18.8', 15018, IP, IP, transport), Error, name);
  }
  await assert.rejects(discover('1.18.8', 15018, '10.0.0.1', IP, fakeTransport([]).transport), UsageError);
  await assert.rejects(discover('1.18.8', 80, IP, IP, fakeTransport([]).transport), UsageError);
});

test('discovery targets only the hardcoded hosts', () => {
  const target = discoveryTargets(IP, '1.1.1.1');
  assert.equal(target(MP_HOST), IP);
  assert.equal(target(ADDON_HOST), '1.1.1.1');
  for (const host of ['evil.example', '127.0.0.1', 'SERVER.WESNOTH.ORG', 'server.wesnoth.org.']) assert.throws(() => target(host), /unknown host/);
  assert.throws(() => discoveryTargets('192.168.1.1', IP), UsageError);
});

const frame = (data, length = data.length) => {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(length);
  return Buffer.concat([size, data]);
};

test('frame round trip and document bounds', async () => {
  const ok = new PassThrough();
  ok.end(encodeFrame(MUSTLOGIN));
  assert.equal(await readDocument(ok), MUSTLOGIN);
  const reject = async (bytes, pattern) => {
    const stream = new PassThrough();
    stream.end(bytes);
    await assert.rejects(readDocument(stream), pattern);
  };
  await reject(frame(Buffer.alloc(0)), /size 0/);
  await reject(frame(Buffer.alloc(0), MAX_FRAME + 1), /size/);
  await reject(frame(gzipSync('[a]\n'), 999), /closed/);
  await reject(Buffer.from([0, 0]), /closed/);
  await reject(frame(gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x20))), /buffer|length|larger/i);
  await reject(frame(gzipSync(Buffer.from([0xc3, 0x28]))), /encoded|decode|invalid/i);
  await reject(frame(Buffer.from('not gzip')), /header|check/i);
});

test('readDocument honours abort while waiting', async () => {
  const stream = new PassThrough();
  const started = Date.now();
  await assert.rejects(withDeadline(100, signal => readDocument(stream, signal)), /timed out after 100 ms/);
  assert.ok(Date.now() - started < 2000);
});

async function loopback(t, onSocket) {
  const server = createServer(onSocket);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); }));
  return server.address().port;
}

async function negotiateWith(port, ms) {
  const {connect} = await import('node:net');
  return withDeadline(ms, async signal => {
    const socket = connect({host: '127.0.0.1', port});
    socket.on('error', () => {});
    try {
      await once(socket, 'connect', {signal});
      return await negotiate(socket, {serverName: MP_HOST, request: versionRequest('1.18.8'), hello: true, signal});
    } finally {
      socket.destroy();
    }
  });
}

test('TLS upgrade: silent peer times out per exchange', async t => {
  const sockets = new Set();
  t.after(() => { for (const s of sockets) s.destroy(); });
  const port = await loopback(t, socket => { sockets.add(socket); socket.on('error', () => {}); });
  await assert.rejects(negotiateWith(port, 150), /timed out after 150 ms/);
});

test('TLS upgrade: declined or closed peer is rejected', async t => {
  const declined = await loopback(t, socket => socket.once('data', () => socket.end(Buffer.from([0, 0, 0, 5]))));
  await assert.rejects(negotiateWith(declined, 3000), /declined TLS/);
  const closed = await loopback(t, socket => socket.destroy());
  await assert.rejects(negotiateWith(closed, 3000), /closed|ECONNRESET|EPIPE/);
  const noTls = await loopback(t, socket => socket.once('data', () => socket.write(Buffer.concat([Buffer.alloc(4), Buffer.from('HTTP/1.1 400\r\n\r\n')]))));
  await assert.rejects(negotiateWith(noTls, 3000), /SSL|TLS|packet|socket|closed|wrong version/i);
});

const candidateRelay = process.env.WESNOTH_TEST_RELAY_DIR || fileURLToPath(new URL('../../../../relay/', import.meta.url));
const haveCandidate = existsSync(join(candidateRelay, 'relay.mjs')) && existsSync(join(candidateRelay, 'node_modules', 'ws'));

test('staged relay starts on an ephemeral port, enforces routes and closes', {skip: !haveCandidate && 'network/ relay with ws not installed'}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'series-routes-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const config = join(dir, 'relay.json');
  writeFileSync(config, JSON.stringify({origin: 'https://example.test', port: 8041, routes: [{name: 'add-ons.wesnoth.org', port: 15018}]}));
  const started = Date.now();
  await assert.rejects(verifyStaged('1.18.8', 15018, config, candidateRelay.replace(/\/$/, '')), /Configure server\.wesnoth\.org:15000/);
  assert.ok(Date.now() - started < 5000);
  writeFileSync(config, JSON.stringify({origin: 'https://example.test/', routes: []}));
  await assert.rejects(verifyStaged('1.18.8', 15018, config, candidateRelay.replace(/\/$/, '')), /origin/);
});

test('stock release patterns and campaignd multilines agree with the candidate series', () => {
  assert.deepEqual(classifyEntry('[redirect]\nhost="server.wesnoth.org"\nport="14998"\nversion="1.17.26*,1.18.*"\n[/redirect]'), {kind:'redirect', port:14998});
  const reply='[server_id]\n\tid=1.18\n\tlicense_notice="line one\n[/server_id]\nline three"\n[/server_id]\n';
  verifyAddonReply(reply,'1.18.8');
  assert.throws(() => verifyAddonReply(reply,'1.20.0'));
  assert.throws(() => verifyAddonReply(reply+reply,'1.18.8'));
});
