// Probe the stock in-game menu, preference persistence and five sort toggles through normal input.
import assert from 'node:assert/strict';
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {chromium} from '../../../relay/node_modules/playwright-core/index.mjs';
import {ocr, parsePrefs} from './lib.mjs';

const phone = process.argv[2] === 'phone';
assert.ok(phone || process.argv[2] === 'desktop');
const origin = 'http://127.0.0.1:8040';
const manifest = await (await fetch(origin + '/build-manifest.json')).json();
const fixture = await readFile(new URL('../fixtures/host-test2-turn2.gz', import.meta.url));
const directory = fileURLToPath(new URL(`../evidence/resolution/${manifest.source_commit.slice(0,12)}/live-game-${phone?'phone':'desktop'}/`, import.meta.url));
await mkdir(directory, {recursive:true});
const viewport = phone ? {width:844,height:390} : {width:1280,height:720};
const report = {source:manifest.source_commit, viewport, phone, fixture:'host-test2-turn2.gz', fixtureSha256:createHash('sha256').update(fixture).digest('hex'), sorts:[], inputs:[], errors:[], passed:false};
const browser = await chromium.launch();
let page;
try {
  const context=await browser.newContext({viewport,screen:viewport,hasTouch:phone,isMobile:phone,deviceScaleFactor:phone?2:1,locale:'en-US'});
  page=await context.newPage();
  page.on('pageerror', e=>report.errors.push(String(e)));
  await page.addInitScript(encoded=>{
    window.drawn=new Map();window.drawCount=0;window.observed=[];
    window.wesnothPrepareAcceptance=({FS,arguments:args})=>{
      window.qaFS=FS;
      FS.mkdirTree('/userdata/saves');FS.writeFile('/userdata/saves/qa-stock-turn.gz',Uint8Array.from(atob(encoded),c=>c.charCodeAt(0)));
      FS.writeFile('/observe.lua',`return function()
        local previous = ''
        while true do
          local _,_,i=coroutine.yield()
          local label=i.name
          if i.name=='Game' and i.turn then label=label..' turn '..i.turn().turn end
          if label~=previous then std_print('LIVE_PREFS '..label);previous=label end
        end
      end`);
      args.push('--load=qa-stock-turn.gz','--plugin=/observe.lua','--noaddons','--nosound','--nomusic','--log-debug=gui/draw');
      window.console.log=window.console.warn=()=>{};
      window.wesnothAcceptanceLog=line=>{
        if(line.includes('LIVE_PREFS'))window.observed.push(line.trim());
        const m=/styled_widget\(([^)]+)\) \[([^\]]*)\] impl_draw_background: label '(.*)' size \[(-?\d+),(-?\d+)\|(\d+),(\d+)\]/.exec(line);
        if(m){const [x,y,w,h]=m.slice(4).map(Number);const r={type:m[1],id:m[2],name:m[3],x,y,w,h,tick:++window.drawCount};window.drawn.set([r.type,r.id,x,y].join(),r);}
      };
    };
  },fixture.toString('base64'));
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  const pause=(ms=500)=>page.waitForTimeout(ms);
  const rows=(since=0)=>page.evaluate(since=>[...window.drawn.values()].filter(r=>r.tick>since).sort((a,b)=>b.tick-a.tick),since);
  const geometry=()=>page.evaluate(()=>{const c=window.Module.canvas,b=c.getBoundingClientRect();return {x:b.x,y:b.y,w:b.width,h:b.height,bw:c.width,bh:c.height};});
  async function tap(x,y){
    if(phone)await page.touchscreen.tap(x,y);
    else await page.mouse.click(x,y,{delay:90});
    await pause();
  }
  async function widget(id, name, since=0){const r=(await rows(since)).find(r=>r.id===id&&(!name||name.test(r.name)));assert.ok(r,`Missing widget ${id} ${name||''}`); const c=await geometry(); await tap(c.x+c.w*(r.x+r.w*.5)/c.bw,c.y+c.h*(r.y+r.h*.5)/c.bh); return r;}
  async function see(name,keep=true){await pause(); const img=await page.evaluate(()=>window.Module.canvas.toDataURL().split(',')[1]);const png=join(directory,'backing.png');await writeFile(png,Buffer.from(img,'base64'));if(keep)await page.screenshot({path:join(directory,name+'.png'),scale:'css'});return ocr(png);}
  async function label(lines,pattern){const r=lines.find(l=>pattern.test(l.text.trim()));assert.ok(r,`Missing ${pattern}: ${lines.map(l=>l.text).join('|')}`);const c=await geometry();await tap(c.x+r.x*c.w,c.y+r.y*c.h);}
  await page.waitForFunction(()=>window.qaFS && window.Module?.canvas?.width,undefined,{timeout:150000});await pause(2200);
  let frame=await see('01-stock-map');
  report.firstScreen=frame.map(l=>l.text);report.contexts=await page.evaluate(()=>window.observed);
  console.log('Map',report.contexts,report.firstScreen.slice(0,22));
  for(let i=0;i<18&&!frame.some(l=>/^Menu$/.test(l.text));i++){const current=frame.map(l=>l.text);console.log('Loading',current.slice(0,12));if(current.some(t=>/^OK$|^Continue$|^Close$/i.test(t)))await label(frame,/^(OK|Continue|Close)$/i);else if(current.length)await page.keyboard.press('Enter');await pause(1100);frame=await see('01-stock-map');}
  // Stock objectives can be a transient click-to-dismiss window without a button.
  let c=await geometry();await tap(c.x+c.w*.21,c.y+c.h*.8);await pause(750);await page.keyboard.press('Space');await pause(750);
  for(let attempt=1;attempt<=3;attempt++){frame=await see('01-stock-map');const mr=frame.find(l=>/^Menu$/i.test(l.text));assert.ok(mr,'No map menu button');c=await geometry();const x=c.x+mr.x*c.w,y=c.y+mr.y*c.h;if(attempt===1)await tap(x,y);else if(phone){await page.touchscreen.tap(x,y);await pause(100);await page.touchscreen.tap(x,y);}else{await page.mouse.dblclick(x,y,{delay:85});}await pause(550);frame=await see('02-game-menu');if(frame.some(l=>/^Preferences/i.test(l.text))||(await rows()).some(r=>/^(Preferences|Save Game)/i.test(r.name))){report.menuInput=attempt===1?'single':'double';break;}}
  report.menu=frame.map(l=>l.text);console.log('Menu',report.menu);
  const prefItem=(await rows()).find(r=>/^Preferences/i.test(r.name));assert.ok(frame.some(l=>/^Preferences/i.test(l.text))||prefItem,'The in-game Menu did not offer Preferences');
  if(prefItem)await widget(prefItem.id,/^Preferences/i);else await label(frame,/^Preferences/i);frame=await see('03-live-preferences');report.preferenceInput='single';if(phone&&!frame.some(l=>/^General$/i.test(l.text))){if(prefItem){const c=await geometry(),x=c.x+(prefItem.x+prefItem.w*.5)*c.w/c.bw,y=c.y+(prefItem.y+prefItem.h*.5)*c.h/c.bh;await page.touchscreen.tap(x,y);await pause(100);await page.touchscreen.tap(x,y);}else{const r=frame.find(l=>/^Preferences/i.test(l.text));assert.ok(r);const c=await geometry();await page.touchscreen.tap(c.x+r.x*c.w,c.y+r.y*c.h);await pause(100);await page.touchscreen.tap(c.x+r.x*c.w,c.y+r.y*c.h);}frame=await see('03-live-preferences');report.preferenceInput='double';}
  assert.ok(frame.some(l=>/^General$/i.test(l.text))); report.inputs.push('In-game Menu > Preferences');
  await widget('label',/^General$/i);
  const startingPrefs=await page.evaluate(()=>{try{return window.qaFS.readFile('/userdata/preferences',{encoding:'utf8'})}catch{return ''}});
  report.before= parsePrefs(startingPrefs).disable_auto_moves??'no (stock default)';
  await widget('disable_auto_moves');
  await widget('label', /^Hotkeys$/i);
  await see('04-hotkeys');
  const getActions = async()=>{const all=await rows();const header=all.find(w=>w.id==='sort_0');const bottom=all.find(w=>w.id==='btn_add_hotkey')??all.find(w=>w.type==='button'&&/Add Hotkey/i.test(w.name));return all.filter(w=>w.id==='lbl_desc'&&w.y>header.y&&w.y<(bottom?.y??9999)).sort((a,b)=>a.y-b.y).map(w=>w.name);};
  for(let sort=0;sort<5;sort++){
    const id='sort_'+sort;const before=await getActions();await widget(id);const first=await getActions();await widget(id);const second=await getActions();
    assert.ok(first.length>=4&&second.length>=4,`Sort ${sort} lost the list`);
    assert.notDeepEqual(first,second,`Sort ${sort} did not change visible ordering when toggled`);
    const evidence={id,before:before.slice(0,5),afterFirst:first.slice(0,5),afterSecond:second.slice(0,5)};report.sorts.push(evidence);console.log('Sorted',id,evidence.afterFirst[0],evidence.afterSecond[0]);
  }
  await see('05-sorted');
  await widget('ok', /Close/i);frame=await see('06-resumed-map');assert.ok(frame.some(l=>/^Menu$/i.test(l.text)), 'Unable to return to map');
  const saved=await page.evaluate(()=>window.qaFS.readFile('/userdata/preferences',{encoding:'utf8'}));report.storedAfter=parsePrefs(saved).disable_auto_moves;
  assert.equal(report.storedAfter, ['yes','true'].includes(report.before)?'no':'yes');
  await label(frame,/^Actions$/i);frame=await see('07-action-menu');report.actions=frame.map(l=>l.text);console.log('Actions',report.actions);
  assert.ok(frame.some(l=>/^(Recruit|Recall|Next Unit|Undo|Redo)$/i.test(l.text)), 'Actions did not open on the resumed map');
  await page.keyboard.press('Escape');frame=await see('08-map-after-actions');
  assert.ok(frame.some(l=>/^Menu$/i.test(l.text))&&frame.some(l=>/^Actions$/i.test(l.text)));
  report.inputs.push('Closed Preferences','Opened Actions','Dismissed Actions on the resumed map');
  report.contexts=await page.evaluate(()=>window.observed);assert.deepEqual(report.errors,[]);report.passed=true;
}catch(error){report.failure=error.message;console.error(error.message);if(page){await page.screenshot({path:join(directory,'last.png')}).catch(()=>{});report.lastDrawn=await page.evaluate(()=>[...window.drawn.values()].slice(-22)).catch(()=>[]);report.contexts=await page.evaluate(()=>window.observed).catch(()=>[]);}process.exitCode=1;}
finally{await writeFile(join(directory,'result.json'),JSON.stringify(report,null,2)+'\n');await browser.close();}
