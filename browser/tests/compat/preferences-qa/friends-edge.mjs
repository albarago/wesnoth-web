// Independently drive the rendered Friends controls and check the stock saved acquaintances.
import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {devices, launch, manifest, ocr, startServer, workspace} from './lib.mjs';
const device=process.argv[2]||'desktop';
assert.ok(device in devices,'Choose desktop, phone-portrait or phone-landscape');
const phone=device!=='desktop';
const evidence=join(workspace,'compat/evidence/preferences',manifest.source_commit.slice(0,12),phone?'friends-edges-'+device:'friends-edges');
await mkdir(evidence,{recursive:true});
const server=await startServer();const browser=await launch();
const result={source:manifest.source_commit,browser:browser.version(),device,viewport:devices[device].viewport,mode:phone?'Chromium touch-phone emulation, native DOM editor and touchscreen Done':'isolated desktop Chromium; real SDL mouse, keyboard and persisted preferences',checks:{},errors:[]};
let page;
try{
 const ctx=await browser.newContext({...devices[device],screen:devices[device].viewport,locale:'en-US'});
 await ctx.route('**/*',r=>new URL(r.request().url()).origin===server.origin?r.continue():r.abort());
 page=await ctx.newPage();page.on('pageerror',e=>result.errors.push(e.message));
 await page.addInitScript(()=>{window.friendsInputEvents=[];
  window.addEventListener('pointerdown',e=>{if(e.target.id==='canvas'||e.target.closest?.('#touch-text-editor'))window.friendsInputEvents.push({event:'pointerdown',target:e.target.id||e.target.textContent,pointerType:e.pointerType,trusted:e.isTrusted});},true);
  window.addEventListener('input',e=>{if(e.target.closest?.('#touch-text-editor'))window.friendsInputEvents.push({event:'input',value:e.target.value,trusted:e.isTrusted});},true);
  window.friendsWidgets=new Map();window.friendsTick=0;window.friendsFatal=[];
  window.wesnothPrepareAcceptance=({FS,arguments:args})=>{
   window.friendsFS=FS;args.push('--log-debug=gui/draw','--noaddons','--nosound','--nomusic');window.console.log=window.console.warn=()=>{};
   window.wesnothAcceptanceLog=text=>{
    if(/WML exception|Failed to size window|Aborted\(/.test(text))window.friendsFatal.push(text);
    const m=text.match(/styled_widget\(([^)]+)\) \[([^\]]*)\] impl_draw_background: label '(.*)' size \[(-?\d+),(-?\d+)\|(\d+),(\d+)\]/);
    if(m){const [x,y,w,h]=m.slice(4).map(Number);window.friendsWidgets.set([m[1],m[2],x,y].join(),{type:m[1],id:m[2],label:m[3],x,y,w,h,tick:++window.friendsTick});}
   };
  };
 });
 await page.goto(server.origin);await page.waitForFunction(()=>[...window.friendsWidgets.values()].some(r=>r.id==='preferences'),undefined,{timeout:120000});
 const all=()=>page.evaluate(()=>[...window.friendsWidgets.values()].sort((a,b)=>b.tick-a.tick));
 const entry=async (id,label)=>{
  const rows=await all();const r=rows.find(r=>(id===null||r.id===id)&&(label===undefined||(label instanceof RegExp?label.test(r.label):r.label===label)));
  assert.ok(r,`No widget ${id}/${label}: ${rows.slice(0,14).map(x=>x.id+'/'+x.label)}`);return r;
 };
 async function click(r){const [x,y]=await page.evaluate(r=>{const c=document.querySelector('canvas'),b=c.getBoundingClientRect();return [b.x+(r.x+r.w/2)*b.width/c.width,b.y+(r.y+r.h/2)*b.height/c.height];},r);if(phone)await page.touchscreen.tap(x,y);else{await page.mouse.click(x,y,{delay:100});await page.mouse.move(4,4);}
  await page.waitForTimeout(300);}
 const hit=async(id,label)=>click(await entry(id,label));
 async function openFriends(){await hit('preferences');await hit('label','Multiplayer');await hit(null,'Friends');await entry('friend_name_box');}
 async function type(text){
  await hit('friend_name_box');
  if(phone){
   const editor=page.locator('#touch-text-editor');const input=editor.getByRole('textbox');
   await editor.waitFor({state:'visible',timeout:6000});assert.ok(await input.evaluate(el=>document.activeElement===el));
   const initial=await input.inputValue();await input.fill(text);assert.equal(await input.inputValue(),text);
   result.editorSubmissions??=[];result.editorSubmissions.push({initial,submitted:text});
   if(result.editorSubmissions.length===2)await page.screenshot({path:join(evidence,'native-editor-with-note.png'),scale:'css'});
   await editor.getByRole('button',{name:'Done',exact:true}).tap();await editor.waitFor({state:'detached',timeout:6000});
  }else{await page.keyboard.press('Control+a');await page.keyboard.press('Backspace');await page.keyboard.type(text,{delay:18});}
  await page.waitForTimeout(180);
 }
 async function gameWords(path){
  if(phone){const b=await page.locator('canvas').boundingBox();await page.touchscreen.tap(b.x+2,b.y+2);await page.waitForTimeout(350);}
  await page.screenshot({path,scale:'css'});
  if(!phone)return ocr(path).map(x=>x.text);
  // Text is small on a physical-size phone capture. OCR the actual rendered SDL texture before CSS scaling.
  const texturePath=path.replace(/\.png$/,'-texture.png');const data=await page.evaluate(()=>document.querySelector('canvas').toDataURL('image/png'));
  await writeFile(texturePath,Buffer.from(data.split(',')[1],'base64'));return ocr(texturePath).map(x=>x.text);
 }
 async function add(text,mode='add_friend'){await type(text);await hit(mode);}
 async function file(){return page.evaluate(()=>{
  const w=window.friendsFS.readFile('/userdata/preferences',{encoding:'utf8'});
  return [...w.matchAll(/\[acquaintance\]([\s\S]*?)\[\/acquaintance\]/g)].map(m=>Object.fromEntries([...m[1].matchAll(/(nick|status|notes)="([^"]*)"/g)].map(a=>[a[1],a[2]])));
 });}
 async function persist(){await hit('ok','Close');return await file();}
 function check(name,condition,evidence){result.checks[name]={passed:!!condition,...evidence};assert.ok(condition,name+' '+JSON.stringify(evidence));}
 const note='scout <b>bold</b> & ally';
 await openFriends();await add('Zulu east');await add('Alpha '+note);
 const names=(await all()).filter(r=>r.id==='friend_name');
 const alpha=names.find(r=>r.label.startsWith('Alpha'));
 const zulu=names.find(r=>r.label.startsWith('Zulu')&&r.y>alpha.y);
 check('reverseInsertSortedOnScreen',alpha&&zulu&&alpha.y<zulu.y,{first:alpha,second:zulu});
 const shot=join(evidence,'notes-and-order.png');const rendered=await gameWords(shot);result.renderedNoteOCR=rendered.filter(x=>/Alpha|bold|ally|Zulu/i.test(x));
 const noteLine=rendered.find(x=>x.includes('Alpha')&&x.includes('bold')) || '';
 check('markupDisplayedLiterally',/<b>bold<\/b>/i.test(noteLine.replace(/\s/g,''))&&noteLine.includes('&'),{visibleText:noteLine,sourceNote:note});
 const first=await persist();
 check('originalNotePersisted',first.length===2&&first[0]?.nick==='Alpha'&&first[0].status==='friend'&&first[0].notes===note&&first[1].nick==='Zulu',{saved:first});
 await openFriends();await add('Alpha '+note,'add_ignored');
 const ignored=await persist();check('friendChangedToIgnored',ignored.length===2&&ignored.find(x=>x.nick==='Alpha')?.status==='ignore'&&ignored.find(x=>x.nick==='Alpha')?.notes===note,{saved:ignored});
 await openFriends();await add('Alpha scout restored','add_friend');
 const restored=await persist();check('ignoredChangedBackToFriend',restored.length===2&&restored.find(x=>x.nick==='Alpha')?.status==='friend'&&restored.find(x=>x.nick==='Alpha')?.notes==='scout restored',{saved:restored});
 await openFriends();
 const selected=await entry('friend_name',/^Zulu/);await click(selected);
 // Select a different row before supplying the removal target and a note in the text box.
 const selectedPNG=join(evidence,'different-row-selected.png');const selectedText=await gameWords(selectedPNG);
 check('clickedZuluRowPopulatesEntry',selectedText.some(s=>/Zulu east/i.test(s)),{selection:selected.label,ocr:selectedText.filter(s=>/Zulu/i.test(s))});
 await type('Alpha scout restored');await hit('remove');
 const remaining=await persist();check('typedRemovalOverridesSelectedRow',remaining.length===1&&remaining[0].nick==='Zulu'&&remaining[0].status==='friend'&&remaining[0].notes==='east',{selected:selected.label,typed:'Alpha scout restored',saved:remaining});
 if(phone){
  const events=await page.evaluate(()=>window.friendsInputEvents);const done=events.filter(e=>e.event==='pointerdown'&&e.target==='Done');
  const codes=events.filter(e=>e.event==='input');check('fiveNativeOverlaySubmissions',result.editorSubmissions.length===5&&done.length===5&&done.every(e=>e.trusted&&e.pointerType==='touch')&&codes.length===5&&codes.every(e=>e.trusted),{doneTaps:done,nativeInputs:codes,allGameTaps:events.filter(e=>e.event==='pointerdown'&&e.target==='canvas').length});
 }
 await page.reload();await page.waitForFunction(()=>[...window.friendsWidgets.values()].some(r=>r.id==='preferences'),undefined,{timeout:120000});
 await openFriends();const final=await file();check('survivorAfterReload',final.length===1&&final[0].nick==='Zulu'&&(await all()).some(r=>r.id==='friend_name'&&r.label.startsWith('Zulu')),{saved:final});
 await page.screenshot({path:join(evidence,'survivor-after-reload.png')});
 result.fatal=await page.evaluate(()=>window.friendsFatal);assert.deepEqual(result.errors,[]);assert.deepEqual(result.fatal,[]);result.passed=true;
}catch(e){result.failure=e.message;if(page){await page.screenshot({path:join(evidence,'failure.png')}).catch(()=>{});result.lastWidgets=await page.evaluate(()=>[...window.friendsWidgets.values()].sort((a,b)=>b.tick-a.tick).slice(0,20)).catch(()=>[]);}throw e;}
finally{await writeFile(join(evidence,'result.json'),JSON.stringify(result,null,2)+'\n');await browser.close();await server.stop();}
