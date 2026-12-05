import {defaultSite} from '../paths.mjs';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from '../../relay/node_modules/playwright-core/index.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const {fixtureArguments, chromiumFlags} = JSON.parse(await readFile(join(here, 'bench-load.json'), 'utf8'));
const sameProcess = process.argv.includes('--same-process');
const throttledPrime = process.argv.includes('--throttle-prime');
const output = join(here, sameProcess ? (throttledPrime ? 'bench-pair-detail.json' : 'bench-revalidation.json') : 'bench-return.json');
const profile = await mkdtemp(join(tmpdir(), 'wesnoth-return-'));
const server = spawn('python3', [join(here, '../../serve.py'), '--port', '0', '--site', (process.env.WESNOTH_QA_SITE || defaultSite)]);
const stopped = once(server, 'exit');
const observer = `return function()
    local previous = 0
    while true do
        local _, context, info = coroutine.yield()
        if info.name == "titlescreen" and previous == 0 then
            std_print("WESNOTH_RETURN_STARTED")
        elseif info.name == "Game" and info.turn and context.save_game then
            local turn = info.turn().turn
            if turn ~= previous then
                std_print("WESNOTH_RETURN_TURN " .. turn)
                previous = turn
            end
            if turn >= 2 then return end
        end
    end
end`;
const report = {dateUTC:new Date().toISOString(), profile:sameProcess ? 'one process and tab, immediate same-URL navigation' : 'one temporary persistent directory, Chromium shut down and relaunched between visits', visits:[]};

const launch = () => chromium.launchPersistentContext(profile, {headless:true, viewport:{width:1280,height:720},args:chromiumFlags});
async function measure(origin, returning, existingContext) {
  const context = existingContext || await launch();
  try {
    const page = context.pages()[0];
    const session = await context.newCDPSession(page);
    await session.send('Network.enable');
    if (returning || throttledPrime) await session.send('Network.emulateNetworkConditions', {offline:false, latency:50, downloadThroughput:25_000_000/8, uploadThroughput:25_000_000/8, connectionType:'wifi'});
    const resources = new Map();
    session.on('Network.requestWillBeSent', ({requestId, request}) => {
      if (request.url.startsWith(origin + '/')) resources.set(requestId, {path:new URL(request.url).pathname, bytes:0});
    });
    session.on('Network.responseReceived', ({requestId, response}) => {
      const row = resources.get(requestId);
      if (row) {row.visibleStatus=response.status; row.fromDiskCache=!!response.fromDiskCache;}
    });
    session.on('Network.responseReceivedExtraInfo', ({requestId, statusCode, headers}) => {
      const row = resources.get(requestId);
      if (row) {row.wireStatus=statusCode; row.cacheControl=Object.entries(headers).find(([key])=>key.toLowerCase()==='cache-control')?.[1] ?? null;}
    });
    session.on('Network.requestServedFromCache', ({requestId}) => {const row=resources.get(requestId);if(row)row.servedFromCacheEvent=true;});
    session.on('Network.loadingFinished', ({requestId, encodedDataLength}) => {const row=resources.get(requestId);if(row)row.bytes=encodedDataLength;});
    await page.addInitScript(({observer, fixtureArguments}) => {
      window.benchTurns = {};
      window.wesnothPrepareAcceptance = ({FS, arguments:args}) => {
        FS.writeFile('/userdata/bench.lua', observer);
        let prefs = '';
        if (FS.analyzePath('/userdata/preferences').exists) prefs = FS.readFile('/userdata/preferences',{encoding:'utf8'});
        FS.writeFile('/userdata/preferences', 'confirm_end_turn="no"\n' + prefs.replace(/^\s*confirm_end_turn\s*=.*$/gm,''));
        args.push(...fixtureArguments);
      };
      window.wesnothAcceptanceLog = line => {
        if(line.includes('WESNOTH_RETURN_STARTED')) window.benchStarted=true;
        const m=line.match(/WESNOTH_RETURN_TURN (\d+)/);
        if(m && !(m[1] in window.benchTurns)) window.benchTurns[m[1]]=performance.now();
      };
      window.addEventListener('pointerdown', e=>{if(window.benchTurns[1] && !window.benchClick)window.benchClick={time:performance.now(),x:e.clientX,y:e.clientY,trusted:e.isTrusted};},true);
    }, {observer,fixtureArguments});
    await page.goto(origin, {waitUntil:'domcontentloaded'});
    let pending=false;
    const objectives = setInterval(async()=>{
      if(pending)return;
      pending=true;
      try { if(await page.evaluate(()=>window.benchStarted && !window.benchTurns[1])) await page.keyboard.press('Enter'); }
      catch {} finally {pending=false;}
    },250);
    try { await page.waitForFunction(()=>!!window.benchTurns[1],undefined,{timeout:240000}); }
    finally {clearInterval(objectives);}
    const nav = await page.evaluate(async()=>{
      const databases = await indexedDB.databases();
      const db = await new Promise((resolve,reject)=>{const open=indexedDB.open('EM_PRELOAD_CACHE');open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});
      const stores=[...db.objectStoreNames];
      const metadata=await new Promise((resolve,reject)=>{const req=db.transaction('METADATA').objectStore('METADATA').getAll();req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
      db.close();
      return {turnOneMs:window.benchTurns[1],packageResults:window.Module.preloadResults,databases,stores,metadata};
    });
    const events=[...resources.values()];
    const row={visit:returning?(sameProcess?'same-process reload (25 Mbps, 50 ms)':'relaunch (25 Mbps, 50 ms)'):(throttledPrime?'prime (25 Mbps, 50 ms)':'prime (unthrottled)'),...nav,resources:events,bytes:events.reduce((n,e)=>n+e.bytes,0)};
    if(returning && !sameProcess){
      await page.mouse.click(1194,716);
      try{await page.waitForFunction(()=>!!window.benchTurns[2],undefined,{timeout:90000});}
      catch(e){await page.screenshot({path:join(here,'bench-return-failure.png')});throw e;}
      const input=await page.evaluate(()=>({pointer:window.benchClick,turnOneToPointerMs:window.benchClick.time-window.benchTurns[1],pointerToTurnTwoMs:window.benchTurns[2]-window.benchClick.time,turnTwoMs:window.benchTurns[2]}));
      assert.equal(input.pointer?.trusted, true);
      row.input=input;
      await page.screenshot({path:join(here,'bench-return-turn2.png')});
    }
    const entries=Object.values(row.packageResults);
    assert.equal(entries.length,1);
    assert.equal(entries[0].fromCache,returning);
    assert.equal(events.some(r=>r.path==='/wesnoth.data'),!returning);
    assert.ok(row.metadata.length);
    console.log(JSON.stringify(row));
    await session.detach();
    return row;
  } finally {if(!existingContext) await context.close();}
}
try {
  const [ready]=await once(server.stdout,'data');
  const origin=ready.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const existingContext = sameProcess ? await launch() : null;
  try {
    for(const returning of [false,true]) {
      report.visits.push(await measure(origin,returning,existingContext));
      await writeFile(output, JSON.stringify(report,null,2)+'\n');
    }
  } finally {if(existingContext) await existingContext.close();}
} finally {
  server.kill(); await stopped; await rm(profile,{recursive:true,force:true});
}
