import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from '../relay/node_modules/playwright-core/index.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const site = resolve(process.argv[2] || join(repo, '.web-build/site'));
const engine = process.argv[3] || 'chromium';
const engines = { chromium, firefox, webkit };
if (!Object.hasOwn(engines, engine)) throw Error('Choose chromium, firefox or webkit');
await access(join(site, 'wesnoth.wasm'));
execFileSync('python3', [join(repo, 'browser/replay/prepare_browser_replay.py'), join(site, 'index.html')], {stdio: 'inherit'});
const server = spawn('python3', [join(repo, 'browser/serve.py'), '--site', site, '--port', '0'], {stdio: ['ignore', 'pipe', 'ignore']});
const closed = once(server, 'exit');
let browser;
try {
  const [line] = await Promise.race([once(server.stdout, 'data'), closed.then(() => { throw Error('Local replay server failed to start'); })]);
  const origin = new URL(line.toString().trim().split(' ').at(-1));
  browser = await engines[engine].launch();
  const page = await browser.newPage({viewport: {width: 1280, height: 720}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(new URL('replay-acceptance.html', origin).href, {waitUntil: 'domcontentloaded'});
  await page.waitForFunction(() => ['passed','failed'].includes(window.wesnothReplayResult?.status), undefined, {timeout: 330000});
  const result = await page.evaluate(() => window.wesnothReplayResult);
  console.log(JSON.stringify({engine, browser: browser.version(), result, errors}, null, 2));
  assert.equal(result.status, 'passed', result.detail);
  assert.equal(result.action, 623);
  assert.equal(result.total, 623);
  assert.equal(result.turn, 18);
  assert.deepEqual(errors, []);
} finally {
  try { await browser?.close(); } finally { server.kill(); await closed; }
}
