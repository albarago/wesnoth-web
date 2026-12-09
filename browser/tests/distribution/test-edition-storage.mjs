import assert from 'node:assert/strict';
import {createReadStream} from 'node:fs';
import {readFile, stat} from 'node:fs/promises';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {extname, resolve, sep} from 'node:path';
import {chromium, webkit} from '../../relay/node_modules/playwright-core/index.mjs';
if (process.argv.length !== 4) throw Error('Pass the stable and development site directories');
const [stable, dev] = process.argv.slice(2).map(path => resolve(path));
const builds = new Map([['/play/', [stable, '/assets-000000000000/']], ['/development/', [dev, '/development-build-000000000000/']]]);
const types = {'.wasm':'application/wasm', '.js':'text/javascript', '.data':'application/octet-stream', '.ogg':'audio/ogg', '.pack':'application/octet-stream', '.png':'image/png'};
const headers = {'Cross-Origin-Opener-Policy':'same-origin', 'Cross-Origin-Embedder-Policy':'require-corp'};
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  if (pathname.endsWith('/brotli-sizes.json')) return response.writeHead(200, {'Content-Type':'application/json'}).end('{}');
  if (pathname === '/wesnoth-icon.png') {
    response.writeHead(200, {...headers, 'Content-Type':'image/png'});
    return createReadStream(resolve(stable, 'wesnoth-icon.png')).pipe(response);
  }
  if (builds.has(pathname)) {
    const [site, prefix] = builds.get(pathname);
    const index = (await readFile(resolve(site, 'index.html'), 'utf8')).replace('<head>', `<head><base href="${prefix}">`);
    response.writeHead(200, {...headers, 'Content-Type':'text/html'});
    return response.end(index);
  }
  for (const [site, prefix] of builds.values()) {
    if (!pathname.startsWith(prefix)) continue;
    const file = resolve(site, pathname.slice(prefix.length));
    if (!file.startsWith(site + sep)) break;
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) break;
    response.writeHead(200, {...headers, 'Content-Length':info.size, 'Content-Type':types[extname(file)] ?? 'application/octet-stream'});
    return createReadStream(file).pipe(response);
  }
  return response.writeHead(404).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
try {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch(engine === chromium ? {args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']} : {});
    try {
      const context = await browser.newContext({viewport:{width:1180,height:820},hasTouch:true,deviceScaleFactor:2});
      await context.addInitScript(() => {
        window.wesnothPrepareAcceptance = async ({FS}) => {
          const own = location.pathname === '/play/' ? 'stable' : 'development';
          const other = own === 'stable' ? 'development' : 'stable';
          window.saveScope = {restored:FS.analyzePath(`/userdata/.${own}-qa`).exists,
            collision:FS.analyzePath(`/userdata/.${other}-qa`).exists};
          FS.writeFile(`/userdata/.${own}-qa`, own);
          await Module.persistUserData();
        };
      });
      const open = async (path, isRestored) => {
        const page = await context.newPage();
        page.on('console', msg => { if(msg.type() === 'error') console.error(engine.name(), path, msg.text().slice(0,350)); });
        await page.goto(origin + path, {waitUntil:'domcontentloaded'});
        try {
          await page.locator('#loading-overlay').waitFor({state:'hidden', timeout:90000});
        } catch (error) {
          console.error(await page.locator('#loading-overlay').textContent(), await page.evaluate(() => window.saveScope));
          throw error;
        }
        assert.deepEqual(await page.evaluate(() => window.saveScope), {restored:isRestored,collision:false});
        assert.ok(await page.evaluate(() => crossOriginIsolated));
        return page;
      };
      const stablePage = await open('/play/', false);
      const page = await open('/development/', false);
      await page.close();
      const reopened = await open('/development/', true);
      await reopened.close();
      await stablePage.close();
      await (await open('/play/', true)).close();
      console.log(`${engine.name()} ${browser.version()} development title reached, save scope isolated and persisted`);
    } finally { await browser.close(); }
  }
} finally { server.close(); }
