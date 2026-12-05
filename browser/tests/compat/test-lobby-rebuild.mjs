// Isolated stock-protocol fixture: delete a displayed game, then reopen the lobby before its next UI refresh.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {gzipSync,gunzipSync} from 'node:zlib';
import {mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from '../../relay/node_modules/playwright-core/index.mjs';
const root=fileURLToPath(new URL('../',import.meta.url));
const site=await realpath(process.argv[2]);const out=resolve(process.argv[3]);
const baseline=process.argv.includes('--baseline');await mkdir(out,{recursive:true});
const server=spawn('python3',[join(root,'../serve.py'),'--site',site,'--port','0'],{stdio:['ignore','pipe','ignore']});
const exited=once(server,'exit');const [address]=await once(server.stdout,'data');
const origin=address.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
const browser=await chromium.launch({args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-renderer-backgrounding']});
const report={source:JSON.parse(await readFile(join(site,'build-manifest.json'))).source_commit,baseline,logs:[],sent:[],received:[]};
const deadline=setTimeout(()=>browser.close().catch(()=>{}),100000);
const map=(await readFile(join(root,'../../data/multiplayer/maps/2p_The_Freelands.map'),'utf8')).trim();
const game=id=>`[game]\nid="${id}"\nname="Recovery ${id}"\nmp_era="era_default"\nmp_scenario="multiplayer_The_Freelands"\nmap_data="${map}"\n[slot_data]\nvacant="2"\nmax="2"\n[/slot_data]\n[/game]\n`;
let send,removed=false,reopened=false,crashed=false;
try {
  const page=await browser.newPage({viewport:{width:1280,height:800}});
  page.on('console',m=>{
    const text=m.text();if(/REBUILD_QA|Assertion failed/.test(text))console.log(text);if(/lobby|REBUILD_QA|assert|Abort/i.test(text)) report.logs.push(text.slice(0,1500));
    if(text.includes('REBUILD_QA_REOPENED')) reopened=true;
    if(/Assertion failed: shown.size\(\) == get_item_count\(\)/.test(text)) crashed=true;
    if(!removed && send && /debug lobby:.*-> 2/.test(text)) {
      removed=true;
      send('[gamelist_diff]\n[change_child]\nindex="0"\n[gamelist]\n[delete_child]\nindex="1"\n[game]\n[/game]\n[/delete_child]\n[/gamelist]\n[/change_child]\n[/gamelist_diff]\n');
    }
  });
  page.on('pageerror',e=>{report.logs.push(e.message);if(e.message.includes('shown.size()')) crashed=true;});
  await page.routeWebSocket('**/*',route=>{
    assert.match(route.url(),/\/relay\/127\.0\.0\.1\/15000$/,'Only the private fixture may receive a connection');
    let pending=Buffer.alloc(0),greeted=false;
    send=doc=>{report.sent.push(doc.replace(/map_data="[\s\S]*?"/g,'map_data="fixture"').slice(0,1000));const payload=gzipSync(doc);const size=Buffer.alloc(4);size.writeUInt32BE(payload.length);route.send(Buffer.concat([size,payload]));};
    route.onMessage(message=>{
      pending=Buffer.concat([pending,Buffer.from(message)]);
      if(!greeted && pending.length>=4){pending=pending.subarray(4);greeted=true;route.send(Buffer.from([0,0,0,42]));send('[version]\nversion="1.18.8"\n[/version]\n');}
      while(greeted && pending.length>=4){const size=pending.readUInt32BE();if(pending.length<size+4)break;
        const doc=gunzipSync(pending.subarray(4,size+4)).toString();pending=pending.subarray(size+4);report.received.push(doc.slice(0,1000));
        if(doc.includes('[version]'))send('[mustlogin]\n[/mustlogin]\n');
        else if(doc.includes('[login]')){send('[join_lobby]\n[/join_lobby]\n');send('[gamelist]\n'+game(111)+game(222)+'[/gamelist]\n[user]\nname="RecoveryQa"\n[/user]\n');}
        else if(doc.includes('[refresh_lobby]'))send('[gamelist]\n'+game(111)+'[/gamelist]\n[user]\nname="RecoveryQa"\n[/user]\n');
      }
    });
  });
  await page.addInitScript(()=>{
    window.wesnothPrepareAcceptance=({FS,arguments:args})=>{
      FS.writeFile('/lobby-rebuild-qa.lua',`return function()
        local state = 'waiting'
        local launched = false
        local previous
        while true do
          local _, context, info = coroutine.yield()
          if previous ~= info.name then std_print('REBUILD_QA_CONTEXT '..info.name);previous = info.name end
          if info.name == 'titlescreen' and not launched then
            launched = true;context.play_multiplayer({})
          elseif info.name == 'Multiplayer Lobby' then
            local list = wml.get_child(info.game_list(), 'gamelist')
            local count = 0
            for _, node in ipairs(list or {}) do if node[1] == 'game' then count = count + 1 end end
            if state == 'waiting' and count == 1 then
              std_print('REBUILD_QA_CREATE_AFTER_DELETE')
              context.create({}); state = 'cancel'
            elseif state == 'reopen' then
              std_print('REBUILD_QA_REOPENED');state = 'done'
            end
          elseif info.name == 'Multiplayer Create' and state == 'cancel' then
            context.quit({});state = 'reopen'
          end
        end
      end`);
      args.push('--server=127.0.0.1','--username=RecoveryQa','--nosound','--nomusic','--log-debug=lobby','--plugin=/lobby-rebuild-qa.lua');
    };
  });
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  const until=Date.now()+80000;while(!reopened && !crashed && Date.now()<until)await page.waitForTimeout(100);
  report.deletedDisplayedGame=removed;report.reopened=reopened;report.assertion=crashed;
  await page.screenshot({path:join(out,'lobby.png')});
  await writeFile(join(out,'result.json'),JSON.stringify(report,null,2)+'\n');
  assert.ok(removed,'Fixture did not observe two CLEAN displayed games before deletion');
  if(baseline){assert.equal(crashed,true,'Baseline did not reproduce the reported assertion');assert.equal(reopened,false);}
  else {assert.equal(crashed,false,'Rebuilt lobby aborted');assert.equal(reopened,true,'Lobby did not reopen');}
  console.log(JSON.stringify({source:report.source,baseline,removed,reopened,crashed,passed:true}));
} finally {clearTimeout(deadline);await browser.close();server.kill();await exited;}
