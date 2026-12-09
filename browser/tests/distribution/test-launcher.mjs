import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, webkit} from '../../relay/node_modules/playwright-core/index.mjs';
const root = fileURLToPath(new URL('../../launcher/', import.meta.url));
const files = {'/':'index.html', '/launcher.css':'launcher.css', '/launcher.js':'launcher.js', '/launcher-assets/world-map.webp':'launcher-assets/world-map.webp', '/launcher-assets/wesnoth-logo.png':'launcher-assets/wesnoth-logo.png', '/launcher-assets/wesnoth-icon.png':'launcher-assets/wesnoth-icon.png'};
const types = {'html':'text/html', 'css':'text/css','js':'text/javascript','webp':'image/webp','png':'image/png'};
let ready = false;
let unavailable = false;
const server = createServer(async (request, response) => {
  const target = request.url;
  if (target === '/maintenance/status' || target === '/development/release.json') {
    const stable = target === '/maintenance/status';
    response.writeHead(!stable && unavailable ? 503 : stable || ready ? 200 : 404, {'Content-Type':'application/json'});
    return response.end(JSON.stringify({gameVersion:stable ? '1.18.9' : '1.19.30'}));
  }
  if (target === '/play/' || target === '/development/') return response.end(target);
  if (!files[target]) return response.writeHead(404).end();
  const file = files[target];
  response.writeHead(200, {'Content-Type':types[file.split('.').at(-1)]});
  response.end(await readFile(resolve(root, file)));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  for (const [engine, viewport] of [[webkit,{width:390,height:844}], [chromium,{width:1440,height:900}]]) {
    ready = false;
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({viewport});
      const origin = `http://127.0.0.1:${server.address().port}`;
      await page.goto(origin);
      await page.getByText('1.18.9', {exact:true}).waitFor();
      assert.equal(await page.getByRole('link', {name:'Play Development'}).count(), 0);
      await page.getByText('Development build is being prepared.').waitFor();
      assert.ok(await page.getByRole('link', {name:'Play Stable'}).isVisible());
      await page.getByRole('link', {name:'Skip to version choice'}).focus();
      assert.equal(await page.evaluate(() => document.activeElement.hash), '#versions');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
      ready = true;
      unavailable = true;
      await page.getByRole('button', {name:'Retry'}).click();
      await page.getByText('Could not check the development version.').waitFor();
      unavailable = false;
      await page.getByRole('button', {name:'Retry'}).click();
      await page.getByRole('link', {name:'Play Development'}).click();
      assert.equal(new URL(page.url()).pathname, '/development/');
      await page.goBack();
      await page.getByRole('link', {name:'Play Stable'}).click();
      assert.equal(new URL(page.url()).pathname, '/play/');
      await page.goto(origin);
      await page.getByRole('link', {name:'Play Development'}).waitFor();
      console.log(`${engine.name()} ${viewport.width}×${viewport.height}, pending state and both links passed`);
    } finally { await browser.close(); }
  }
} finally { server.close(); }
