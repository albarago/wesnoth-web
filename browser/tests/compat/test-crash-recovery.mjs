// Real browser abort/reload test with isolated profiles and the actual IDBFS implementation.
import {defaultSite} from '../paths.mjs';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from '../../relay/node_modules/playwright-core/index.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const site=await realpath(process.argv[2] || process.env.WESNOTH_QA_SITE || defaultSite);
const out=resolve(process.argv[3] || join(root,'compat/evidence/crash-recovery'));
const shellArg=process.argv.find(a=>a.startsWith('--shell='));
const shell=shellArg ? await readFile(shellArg.slice(8),'utf8') : null;
await mkdir(out,{recursive:true});
const server=spawn('python3',[join(root,'../serve.py'),'--site',site,'--port','0'],{stdio:['ignore','pipe','ignore']});
const exited=once(server,'exit');
const [address]=await once(server.stdout,'data');
const origin=address.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
const browser=await chromium.launch({args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-renderer-backgrounding']});
const report={source:JSON.parse(await readFile(join(site,'build-manifest.json'))).source_commit,
  shellOverride:!!shell,checks:[],errors:[]};
const deadline=setTimeout(()=>browser.close().catch(()=>{}),180000);
try {
  for (const viewport of [{width:1280,height:800},{width:390,height:844}]) {
    const context=await browser.newContext({viewport});
    const dialogs=[];
    const open=async()=>{
      const page=await context.newPage();
      page.on('dialog',async d=>{dialogs.push(d.type());await d.dismiss();});
      page.on('pageerror',e=>{if(!e.message.includes('Controlled recovery assertion')) report.errors.push(e.message);});
      if(shell) await page.route(origin+'/',route=>route.fulfill({status:200,
        headers:{'Content-Type':'text/html','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'},body:route.request().method()==='HEAD'?'':shell}));
      await page.addInitScript(()=>{
        window.qaWakeReleases=0;
        Object.defineProperty(navigator,'wakeLock',{configurable:true,value:{request:async()=>({
          released:false,addEventListener(){},release(){this.released=true;window.qaWakeReleases++;return Promise.resolve();}
        })}});
        window.qaDocument=crypto.randomUUID();window.qaWrites=0;
        // Count real save transactions, whichever code path starts them.
        const transaction=IDBDatabase.prototype.transaction;
        IDBDatabase.prototype.transaction=function(stores,mode,...rest){
          if(mode==='readwrite') window.qaWrites++;
          return transaction.call(this,stores,mode,...rest);
        };
        window.wesnothPrepareAcceptance=({FS})=>{
          window.qaFS=FS;
        };
      });
      await page.goto(origin,{waitUntil:'domcontentloaded'});
      return page;
    };
    const ready=page=>page.locator('#loading-overlay').waitFor({state:'hidden',timeout:70000});
    const page=await open();await ready(page);
    await page.evaluate(async()=>{
      qaFS.writeFile('/userdata/recovery-marker','committed before abort');
      qaFS.mkdirTree('/userdata/data/add-ons/Crash_Recovery_Qa');
      qaFS.writeFile('/userdata/data/add-ons/Crash_Recovery_Qa/_main.cfg','# controlled recovery marker\n');
      await Module.persistUserData();
    });
    // Exercise the actual play-mode toggle so abort cleanup must leave fullscreen
    // and release its wake lock before hiding the play controls.
    await page.locator('#play-display-toggle').click();
    await page.waitForFunction(()=>!!document.fullscreenElement && !!window.qaFS);
    await page.waitForTimeout(100);
    const writes=await page.evaluate(()=>qaWrites);
    assert.ok(writes>0,'The write counter must see the save made before the crash');
    await page.evaluate(()=>{try {abort('Controlled recovery assertion');}catch{}});
    await page.locator('#session-action').waitFor({state:'visible'});
    await page.waitForFunction(()=>!document.fullscreenElement && qaWakeReleases>0);
    const state=await page.evaluate(async()=>({
      stage:document.querySelector('#loading-overlay').dataset.stage,
      heading:document.querySelector('#loading-message').textContent,
      button:document.querySelector('#session-action').textContent,
      focused:document.activeElement===document.querySelector('#session-action'),
      trackHidden:document.querySelector('#loading-bar-track').hidden,
      amountHidden:document.querySelector('#loading-amount').hidden,
      canWrite:await Module.persistUserData().then(()=>true,()=>false),writes:qaWrites,
      document:qaDocument,buttonBottom:document.querySelector('#session-action').getBoundingClientRect().bottom,
      width:document.documentElement.scrollWidth
    }));
    assert.equal(state.stage,'crashed');assert.equal(state.heading,'Wesnoth stopped unexpectedly');
    assert.equal(state.button,'Reload game');assert.equal(state.focused,true);
    assert.equal(state.trackHidden,true);assert.equal(state.amountHidden,true);
    assert.equal(state.canWrite,false);assert.equal(state.writes,writes);
    assert.ok(state.buttonBottom<=viewport.height && state.width<=viewport.width+1);
    await page.screenshot({path:join(out,`crashed-${viewport.width}.png`)});
    await page.locator('#session-action').click();
    await page.waitForFunction(old=>window.qaDocument!==old,state.document);
    await ready(page);
    const retained=await page.evaluate(()=>({save:qaFS.readFile('/userdata/recovery-marker',{encoding:'utf8'}),
      addon:qaFS.readFile('/userdata/data/add-ons/Crash_Recovery_Qa/_main.cfg',{encoding:'utf8'})}));
    assert.equal(retained.save,'committed before abort');assert.match(retained.addon,/controlled recovery marker/);
    assert.deepEqual(dialogs,[],'Crash reload must not show the normal active-game leave prompt');
    // Preserve the profile lock on a crash; closing the failed tab safely hands it off.
    await page.evaluate(()=>{try {abort('Controlled recovery assertion');}catch{}});
    const waiting=await open();
    await waiting.waitForFunction(()=>document.querySelector('#loading-overlay').dataset.stage==='waiting-tab');
    assert.equal(await waiting.evaluate(()=>!!window.qaFS),false);
    await page.close();await ready(waiting);
    assert.equal(await waiting.evaluate(()=>qaFS.readFile('/userdata/recovery-marker',{encoding:'utf8'})),retained.save);
    report.checks.push({viewport,crashRecoveryButton:true,progressHidden:true,noAbortFlush:true,
      reloadWithoutPrompt:true,savedDataRetained:true,profileLockHandoff:true,fullscreenExited:true,wakeLockReleased:true});
    await context.close();
  }
  assert.deepEqual(report.errors,[]);report.passed=true;
  await writeFile(join(out,'result.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report));
} finally {clearTimeout(deadline);await browser.close();server.kill();await exited;}
