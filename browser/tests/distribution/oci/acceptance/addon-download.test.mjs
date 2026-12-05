import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable, PassThrough} from 'node:stream';
import {gzipSync} from 'node:zlib';
import {packageRequest, streamPackage} from '../addon-download.mjs';

const url = '/relay/addons/15018/Ageless_Resources/4.41?from=4.39&count=0';
test('official package requests retain the selected version, delta base and download counter', () => {
  const {host, port, request} = packageRequest(url);
  assert.equal(host, 'add-ons.wesnoth.org');
  assert.equal(port, 15018);
  // Stock simple_wml requires attributes in lexicographic order.
  assert.equal(request, '[request_campaign]\nfrom_version="4.39"\nincrease_downloads="no"\nname="Ageless_Resources"\nversion="4.41"\n[/request_campaign]\n');
  assert.match(packageRequest(url.replace('4.41?', '4.41%2B2?').replace('count=0','count=1')).request, /version="4.41\+2"/);
  for (const bad of [url.replace('4.39', '%22'), url.replace('15018', '80'), url+'&other=1', url.replace('Ageless_Resources', '../name')]) {
    assert.equal(packageRequest(bad), null);
  }
});
function response() {
  const output = new PassThrough();
  output.writeHead = (status, headers) => {output.status=status;output.headers=headers;};
  return output;
}
const body = gzipSync('[dir]\nname="Test"\n[/dir]\n');
const header = Buffer.alloc(4); header.writeUInt32BE(body.length);
// readExact expects a binary stream, as provided by TLSSocket in production.
const source = chunks => Readable.from(chunks, {objectMode:false});
test('returns exactly one complete compressed frame without an extra HTTP content encoding', async () => {
  const out = response();const parts=[];out.on('data',part=>parts.push(part));
  await streamPackage(source([header,body.subarray(0,5),body.subarray(5)]),out,new AbortController().signal);
  assert.deepEqual(Buffer.concat(parts),body);assert.equal(out.headers['Content-Length'],body.length);
  assert.equal(out.headers['Content-Encoding'],undefined);
});
test('a truncated, oversized or empty frame cannot complete a download', async () => {
  for(const chunks of [[header,body.subarray(0,5)], [Buffer.from('ffffffff','hex')], [Buffer.alloc(4)]]) {
    const out=response();out.resume();
    await assert.rejects(streamPackage(source(chunks),out,new AbortController().signal));
    assert.equal(out.writableEnded,false);
  }
});

import {cacheKey, serveCached, startCacheFile} from '../addon-cache.mjs';
import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('a new upload invalidates cached packages, polling and download counts do not', () => {
  const catalog = '[campaigns]\n\ttimestamp=123\n\t[campaign]\n\t\tdownloads=5\n\t\ttimestamp=100\n\t[/campaign]\n[/campaigns]\n';
  const key = (text, from='0.0.0') => cacheKey(text,15018,'Ageless_Resources','4.41',from);
  assert.equal(key(catalog),key(catalog.replace('123','567').replace('downloads=5','downloads=6')));
  assert.notEqual(key(catalog),key(catalog.replace('100','101')));
  assert.notEqual(key(catalog),key(catalog,''));
  assert.equal(key('[campaigns]\n\ttimestamp=123\n[/campaigns]\n'),null);
});

test('only publishes completed packages and serves identical bytes on a hit', async () => {
  const directory=mkdtempSync(join(tmpdir(),'wesnoth-addon-cache-')); const key='a'.repeat(64);
  const data=Buffer.alloc(1024*1024,77);
  try {
    let writer=startCacheFile(directory,key,data.length);
    assert.equal(startCacheFile(directory,key,data.length),null);
    await writer.add(data.subarray(0,100)); await writer.finish(false);
    assert.deepEqual(readdirSync(directory),[]);
    writer=startCacheFile(directory,key,data.length); await writer.add(data); await writer.finish(true);
    const out=response();const chunks=[];out.on('data',c=>chunks.push(c));
    assert.ok(await serveCached(directory,key,out,new AbortController().signal));
    assert.equal(out.headers['X-Wesnoth-Package-Cache'],'hit');assert.deepEqual(Buffer.concat(chunks),data);
  } finally {rmSync(directory,{recursive:true,force:true});}
});
