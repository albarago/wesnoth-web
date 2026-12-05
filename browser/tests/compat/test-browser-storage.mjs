// Use the local project preview by default. --live uses the deployed HTML and asset routes.
// Use a fresh Chromium profile and the actual bundled IDBFS implementation for every tab.
import {defaultSite} from '../paths.mjs';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {readFile, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {chromium, webkit} from '../../relay/node_modules/playwright-core/index.mjs';

const output = process.argv[2];
assert.ok(output, 'Supply a JSON result path');
const live = process.argv.includes('--live');
const base = live ? 'https://wesnoth.monterrosa-audio.com' : 'http://127.0.0.1:8040';
const source = fileURLToPath(new URL('../../../',import.meta.url));
const shell = 'utils/dockerbuilds/emscripten/index.html';
const candidate = await readFile(join(process.env.WESNOTH_QA_SITE || defaultSite, 'index.html'), 'utf8');
const old = live ? null : execFileSync('git',['-C',source,'show',`6c6e901c001e:${shell}`],{encoding:'utf8'});
const safari = process.argv.includes('--webkit');
const browser = safari ? await webkit.launch() : await chromium.launch({args:['--enable-unsafe-swiftshader','--disable-renderer-backgrounding']});
const ctx = await browser.newContext();
ctx.setDefaultTimeout(60000);
const verified = {origin:base,live,engine:safari?'WebKit':'Chromium'};
try {
  async function open(label, {legacy=false, noLocks=false, populateFails=false}={}) {
    const page = await ctx.newPage();
    if (live) page.on('request',request=>{
      if (new URL(request.url()).pathname==='/maintenance/session') verified.leaseRequested=true;
    });
    await page.addInitScript(({noLocks, populateFails}) => {
      if (noLocks) Object.defineProperty(navigator, 'locks', {value:undefined});
      if (populateFails) {
        const open = IDBFactory.prototype.open;
        IDBFactory.prototype.open = function(name,version) {
          if(name === '/userdata') throw new DOMException('Test storage denied','SecurityError');
          return open.apply(this,arguments);
        };
      }
      window.wesnothPrepareAcceptance = ({FS}) => {
        window.savedMarker = name => FS.analyzePath(`/userdata/${name}`).exists && FS.readFile(`/userdata/${name}`,{encoding:'utf8'});
        window.commitMarker = async name => { FS.writeFile(`/userdata/${name}`,name); await Module.persistUserData(); };
      };
    }, {noLocks, populateFails});
    if (!live) await page.route(url=>url.pathname === '/', route => route.fulfill({status:200,headers:{'content-type':'text/html','cross-origin-opener-policy':'same-origin','cross-origin-embedder-policy':'require-corp'},body:route.request().method()==='HEAD'?'':legacy?old:candidate}));
    await page.goto(`${base}/?tab=${label}`,{waitUntil:'domcontentloaded'});
    return page;
  }
  async function ready(page) { await page.waitForFunction(()=>typeof window.savedMarker === 'function'); }
  async function state(page, label) { await page.waitForFunction(label => document.querySelector('#loading-message').textContent.includes(label), label); }
  async function commit(page,key) { await page.evaluate(key=>window.commitMarker(key),key); }
  async function has(page,keys) {
    for(const key of keys) assert.equal(await page.evaluate(key=>window.savedMarker(key),key),key);
  }
  async function assets(page) { return page.evaluate(()=>Array.from(document.scripts).filter(s=>s.src).map(s=>new URL(s.src).pathname)); }
  const original = await open('old',{legacy:!live});
  await ready(original); await commit(original,'saved-before-upgrade');
  assert.ok(await original.evaluate(()=>window.crossOriginIsolated));
  verified.crossOriginIsolated=true;
  const active = await open('new');
  await state(active,live?'Waiting to open':'older Wesnoth tab');
  assert.equal(await active.evaluate(()=>!!window.savedMarker),false);
  await commit(original,'saved-while-new-waited');
  await original.close(); await ready(active);
  const keys=['saved-before-upgrade','saved-while-new-waited'];
  await has(active,keys);
  if(!live) verified.legacyUpgradeRetainsCommittedData=true;
  verified.upgradedVersion=await active.evaluate(async()=>new Promise((resolve,reject)=>{const r=indexedDB.open('/userdata');r.onsuccess=()=>{resolve(r.result.version);r.result.close();};r.onerror=()=>reject(r.error);}));
  assert.equal(verified.upgradedVersion,22);
  const waiting = await open('waiting'); await state(waiting,'Waiting to open');
  assert.deepEqual(await assets(waiting),[]); verified.waitingTabLoadedNoGameScripts=true;
  await commit(active,'saved-with-tab-queued'); keys.push('saved-with-tab-queued');
  await active.close(); await ready(waiting); await has(waiting,keys); verified.tabCloseHandoff=true;
  const queued = await open('crash-handoff'); await state(queued,'Waiting to open');
  await commit(waiting,'saved-before-crash'); keys.push('saved-before-crash');
  if (safari) {
    await waiting.close();
  } else {
    const cdp = await ctx.newCDPSession(waiting); const crashed=waiting.waitForEvent('crash');
    cdp.send('Page.crash').catch(()=>{}); await crashed; await waiting.close();
    verified.rendererCrashHandoff=true;
  }
  await ready(queued); await has(queued,keys);
  await commit(queued,'saved-after-crash'); keys.push('saved-after-crash');
  await queued.reload({waitUntil:'domcontentloaded'}); await ready(queued); await has(queued,keys); verified.reloadHandoff=true;
  const unsupported=await open('unsupported',{noLocks:true});
  await state(unsupported,'Unable to start'); assert.deepEqual(await assets(unsupported),[]); assert.match(await unsupported.locator('#loading-phase').innerText(),/Web Locks/);
  await unsupported.close(); verified.unsupportedBrowserFailsClosed=true;
  await queued.close();
  const inaccessible=await open('denied',{populateFails:true}); await state(inaccessible,'Unable to start');
  assert.equal(await inaccessible.evaluate(()=>!!window.savedMarker),false);
  assert.equal(await inaccessible.evaluate(()=>Module.persistUserData().then(()=>true,()=>false)),false);
  await inaccessible.close(); verified.failedStorageReadBlocksEngineAndWrite=true;
  const final=await open('final'); await ready(final); await has(final,keys); verified.saves=keys;
  if (live) {
    assert.ok(verified.leaseRequested, 'The live game did not request its deployment lease');
    // IDBFS population completes long before the remainder of the 400 MB game
    // package downloads on a fresh profile. Use the normal game's cold-start limit.
    await final.locator('#loading-overlay').waitFor({state:'hidden',timeout:600000});
    verified.finishedLoadingAtTitle=true;
  }
  await writeFile(output,JSON.stringify(verified,null,2)+'\n'); console.log(verified);
} finally { await browser.close(); }
