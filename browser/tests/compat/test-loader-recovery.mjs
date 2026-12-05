import {defaultSite} from '../paths.mjs';
import assert from 'node:assert/strict';
import {createReadStream} from 'node:fs';
import {readFile, stat} from 'node:fs/promises';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createBrotliCompress} from 'node:zlib';
import {chromium, webkit} from '../../relay/node_modules/playwright-core/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const site = resolve(process.env.WESNOTH_QA_SITE || defaultSite);
const engine = process.argv.includes('--webkit') ? webkit : chromium;
const pinned = process.argv.includes('--pinned');
const releasePath = '/assets-0123456789ab';
const mime = new Map([
  ['/', 'text/html'], ['/wesnoth.js', 'text/javascript'], ['/wesnoth.data.js', 'text/javascript'],
  ['/wesnoth.wasm', 'application/wasm'], ['/wesnoth.data', 'application/octet-stream'],
  ['/wesnoth-icon.png', 'image/png'],
]);
const counts = new Map();
let interrupted;
const firstPackage = new Promise(resolve => { interrupted = resolve; });
let cutConnection;
let resumedAt;
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname.replace(new RegExp(`^${releasePath}/`), '/');
  const type = mime.get(path);
  if (!type) {
    res.writeHead(404).end();
    return;
  }
  const attempt = (counts.get(path) || 0) + 1;
  counts.set(path, attempt);
  const file = join(site, path === '/' ? 'index.html' : path.slice(1));
  const {size} = await stat(file);
  const headers = {
    'Content-Type': type, 'Content-Length': size, 'Cache-Control': 'no-store',
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
  };
  if (path === '/wesnoth.wasm' && attempt === 1) {
    res.writeHead(503).end();
    return;
  }
  if (path === '/wesnoth.data') headers.ETag = '"test-release"';
  if (path === '/wesnoth.data' && req.headers.range) {
    assert.equal(req.headers['if-range'], pinned ? undefined : headers.ETag);
    assert.equal(req.headers['accept-encoding'], 'identity');
    resumedAt = Number(req.headers.range.match(/^bytes=(\d+)-$/)?.[1]);
    assert.ok(resumedAt > 0 && resumedAt <= 2 * 1024 * 1024);
    res.writeHead(206, {...headers, 'Content-Length': size - resumedAt,
      'Content-Range': `bytes ${resumedAt}-${size - 1}/${size}`});
    createReadStream(file, {start: resumedAt}).pipe(res);
    return;
  }
  if (pinned && path === '/') {
    const shell = (await readFile(file, 'utf8')).replace('<head>', `<head><base href="${releasePath}/">`);
    res.writeHead(200, {...headers, 'Content-Length': Buffer.byteLength(shell)}).end(req.method === 'HEAD' ? '' : shell);
    return;
  }
  if (pinned && path === '/wesnoth.data' && attempt === 1) {
    headers['Content-Encoding'] = 'br';
    headers.ETag = '"test-release-br"';
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  if (path === '/wesnoth.data' && attempt === 1) {
    const prefix = createReadStream(file, {end: 2 * 1024 * 1024 - 1});
    const stream = pinned ? prefix.pipe(createBrotliCompress()) : prefix;
    stream.pipe(res, {end: false});
    stream.on('end', () => {
      cutConnection = () => res.destroy();
      interrupted();
    });
    return;
  }
  const stream = createReadStream(file);
  res.on('close', () => stream.destroy());
  stream.pipe(res);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await engine.launch(engine === chromium ? {args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']} : {});
  const page = await browser.newPage({viewport: {width: 390, height: 844}, deviceScaleFactor: 3,
    isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1'});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.testHidden = false;
    Object.defineProperty(document, 'hidden', {get: () => window.testHidden});
    Object.defineProperty(document, 'visibilityState', {get: () => window.testHidden ? 'hidden' : 'visible'});
    window.wakeEvents = [];
    Object.defineProperty(navigator, 'wakeLock', {value: {
      async request() {
        window.wakeEvents.push('request');
        return Object.assign(new EventTarget(), {async release() { window.wakeEvents.push('release'); }});
      },
    }});
    window.wesnothPrepareAcceptance = ({arguments: args}) => args.push('--noaddons', '--nosound', '--nomusic');
  });
  await page.goto(origin, {waitUntil: 'domcontentloaded'});
  await Promise.race([firstPackage, page.waitForFunction(() => document.querySelector('#loading-overlay').dataset.stage === 'error')
    .then(() => { throw Error('Startup failed before downloading the package'); })]);
  const otherSizes = await Promise.all(['wesnoth.wasm', 'wesnoth.js', 'wesnoth.data.js'].map(name => stat(join(site, name))));
  const threshold = otherSizes.reduce((bytes, file) => bytes + file.size, 1024 * 1024);
  await page.waitForFunction(minimum => Number(document.querySelector('#loading-bar-track').getAttribute('aria-valuenow')) >= minimum, threshold);
  await page.evaluate(() => {
    window.testHidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  cutConnection();
  await page.waitForFunction(() => document.querySelector('#loading-message').textContent.includes('Reconnecting'));
  assert.equal(counts.get('/wesnoth.data'), 1);
  await page.evaluate(() => {
    window.testHidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('#loading-overlay').waitFor({state: 'hidden', timeout: 90000});
  assert.equal(counts.get('/wesnoth.data'), 2);
  assert.ok(resumedAt > 0, 'The game archive did not resume with a range request');
  assert.equal(counts.get('/wesnoth.wasm'), 2);
  assert.equal(counts.get('/wesnoth.js'), 1);
  assert.equal(counts.get('/wesnoth.data.js'), 1);
  assert.deepEqual(await page.evaluate(() => window.wakeEvents), ['request', 'release', 'request', 'release']);
  assert.deepEqual(errors, []);
  const icon = await page.evaluate(async () => {
    const src = document.querySelector('link[rel="apple-touch-icon"]').href;
    const image = new Image();
    image.src = src;
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  });
  assert.deepEqual(icon, [512, 512]);
  const manifest = JSON.parse(await readFile(join(site, 'build-manifest.json')));
  console.log(JSON.stringify({source: manifest.source_commit, engine: engine.name(), pinned, requests: Object.fromEntries(counts), resumedAt, icon, errors}));
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
}
