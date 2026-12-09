// Verify the production redirect and login challenge without sending player credentials.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { connect as connectTls } from 'node:tls';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createWebSocketStream, WebSocket } from '../../../../relay/node_modules/ws/wrapper.mjs';
import { origin } from './site.mjs';

const serverName = 'server.wesnoth.org';
const ca = readFileSync(new URL('../../../../../data/certificates/cacert.pem', import.meta.url));
const development = process.argv.includes('--development');
const gameVersion = development ? '1.19.30' : '1.18.8';
const expectedPort = development ? 14997 : 14998;
const endpoint = origin.replace('https:', 'wss:') + (development ? '/development-relay' : '/relay');

async function readBytes(stream, length) {
  for (;;) {
    const bytes = stream.read(length);
    if (bytes) return bytes;
    if (stream.readableEnded || stream.destroyed) throw Error('Upstream closed during negotiation');
    await once(stream, 'readable');
  }
}

async function readDocument(stream) {
  const length = (await readBytes(stream, 4)).readUInt32BE(0);
  assert.ok(length > 0 && length <= 1024 * 1024, 'Unexpected WML document size');
  return gunzipSync(await readBytes(stream, length), { maxOutputLength: 1024 * 1024 }).toString();
}

async function negotiate(port) {
  const ws = new WebSocket(`${endpoint}/${serverName}/${port}`, { origin, handshakeTimeout: 12000 });
  const timeout = setTimeout(() => ws.terminate(), 18000);
  try {
    await once(ws, 'open');
    const transport = createWebSocketStream(ws);
    transport.write(Buffer.from([0, 0, 0, 1]));
    assert.deepEqual(await readBytes(transport, 4), Buffer.alloc(4), 'Upstream declined TLS');
    const tls = connectTls({ socket: transport, servername: serverName, ca });
    await once(tls, 'secureConnect');
    assert.ok(tls.authorized);
    assert.match(await readDocument(tls), /\[version\]/);
    const version = gzipSync(`[version]\nclient_source="browser deployment check"\nversion="${gameVersion}"\n[/version]\n`);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(version.length);
    tls.write(Buffer.concat([size, version]));
    return { port, tls: tls.getProtocol(), reply: (await readDocument(tls)).replace(/\0+$/, '').trim() };
  } finally {
    clearTimeout(timeout);
    ws.close();
  }
}

const redirect = await negotiate(15000);
assert.match(redirect.reply, /\[redirect\]/);
assert.match(redirect.reply, /host="server\.wesnoth\.org"/);
assert.ok(redirect.reply.includes(`port="${expectedPort}"`));
const challenge = await negotiate(expectedPort);
assert.match(challenge.reply, /\[mustlogin\]/);
console.log(JSON.stringify({ checkedUTC: new Date().toISOString(), serverName, redirect, challenge }, null, 2));
