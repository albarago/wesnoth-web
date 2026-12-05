import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from '../../relay/node_modules/playwright-core/index.mjs';
const here=fileURLToPath(new URL('.',import.meta.url));
const server=spawn('python3',[join(here,'../../../utils/dockerbuilds/emscripten/serve_coi.py'),'--host','127.0.0.1','--port','0','--dir',process.argv[2]],{stdio:['ignore','pipe','pipe']});
const exited=once(server,'exit');let browser;
try{
 const [line]=await once(server.stdout,'data'), origin=line.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});const page=await browser.newPage({viewport:{width:1280,height:720}});const tracks=[],errors=[];
 page.on('response',r=>{if(r.url().includes('/music/'))tracks.push({name:r.url().split('/').at(-1),status:r.status()});});page.on('pageerror',e=>errors.push(e.message));
 page.on('console',m=>{if(m.text().includes('could not play')) errors.push(m.text());});
 await page.goto(origin+'/replay-acceptance.html',{waitUntil:'domcontentloaded'});
 await page.waitForFunction(()=>['passed','failed'].includes(window.wesnothReplayResult?.status),undefined,{timeout:330000});
 const state=await page.evaluate(()=>({replay:window.wesnothReplayResult,audioCache:Array.from(window.Module?._webAudio?.cache?.keys()||[])}));
 const result={browser:browser.version(),mode:'full-game Wasm unchanged, three lazy-music EM_JS functions, separate opt-in LZ4 pack',tracks,errors,...state};
 await writeFile(join(here,'bench-music-replay.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify({status:state.replay.status,tracks:tracks.length,cached:state.audioCache,errors}));
 assert.equal(state.replay.status,'passed');assert.ok(tracks.some(f=>f.status===200));assert.ok(state.audioCache.length);assert.equal(errors.length,0);
}finally{await browser?.close();server.kill();await exited;}
