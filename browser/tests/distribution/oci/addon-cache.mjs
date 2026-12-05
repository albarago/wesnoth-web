import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, openSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';

const MiB = 1024 * 1024;
const limit = 512 * MiB;
const writing = new Set();

// campaignd emits the list query time at the root. The package record has its own
// upload timestamp, size and version map. Preserve those when keying the full pack.
export function cacheKey(list, port, id, version, from) {
  const campaign = list.replace(/^\[campaigns\]\n\ttimestamp="?\d+"?\n/, '');
  if (!campaign.startsWith('\t[campaign]\n')) return null;
  const metadata = campaign.replace(/^\t\tdownloads="?\d+"?\n/gm, '');
  return createHash('sha256').update(JSON.stringify([port, id, version, from, metadata])).digest('hex');
}

export function packageHeaders(size, cached) {
  return {'Content-Length':size, 'Content-Type':'application/x-wesnoth-addon',
    'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff',
    'X-Wesnoth-Package-Cache':cached ? 'hit' : 'miss'};
}

export async function serveCached(directory, key, response, signal) {
  const file = join(directory, key);
  let size;
  try {
    size = statSync(file).size;
    utimesSync(file, new Date(), new Date());
  } catch { return false; }
  const stream = createReadStream(file);
  try { await once(stream, 'open', {signal}); } catch { stream.destroy(); return false; }
  response.writeHead(200, packageHeaders(size, true));
  await pipeline(stream, response, {signal});
  return true;
}

// Keep at most one writer per package. Interrupted copies never become hits.
export function startCacheFile(directory, key, size) {
  if (size < MiB || size > limit / 2 || writing.has(key) || writing.size >= 2) return null;
  const temp = join(directory, '.' + randomUUID());
  try {
    mkdirSync(directory, {recursive:true, mode:0o700});
    const files = readdirSync(directory).map(name => ({name, ...fileInfo(join(directory, name))}));
    let total = size;
    for (const file of files) {
      if (file.name.startsWith('.') && Date.now() - file.mtime > 3600000) unlinkSync(join(directory, file.name));
      else total += file.size;
    }
    for (const file of files.filter(f => /^[a-f0-9]{64}$/.test(f.name)).sort((a,b) => a.mtime - b.mtime)) {
      if (total <= limit) break;
      unlinkSync(join(directory, file.name)); total -= file.size;
    }
    // Count the remaining bytes reserved by other active writers as well.
    if (total > limit || (writing.size && total + limit / 2 > limit)) return null;
    const fd = openSync(temp, 'wx', 0o600);
    const output = createWriteStream(temp, {fd});
    let failed = false;
    output.on('error', () => { failed = true; });
    writing.add(key);
    return {
      async add(chunk) {
        if (!failed && !output.write(chunk)) {
          try { await once(output, 'drain'); } catch { failed = true; }
        }
      },
      async finish(complete) {
        try {
          if (complete && !failed) {
            const closed = once(output, 'close'); output.end(); await closed;
            renameSync(temp, join(directory,key));
          }
        } catch { /* Cache I/O is optional. */ }
        finally {
          output.destroy(); writing.delete(key);
          try { unlinkSync(temp); } catch { /* Already renamed or removed. */ }
        }
      },
    };
  } catch { return null; }
}

function fileInfo(path) {
  const file = statSync(path);
  return {size:file.size, mtime:file.mtimeMs};
}
