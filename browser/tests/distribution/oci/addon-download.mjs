// Deliver the official campaignd frame as an HTTP body, preserving version/delta semantics.
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { cacheKey, packageHeaders, serveCached, startCacheFile } from './addon-cache.mjs';
import { ADDON_HOST, loadWs, readExact, readRelayConfig, relayExchanger } from './series-routes.mjs';

// The client uses the stock transport for unusual names and versions.
const part = '[A-Za-z0-9_+.-]';
const route = new RegExp(`^/relay/addons/([1-9][0-9]{3,4})/(${part}{1,128})/(${part}{1,96})\\?from=(${part}{0,96})&count=([01])$`);
const maxBytes = 512 * 1024 * 1024;

export function packageRequest(url) {
  // Literal '+' in a version is encoded as %2B by encodeURIComponent.
  const match = route.exec(url.replace(/%2B/gi, '+'));
  if (!match) return null;
  const [, port, name, version, from, count] = match;
  return {host: ADDON_HOST, port: Number(port), hello: false, name, version, from, request:
    `[request_campaign]\nfrom_version="${from}"\nincrease_downloads="${count === '1' ? 'yes' : 'no'}"\nname="${name}"\nversion="${version}"\n[/request_campaign]\n`};
}

export async function streamPackage(socket, response, signal, cache) {
  const size = (await readExact(socket, 4, signal)).readUInt32BE();
  if (size < 18 || size > maxBytes) throw Error('Unsupported package length');
  const writer = cache && startCacheFile(cache.directory, cache.key, size);
  let complete = false;
  try {
    response.writeHead(200, packageHeaders(size, false));
    let remaining = size;
    for await (const chunk of socket) {
      signal.throwIfAborted();
      if (chunk.length > remaining) throw Error('Invalid package frame');
      remaining -= chunk.length;
      if (!response.write(chunk)) await once(response, 'drain', {signal});
      if (writer) await writer.add(chunk);
      if (!remaining) { complete = true; response.end(); return; }
    }
    throw Error('Incomplete package frame');
  } finally { if (writer) await writer.finish(complete); }
}

export async function downloadPackage(request, response, signal, config, relayConfigFile = '/etc/wesnoth/relay.json') {
  const {config: relay, origins} = readRelayConfig(relayConfigFile);
  if (!Number.isInteger(relay.port) || relay.port < 1 || relay.port > 65535) throw Error('Invalid relay port');
  const transport = loadWs(join(config.current, 'relay'));
  const exchange = relayExchanger(transport, `ws://127.0.0.1:${relay.port}`, origins[0], relay.routes, 15 * 60000);
  let cache;
  if (config.marker && ['', '0.0.0'].includes(request.from)) {
    const list = await exchange({...request, signal, request:
      `[request_campaign_list]\nname="${request.name}"\nsend_icons="no"\n[/request_campaign_list]\n`}).catch(() => null);
    const key = list && cacheKey(list, request.port, request.name, request.version, request.from);
    if (key) {
      cache = {directory: join(dirname(config.marker), 'addon-packages'), key};
      if (await serveCached(cache.directory, key, response, signal)) return;
    }
  }
  await exchange({...request, signal, readReply: (socket, deadline) => streamPackage(socket, response, deadline, cache)});
}
