import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from '../../../../relay/node_modules/playwright-core/index.mjs';
import {defaultSite} from '../../../paths.mjs';
import { createAdmission } from '../admission.mjs';

// Private integration test only. Uses the actual packaged shell and binaries, never production counters.
test('voluntary counters through normal menu, explicit abort, and unsupported startup', {timeout:150000}, async t => {
  const site = path.resolve(process.env.WESNOTH_QA_SITE || defaultSite);
  const commit = JSON.parse(fs.readFileSync(path.join(site, 'build-manifest.json'))).source_commit;
  const release = `wesnoth-web-1.18.8-${commit.slice(0, 12)}`;
  const tmp = fs.mkdtempSync('/tmp/wcompat-');
  const dbPath = path.join(tmp, 'counts.db');
  const current = path.join(tmp, release); fs.mkdirSync(current);
  let target;
  const server = http.createServer((req, res) => {
    if (req.url.split('?')[0] === '/' || req.url.startsWith('/maintenance/')) {
      const upstream = http.request({host:'127.0.0.1', port:target, path:req.url, method:req.method, headers:req.headers}, response => {
        res.writeHead(response.statusCode, response.headers); response.pipe(res);
        res.on('close', () => response.destroy());
      });
      upstream.on('error', () => res.destroy()); req.pipe(upstream); return;
    }
    if (!/^\/(wesnoth\.(js|wasm|data|data\.js)|music\/[a-f0-9]{64}\.ogg)$/.test(req.url)) { res.writeHead(404); res.end(); return; }
    const file = path.join(site, req.url.slice(1));
    res.writeHead(200, {'Content-Type':req.url.endsWith('.wasm')?'application/wasm':req.url.endsWith('.js')?'text/javascript':'application/octet-stream','Content-Length':fs.statSync(file).size});
    const stream = fs.createReadStream(file); stream.pipe(res); res.on('close', () => stream.destroy());
  });
  await new Promise(r => server.listen(0,'127.0.0.1',r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const gateway = createAdmission({origin, siteDir:site, current, compatibilityDB:dbPath, port:0,
    controlSocket:path.join(tmp,'sock'), marker:path.join(tmp,'closed')});
  t.after(async () => { await gateway.close(); server.closeAllConnections(); await new Promise(r=>server.close(r)); fs.rmSync(tmp,{recursive:true,force:true}); });
  target = (await gateway.start()).port;
  const endpoint = origin + '/maintenance/compatibility';
  assert.equal((await fetch(endpoint)).status,405);
  assert.equal((await fetch(endpoint,{method:'POST',headers:{origin:'https://other.example'}})).status,403);
  const volunteer = origin + '/?compatibility=1';
  const ordinary = await (await fetch(origin)).text();
  assert.match(ordinary,/wesnoth-maintenance-notice/);
  assert.ok(!ordinary.includes('Share counts this launch'));
  const html = await (await fetch(volunteer)).text();
  const head = await fetch(volunteer,{method:'HEAD'});
  assert.equal(Number(head.headers.get('content-length')),Buffer.byteLength(html));
  assert.equal((await fetch(volunteer,{headers:{'If-None-Match':head.headers.get('etag')}})).status,304);
  const browser = await chromium.launch({args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  t.after(() => browser.close());
  const excluded = await browser.newPage();
  await excluded.route('**/wesnoth.*',route=>route.abort());
  await excluded.goto(volunteer);
  assert.equal(await excluded.locator('#compat-title').count(),0); await excluded.close();
  const phoneOrMac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15';
  async function page(unsupported = false) {
    const tab = await browser.newPage({userAgent:phoneOrMac});
    await tab.addInitScript(flag => {
      Object.defineProperty(navigator,'webdriver',{get:()=>false});
      if(flag) Object.defineProperty(WebAssembly,'Suspending',{value:undefined});
    },unsupported);
    await tab.goto(volunteer,{waitUntil:'domcontentloaded'}); return tab;
  }
  const unsupported = await page(true);
  await unsupported.getByRole('button',{name:'Cancel'}).click();
  assert.equal(fs.existsSync(dbPath),false);
  await unsupported.getByRole('button',{name:'Compatibility report'}).click();
  await unsupported.getByRole('button',{name:'Share counts this launch'}).click();
  function rows(){const db=new DatabaseSync(dbPath,{readOnly:true});try{return db.prepare('SELECT * FROM counts ORDER BY event').all();}finally{db.close();}}
  async function until(predicate){for(let i=0;i<100;i++){if(fs.existsSync(dbPath)&&predicate(rows()))return;await new Promise(r=>setTimeout(r,50));}assert.fail('Missing expected aggregate');}
  await until(all=>all.some(r=>r.event==='unsupported_jspi'));
  assert.ok(rows().filter(r=>r.event!=='tab_connection').every(r=>r.chip==='unknown'&&r.system==='macos'&&r.browser==='safari'&&r.major==='27'));
  await unsupported.close();
  const tab=await page(); await tab.getByRole('checkbox').check(); await tab.getByRole('button',{name:'Share counts this launch'}).click();
  await tab.waitForFunction(()=>document.querySelector('#loading-overlay').dataset.stage==='ready',undefined,{timeout:90000});
  await until(all=>all.some(r=>r.event==='menu_ready'&&r.chip==='apple-silicon-self-reported'));
  await tab.evaluate(()=>window.dispatchEvent(new ErrorEvent('error',{error:new WebAssembly.RuntimeError('private trap detail')})));
  await until(all=>all.some(r=>r.event==='wasm_trap'&&r.n===1));
  await tab.evaluate(()=>{Module.onAbort('test string must never persist');Module.onAbort('same abort');});
  await until(all=>all.some(r=>r.event==='runtime_abort'&&r.n===1));
  assert.ok(rows().every(r=>!['runtime_failure','startup_failure'].includes(r.event)));
  assert.ok(rows().some(r=>r.event==='tab_connection'&&r.system==='macos_or_ipados'&&r.chip==='unknown'));
  assert.ok(!fs.readFileSync(dbPath).includes('Intel Mac OS'));
  assert.ok(!fs.readFileSync(dbPath).includes('test string'));
  const before = rows().filter(r=>r.event==='tab_connection').reduce((n,r)=>n+r.n,0);
  const stream = await fetch(origin + '/maintenance/session',{headers:{'user-agent':phoneOrMac,'Sec-GPC':'1'}});
  await stream.body.cancel();
  assert.equal(rows().filter(r=>r.event==='tab_connection').reduce((n,r)=>n+r.n,0),before);
  await tab.close({runBeforeUnload:false});
  const closing=await page(); await closing.getByRole('button',{name:'Share counts this launch'}).click();
  await closing.waitForFunction(()=>document.querySelector('#loading-overlay').dataset.stage==='ready',undefined,{timeout:90000});
  await closing.evaluate(()=>{document.querySelector('#loading-overlay').dataset.stage='save-error';});
  await until(all=>all.some(r=>r.event==='save_failure'));
  await closing.evaluate(()=>{document.querySelector('#loading-overlay').dataset.stage='stopped';});
  await until(all=>all.some(r=>r.event==='clean_quit'));
  await closing.close({runBeforeUnload:false});
});
