import assert from 'node:assert/strict';
import {chromium} from '../../relay/node_modules/playwright-core/index.mjs';

// Pass the origin explicitly. Each selection downloads a full game into a disposable profile.
const origin = new URL(process.argv[2]).origin;
const browser = await chromium.launch({args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
try {
  const context = await browser.newContext();
  for (const [name, path, session, prefix] of [
    ['Stable', '/play/', '/maintenance/session', '/assets-'],
    ['Development', '/development/', '/maintenance/development-session', '/development-build-'],
  ]) {
    const page = await context.newPage();
    const errors = [];
    const requests = new Set();
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => requests.add(new URL(request.url()).pathname));
    await page.goto(origin);
    const link = page.getByRole('link', {name:`Play ${name}`, exact:true});
    await link.waitFor();
    assert.ok(![...requests].some(url => url.endsWith('.wasm') || url.endsWith('/session') || url.endsWith('-session')));
    await link.click();
    await page.waitForURL(origin + path);
    await page.locator('#loading-overlay').waitFor({state:'hidden', timeout:240000});
    const result = await page.evaluate(() => ({base: new URL(document.baseURI).pathname,
      isolated:crossOriginIsolated, canvas:document.querySelector('#canvas').width}));
    assert.ok(result.isolated && result.canvas > 700 && result.base.startsWith(prefix));
    assert.ok(requests.has(session));
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({edition:name, ...result, session, browser:browser.version()}));
    await page.close();
  }
} finally { await browser.close(); }
