import {defaultSite} from '../paths.mjs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFile, writeFile, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from '../../relay/node_modules/playwright-core/index.mjs';

const here=fileURLToPath(new URL('.',import.meta.url));
const smoke=process.argv.includes('--smoke');
const pairs=smoke ? 1 : Number(process.env.BENCH_PAIRS || 5);
const diagnostic=process.env.BENCH_NOSTORE==='1';
const output=join(here,smoke?'bench-smoke.json':diagnostic?'bench-nostore.json':'bench-load.json');
const observer=await readFile(join(here,'bench-first-turn.lua'),'utf8');
const site=(process.env.WESNOTH_QA_SITE || defaultSite);
const serverArgs=diagnostic?[join(here,'../../../utils/dockerbuilds/emscripten/serve_coi.py'),'--host','127.0.0.1','--port','0','--dir',site]:[join(here,'../../serve.py'),'--port','0','--site',site];
const server=spawn('python3',serverArgs,{stdio:['ignore','pipe','pipe']});
const serverExit=once(server,'exit');
const report={mode:smoke?'unthrottled smoke':'25 Mbps downstream and upstream, 50 ms CDP latency',server:diagnostic?'preview no-store diagnostic':'distributed serve.py, normal HTTP validators and browser cache',pairCount:pairs,startedUTC:new Date().toISOString(),seed:73818,site:'production 1.18.8 index + four compiled artifacts',scenario:'offline vanilla multiplayer_Isars_Cross, side 1 local human, sides 2–4 vanilla AI',results:[]};
const flags=['--use-angle=swiftshader','--enable-unsafe-swiftshader'];report.chromiumFlags=flags;
const baseArgs=['--plugin','/userdata/bench.lua','--multiplayer','--scenario','multiplayer_Isars_Cross','--era','era_default','--rng-seed','73818'];
for(const [i,f] of ['Loyalists','Northerners','Rebels','Undead'].entries()) baseArgs.push('--controller',`${i+1}:${i===0?'human':'ai'}`,'--side',`${i+1}:${f}`);
report.fixtureArguments=baseArgs;
try {
  const [ready]=await once(server.stdout,'data');const origin=ready.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  for(let i=1;i<=pairs;i++) {
    const profile=await mkdtemp(join(tmpdir(),'wesnoth-bench-chrome-'));
    const context=await chromium.launchPersistentContext(profile,{headless:true,viewport:{width:1280,height:720},args:flags});
    try {
      const page=context.pages()[0] || await context.newPage();
      const client=await context.newCDPSession(page);await client.send('Network.enable');
      if(!smoke) await client.send('Network.emulateNetworkConditions',{offline:false,latency:50,downloadThroughput:25_000_000/8,uploadThroughput:25_000_000/8,connectionType:'wifi'});
      report.browser=(await client.send('Browser.getVersion')).product;
      await page.addInitScript(({observer,baseArgs})=>{
        window.benchContext='';
        window.wesnothPrepareAcceptance=({FS,arguments:args})=>{
          FS.writeFile('/userdata/bench.lua',observer);
          args.push(...baseArgs);
        };
        window.wesnothAcceptanceLog=line=>{
          if(line.includes('WESNOTH_BENCH_CONTEXT titlescreen'))window.benchContext='fixture launched';
          if(line.includes('WESNOTH_BENCH_HUMAN_TURN_ONE'))window.benchFirstHumanTurn=performance.now();
        };
      },{observer,baseArgs});
      let measuring=null;
      client.on('Network.requestWillBeSent',e=>{if(measuring && e.request.url.startsWith(origin+'/'))measuring.set(e.requestId,{path:new URL(e.request.url).pathname,wireBytes:0,cached:false});});
      client.on('Network.requestServedFromCache',e=>{const r=measuring?.get(e.requestId);if(r)r.cached=true;});
      client.on('Network.responseReceived',e=>{const r=measuring?.get(e.requestId);if(r){r.status=e.response.status;r.cached ||= !!e.response.fromDiskCache;}});
      client.on('Network.loadingFinished',e=>{const r=measuring?.get(e.requestId);if(r)r.wireBytes=e.encodedDataLength;});
      page.on('console',m=>{if(m.text().includes('WESNOTH_BENCH_CONTEXT Dialog')) page.keyboard.press('Enter').catch(()=>{});});
      page.on('pageerror',e=>console.error('browser',e.message));
      if(smoke)page.on('console',m=>{const text=m.text();if(/WESNOTH_BENCH|error|Exception|plugin|unknown|deprecated|initializ|turn/i.test(text)) console.log(text.slice(0,230));});
      for(const cache of smoke?['cold']:['cold','warm']){
        const resources=new Map();measuring=resources;
        const nav=page.goto(origin+'/',{waitUntil:'domcontentloaded',timeout:60000});await nav;
        let sending=false;
        const advance=setInterval(async()=>{
          if(sending)return; sending=true;
          try { if(await page.evaluate(()=>window.benchContext==='fixture launched' && !window.benchFirstHumanTurn)) await page.keyboard.press('Enter'); } catch {}
          finally {sending=false;}
        },250);
        try{await page.waitForFunction(()=>Number.isFinite(window.benchFirstHumanTurn),undefined,{timeout:smoke?45000:480000});}
        catch(e){await page.screenshot({path:join(here,'bench-failure.png')});console.error('failed state',await page.evaluate(()=>({overlay:document.querySelector('#loading-phase')?.textContent,body:document.body.innerText.slice(-300)})));throw e;}finally{clearInterval(advance);}
        const state=await page.evaluate(()=>({ms:window.benchFirstHumanTurn,isolated:crossOriginIsolated,navTiming:performance.getEntriesByType('navigation')[0].toJSON()}));
        const files=[...resources.values()];const record={pair:i,cache,timeToFirstHumanTurnMs:Math.round(state.ms),networkWireBytes:files.reduce((n,r)=>n+r.wireBytes,0),resourceRequests:files.length,resources:files,isolated:state.isolated,finishedUTC:new Date().toISOString()};
        report.results.push(record);await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(record));
        if(smoke)await page.screenshot({path:join(here,'bench-first-turn.png')});
        measuring=null;
      }
    }finally{await context.close();await rm(profile,{recursive:true,force:true});}
  }
}finally{server.kill();await serverExit;}
