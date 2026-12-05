import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { chromium } from '../../relay/node_modules/playwright-core/index.mjs';

const archive = process.argv[2];
if (!archive) throw Error('Pass the self-host tar.gz');
const root = basename(archive, '.tar.gz');
const temp = mkdtempSync(join(tmpdir(), 'wesnoth-selfhost-'));
let server, closed, browser;
try {
  execFileSync('tar', ['-xzf',archive,'-C',temp,root+'/site',root+'/serve.py']);
  server = spawn('python3',[join(temp,root,'serve.py'),'--port','0'], {stdio:['ignore','pipe','pipe']});
  closed = once(server,'exit');
  const [started] = await Promise.race([once(server.stdout,'data'),closed.then(() => { throw Error('Archive site did not start'); })]);
  const origin = new URL(started.toString().trim().split(' ').at(-1)).origin;
  browser = await chromium.launch({args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  const page = await browser.newPage();
  const fetched = new Map(), errors = [];
  page.on('response', response => { const url=new URL(response.url()); if(url.origin===origin) fetched.set(url.pathname,response.status()); });
  page.on('pageerror', e => errors.push(String(e)));
  await page.addInitScript(() => { window.wesnothPrepareAcceptance = ({FS}) => { window.selfHostFS = FS; }; });
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(() => window.selfHostFS?.analyzePath('/data/core/_main.cfg').exists, undefined, {timeout:180000});
  await page.waitForFunction(() => {
    const canvas = document.querySelector('canvas');
    if (!canvas || canvas.width < 320 || canvas.height < 200) return false;
    const sample = document.createElement('canvas'); sample.width=32; sample.height=24;
    const context=sample.getContext('2d'); context.drawImage(canvas,0,0,32,24);
    const pixels=context.getImageData(0,0,32,24).data; const colors = new Set();
    for(let i=0;i<pixels.length;i+=4) colors.add((pixels[i]<<16)|(pixels[i+1]<<8)|pixels[i+2]);
    return colors.size>12;
  },undefined,{timeout:180000});
  for (const file of ['/','/wesnoth.js','/wesnoth.wasm','/wesnoth.data','/wesnoth.data.js']) assert.equal(fetched.get(file),200,file);
  const facts = await page.evaluate(() => ({isolated:crossOriginIsolated,canvas:[Module.canvas.width,Module.canvas.height],hasStockMap:selfHostFS.analyzePath('/data/multiplayer/scenarios/4p_Isars_Cross.cfg').exists}));
  assert.ok(facts.isolated && facts.hasStockMap);
  await page.locator('#loading-overlay').waitFor({state:'hidden',timeout:30000});
  await page.waitForTimeout(3000); // Allow title UI transitions to settle before recording visible state.
  const screenshot = process.argv[3]; if(screenshot) await page.screenshot({path:screenshot});
  console.log(JSON.stringify({archive:basename(archive),origin,browser:browser.version(),...facts,drawnCanvas:true,siteResourceHTTP:Object.fromEntries(fetched),pageErrors:errors},null,2));
} finally {
  await browser?.close();
  if(server){server.kill(); await closed;}
  rmSync(temp,{recursive:true,force:true});
}
