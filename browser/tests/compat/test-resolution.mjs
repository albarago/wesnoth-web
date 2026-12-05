// Exercise the stock SDL Preferences widgets; Apple Vision locates visible labels.
import {defaultSite} from '../paths.mjs';
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {chromium} from '../../relay/node_modules/playwright-core/index.mjs';
const {PNG}=createRequire(import.meta.url)('../../relay/node_modules/playwright-core/lib/utilsBundle.js');
const workspace=fileURLToPath(new URL('../',import.meta.url));
const baseline=process.argv.includes('--baseline');
const phone=process.argv.includes('--phone');
const denied=process.argv.includes('--fullscreen-denied');
const retina=process.argv.includes('--retina');
const site=resolve(process.env.WESNOTH_QA_SITE || defaultSite);
const manifest=JSON.parse(await readFile(join(site,'build-manifest.json')));
const directory=join(workspace,'compat/evidence/resolution',manifest.source_commit.slice(0,12),denied?'fullscreen-denied':retina?'retina':'');
await mkdir(directory,{recursive:true});
const png=join(directory,phone?'phone-latest.png':'latest.png');
const ocr=`import Foundation
import Vision
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.usesLanguageCorrection = false
req.recognitionLanguages = ["en-US"]
try VNImageRequestHandler(url: URL(fileURLWithPath:CommandLine.arguments[1])).perform([req])
let lines=req.results!.compactMap { o -> [String:Any]? in
 guard let text=o.topCandidates(1).first?.string else {return nil}
 let b=o.boundingBox
 return ["text":text,"x":b.midX,"y":1-b.midY]
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject:lines))`;
const engineLog=[];
const report={source:manifest.source_commit,mode:baseline?'baseline':phone?'phone':denied?'fullscreen-denied':retina?'retina':'desktop',steps:[],errors:[]};
const server=spawn('python3',[join(workspace,'../serve.py'),'--site',site,'--port','0']);
const stopped=once(server,'exit');
let browser;
const output=join(directory,phone?'phone-result.json':'result.json');
try{
 const [ready]=await once(server.stdout,'data');const origin=ready.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
 browser=await chromium.launch({args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
 report.browser=browser.version();
 const profile=phone?{viewport:{width:390,height:844},screen:{width:390,height:844},hasTouch:true,isMobile:true,deviceScaleFactor:3,userAgent:'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36'}:{viewport:{width:1440,height:900},deviceScaleFactor:retina?2:1};
 const page=await browser.newPage({...profile,locale:'en-US'});
 if(denied){
  // Supply a real Permissions-Policy on this test's HTML response. Chromium denies the fullscreen API itself.
  await page.route(origin+'/',async route=>{
   const response=await route.fetch();
   await route.fulfill({response,headers:{...response.headers(),'permissions-policy':'fullscreen=()'}});
  });
  await page.addInitScript(()=>{
   window.resFullscreenErrors=[];
   document.addEventListener('fullscreenerror',event=>window.resFullscreenErrors.push({time:performance.now(),trusted:event.isTrusted,enabled:document.fullscreenEnabled}));
  });
 }
 if(process.env.WESNOTH_QA_TRACE)await page.addInitScript(()=>{
  const record=(name,args,el)=>{
   if(el.id!=='canvas'||window.resDimensionTrace.length>=120)return;
   window.resDimensionTrace.push({time:performance.now(),name,args,previous:[el.width,el.height],rect:[el.clientWidth,el.clientHeight],stack:new Error().stack.split('\n').slice(2,11)});
  };
  window.resDimensionTrace=[];
  for(const key of ['width','height']){
   const d=Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype,key);
   Object.defineProperty(HTMLCanvasElement.prototype,key,{...d,set(value){record(key,value,this);d.set.call(this,value);}});
  }
  const setter=Element.prototype.setAttribute;
  Element.prototype.setAttribute=function(name,value){if(name==='width'||name==='height')record('setAttribute '+name,value,this);return setter.call(this,name,value);};
 });
 page.on('pageerror',e=>{report.errors.push(e.message);console.log('pageerror',e.message);});
 page.on('console',m=>{engineLog.push(m.text());if(/critical|abort|error|resolution/i.test(m.text()))console.log(m.text().slice(0,180));});
 await page.addInitScript(()=>{window.wesnothPrepareAcceptance=({FS,arguments:args})=>{FS.writeFile('/resolution-observe.lua',`return function() while true do local _,_,info=coroutine.yield() if info.name=='titlescreen' then std_print('RES_TEST_READY');return end end end`);args.push('--plugin=/resolution-observe.lua','--noaddons','--nosound','--nomusic');};window.wesnothAcceptanceLog=text=>{if(text.includes('RES_TEST_READY'))window.resTestReady=true;};});
 await page.goto(origin);await page.waitForFunction(()=>window.resTestReady,undefined,{timeout:90000});
 async function screen(name,keep=false){
  await page.waitForTimeout(430);await page.screenshot({path:png,scale:'css'});
  const image=PNG.sync.read(await readFile(png));
  let textFile=png;
  if(phone){
   // Read the full-resolution rendered SDL texture to locate small labels. The assertions and gutter samples use the visible viewport screenshot.
   const data=await page.evaluate(()=>document.querySelector('#canvas').toDataURL('image/png'));
   if(data.startsWith('data:image/png;')){textFile=join(directory,'phone-ocr.png');await writeFile(textFile,Buffer.from(data.split(',')[1],'base64'));}
  }
  const lines=JSON.parse(execFileSync('swift',['-',textFile],{input:ocr,encoding:'utf8'}));
  const state=await page.evaluate(()=>{
   const c=document.querySelector('#canvas');const b=c.getBoundingClientRect();const a=document.createElement('canvas');a.width=64;a.height=36;const ctx=a.getContext('2d');if(c.width&&c.height)ctx.drawImage(c,0,0,64,36);const pixels=ctx.getImageData(0,0,64,36).data;
   const colors=new Set();let lit=0;for(let i=0;i<pixels.length;i+=4){colors.add((pixels[i]<<16)|(pixels[i+1]<<8)|pixels[i+2]);if(Math.max(pixels[i],pixels[i+1],pixels[i+2])>10)lit++;}
   return {viewport:[innerWidth,innerHeight],backing:[c.width,c.height],dpr:devicePixelRatio,bounds:{x:b.x,y:b.y,w:b.width,h:b.height},colors:colors.size,litFraction:lit/(64*36),background:getComputedStyle(document.body).backgroundColor};
  });
  const b=state.bounds;
  if(phone)for(const row of lines){row.x=(b.x+row.x*b.w)/state.viewport[0];row.y=(b.y+row.y*b.h)/state.viewport[1];}
  const outside=[[0,0],[image.width-1,image.height-1],[Math.floor(b.x/2),Math.floor(image.height/2)],[Math.floor(image.width/2),Math.floor(b.y/2)],[Math.ceil(b.x+b.w+(image.width-b.x-b.w)/2),Math.floor(image.height/2)],[Math.floor(image.width/2),Math.ceil(b.y+b.h+(image.height-b.y-b.h)/2)]].filter(([x,y])=>x>=0&&y>=0&&x<image.width&&y<image.height&&(x<b.x||x>=b.x+b.w||y<b.y||y>=b.y+b.h));
  state.outerPixels=outside.map(([x,y])=>({x,y,rgb:[...image.data.slice((y*image.width+x)*4,(y*image.width+x)*4+3)]}));
  if(process.env.WESNOTH_QA_TRACE){const trace=await page.evaluate(()=>window.resDimensionTrace);await writeFile(join(directory,phone?'phone-canvas-trace.json':'canvas-trace.json'),JSON.stringify(trace,null,2)+'\n');}
  const step={name,...state,labels:lines.map(x=>x.text)};report.steps.push(step);console.log(JSON.stringify(step));if(keep)await writeFile(join(directory,(phone?'phone-':'')+name+'.png'),await readFile(png));return {state,lines};
 }
 async function click(lines,regex){const row=lines.find(r=>regex.test(r.text));assert.ok(row,`Missing ${regex}: ${lines.map(r=>r.text).join(' | ')}`);const size=page.viewportSize();
  if(phone){await page.touchscreen.tap(row.x*size.width,row.y*size.height);return;}
  await page.mouse.move(row.x*size.width,row.y*size.height);await page.waitForTimeout(90);await page.mouse.down();await page.waitForTimeout(130);await page.mouse.up();}
 async function preferences(current){
  await click(current.lines,/^Preferences$/i);
  let next=await screen('preferences');
  await click(next.lines,/^Display$/i);
  return await screen('display',true);
 }
 const isSize=/\b\d{3,4}\s*[x×X]\s*\d{3,4}\b/;
 const fitLabel=/fit to (browser|window)|fit browser/i;
 const selected=line=>isSize.test(line.text.replace(/([x×X])\/(?=\d{2}\b)/, (_, separator)=>`${separator}7`));
 async function options(current,label){
  const row=current.lines.find(selected);
  assert.ok(row,'Missing currently selected resolution');
  await click([row],/.*/);await page.mouse.move(8,8);
  return await screen(label);
 }
 async function choose(current,regex,label){
  const menu=await options(current,'choices-'+label);
  const matches=menu.lines.filter(row=>regex.test(row.text)&&!/pixel scale/i.test(row.text));
  assert.ok(matches.length,`No ${regex} option: ${menu.lines.map(r=>r.text)}`);
  await click([matches.at(-1)],/.*/);
  const shot=await screen(label,true);
  return shot;
 }
 function live(shot){
  assert.ok(shot.state.colors>100&&shot.state.litFraction>0.25,'Canvas was black, empty, or too uniform');
  assert.ok(shot.lines.some(row=>/Preferences|Window size|Campaigns/.test(row.text)),'Missing rendered stock text');
 }
 function centeredFixed(shot,w,h){
  live(shot);const {bounds:b,viewport:[vw,vh],backing,outerPixels}=shot.state;
  assert.ok(backing[0]>=w&&backing[1]>=h&&Math.abs(backing[0]/backing[1]-w/h)<0.01,'Fixed mode cropped or stretched its logical canvas');
  assert.ok(Math.abs(b.w-w)<=1&&Math.abs(b.h-h)<=1,'Displayed game area differs from the selected size');
  assert.ok(Math.abs(b.x-(vw-b.w)/2)<=1&&Math.abs(b.y-(vh-b.h)/2)<=1,'Fixed canvas is off center');
  assert.ok(outerPixels.length>=4&&outerPixels.every(p=>p.rgb.every(v=>v<=3)),'Outer pixels were not black');
 }
 function fitted(shot){
  live(shot);const {bounds:b,viewport:[vw,vh],backing}=shot.state;
  assert.ok(Math.abs(b.w-vw)<=1&&Math.abs(b.h-vh)<=1&&Math.abs(b.x)<=1&&Math.abs(b.y)<=1,'Fit did not fill viewport');
  assert.ok(backing[0]>=vw-1&&backing[1]>=vh-1&&Math.abs(backing[0]/backing[1]-vw/vh)<0.01,'Fit cropped or stretched the live game backing');
 }
 async function verifyPointer(shot,suffix){
  await click(shot.lines,/^Sound$/i);
  const sound=await screen('sound-'+suffix);
  live(sound);assert.ok(sound.lines.some(row=>/sound effects|music volume|turn bell|play music|sound volume/i.test(row.text)),'Pointer did not switch to live Sound settings');
  await click(sound.lines,/^Display$/i);
  const display=await screen('display-'+suffix);
  assert.ok(display.lines.some(row=>/Window size/i.test(row.text)),'Pointer did not return to Display');
  return display;
 }
 function phoneFit(shot){
  const {bounds:b,viewport:[w,h],backing,outerPixels}=shot.state;
  const unit=Math.floor(Math.min(w/16,h/9));const expectedW=16*unit,expectedH=9*unit;
  assert.ok(shot.state.colors>100&&shot.state.litFraction>0.25,'Phone canvas is black');
  assert.ok(Math.abs(b.w-expectedW)<=1.5&&Math.abs(b.h-expectedH)<=1.5&&Math.abs(b.x-(w-b.w)/2)<=1.5&&Math.abs(b.y-(h-b.h)/2)<=1.5,'Phone canvas was not centered 16:9');
  assert.ok(backing[0]>=960&&backing[1]>=540&&Math.abs(backing[0]/backing[1]-16/9)<0.01,'Phone logical resolution is below the engine minimum or distorted');
  assert.ok(outerPixels.length>=2&&outerPixels.every(p=>p.rgb.every(v=>v<=3)),'Phone gutters were not black');
 }
 let shot=await screen('title',phone);
 if(denied){
  assert.equal(await page.evaluate(()=>document.fullscreenEnabled),false,'Policy did not deny fullscreen');
  shot=await preferences(shot);
  const picker=shot.lines.find(row=>isSize.test(row.text));assert.ok(picker,'Window size selector missing');
  await click(shot.lines,/Full screen/i);
  await page.waitForFunction(()=>window.resFullscreenErrors.length>0,undefined,{timeout:8000,polling:'raf'});
  report.denial=await page.evaluate(()=>({events:window.resFullscreenErrors,fullscreen:!!document.fullscreenElement,pickerAttemptMs:performance.now()-window.resFullscreenErrors.at(-1).time}));
  assert.ok(report.denial.events.at(-1).trusted&&!report.denial.fullscreen);
  // Use coordinates captured before requesting fullscreen. The next user action after the browser's denial is the window-size control.
  await click([picker],/.*/);await page.mouse.move(8,8);
  shot=await screen('size-picker-immediately-after-denial',true);
  const option=shot.lines.find(row=>/800\s*[x×X]\s*540/i.test(row.text));
  assert.ok(option,'The window-size selector failed to open following a browser denial');
  await click([option],/.*/);shot=await screen('small-mode-after-denial',true);centeredFixed(shot,800,540);
  shot=await verifyPointer(shot,'after-denial');
  report.outcome={passed:true,smallModeAfterBrowserDeniedFullscreen:true};assert.deepEqual(report.errors,[]);
 }else if(phone){
  phoneFit(shot);
  await click(shot.lines,/^Preferences$/i);
  shot=await screen('portrait-preferences',true);phoneFit(shot);
  assert.ok(shot.lines.some(row=>/Hotkeys|Scroll speed|Accelerated speed|Maximum auto-saves/i.test(row.text)),'Portrait tap did not activate Preferences');
  await page.setViewportSize({width:844,height:390});shot=await screen('landscape-preferences',true);phoneFit(shot);
  await click(shot.lines,/^Display$/i);shot=await screen('landscape-display',true);phoneFit(shot);
  assert.ok(shot.lines.some(row=>/Window size|Fit to browser|Interface theme/i.test(row.text)),'Landscape tap did not select Display settings');
  await click(shot.lines,/^Close$/i);shot=await screen('landscape-title',true);phoneFit(shot);
  await click(shot.lines,/^Campaigns$/i);shot=await screen('landscape-campaigns',true);phoneFit(shot);
  assert.ok(shot.lines.some(row=>/South Guard|Heir to the Throne|Tale of Two Brothers|Burning Suns/i.test(row.text)),'Landscape tap did not select the stock campaigns menu');
  assert.deepEqual(report.errors,[]);report.outcome={passed:true};
 }else{
 if(!baseline)fitted(shot);
 if(retina){
  assert.equal(shot.state.dpr,2);
  assert.deepEqual(shot.state.backing,[2880,1800]);
  await page.screenshot({path:join(directory,'title-2x.png')});
  const cdp=await page.context().newCDPSession(page);
  for(const [density,width,height] of [[1,1440,900],[2,1440,900],[2,2100,1080],[2,1440,900]]){
   await cdp.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:density,mobile:false});
   const scale=density===2&&width<=2048?2:1;
   await page.waitForFunction(([w,h,s])=>innerWidth===w&&innerHeight===h
    &&document.querySelector('canvas').width===w*s
    &&document.querySelector('canvas').height===h*s,[width,height,scale]);
   const metrics=await page.evaluate(()=>{
    const canvas=document.querySelector('canvas');
    const rect=canvas.getBoundingClientRect();
    return {dpr:devicePixelRatio,presentation:[rect.width,rect.height],backing:[canvas.width,canvas.height]};
   });
   assert.equal(metrics.dpr,density);
   assert.deepEqual(metrics.presentation,[width,height]);
   report.steps.push({name:`viewport-${width}x${height}-dpr-${density}`,...metrics});
   if(density===1){
    const {data}=await cdp.send('Page.captureScreenshot',{format:'png'});
    await writeFile(join(directory,'title-1x.png'),Buffer.from(data,'base64'));
   }
  }
  await cdp.detach();
 }
 shot=await preferences(shot);
 const smallPattern=/800\s*[x×X]\s*540/i;
 shot=await choose(shot,smallPattern,'after-small');
 if(baseline){
  await page.waitForTimeout(1000);shot=await screen('after-small-settled',true);
  report.outcome={observedBlack:shot.state.litFraction<0.01,visibleLabels:shot.lines.length};
  assert.ok(report.outcome.observedBlack&&!shot.lines.length,'Baseline did not reproduce the black canvas');
 }else{
  centeredFixed(shot,800,540);
  if(retina)assert.deepEqual(shot.state.backing,[2560,1728]);
  shot=await verifyPointer(shot,'small');
  await click(shot.lines,/^Close$/i);await screen('closed-before-reload');
  await page.reload();await page.waitForFunction(()=>window.resTestReady,undefined,{timeout:90000});
  shot=await screen('fixed-after-reload',true);centeredFixed(shot,800,540);
  shot=await preferences(shot);
  await page.setViewportSize({width:1366,height:800});
  shot=await screen('fixed-after-browser-resize',true);centeredFixed(shot,800,540);
  await click(shot.lines,/Full screen/i);
  await page.waitForFunction(()=>!!document.fullscreenElement,undefined,{timeout:6000});
  shot=await screen('fullscreen',true);fitted(shot);
  await click(shot.lines,/Full screen/i);
  await page.waitForFunction(()=>!document.fullscreenElement,undefined,{timeout:6000});
  shot=await screen('fullscreen-exited',true);centeredFixed(shot,800,540);
  shot=await choose(shot,/1280\s*[x×X]\s*720/i,'larger-fixed');centeredFixed(shot,1280,720);
  shot=await choose(shot,fitLabel,'fit');fitted(shot);
  await page.setViewportSize({width:1024,height:768});shot=await screen('fit-shrunk',true);fitted(shot);
  shot=await verifyPointer(shot,'fit-shrunk');
  await page.setViewportSize({width:1440,height:900});shot=await screen('fit-restored',true);fitted(shot);
  await click(shot.lines,/^Close$/i);shot=await screen('title-after-changes',true);
  assert.ok(shot.lines.some(row=>/^Campaigns$/i.test(row.text))&&!shot.lines.some(row=>/^Window size/i.test(row.text)));
  await click(shot.lines,/^Campaigns$/i);
  const campaignNames=/South Guard|Heir to the Throne|Tale of Two Brothers|Burning Suns/i;
  const campaignDeadline=Date.now()+15000;
  do {
   shot=await screen('campaigns-after-changes',true);
  } while (!shot.lines.some(row=>campaignNames.test(row.text)) && Date.now()<campaignDeadline);
  assert.ok(shot.lines.some(row=>campaignNames.test(row.text)),'Input did not open stock Campaigns chooser');
  if(retina){
   await page.goto(origin+'/?retina=0');
   await page.waitForFunction(()=>window.resTestReady,undefined,{timeout:90000});
   shot=await screen('retina-disabled');
   fitted(shot);
   assert.equal(shot.state.dpr,2);
   assert.deepEqual(shot.state.backing,[1440,900]);
  }
  assert.deepEqual(report.errors,[]);report.outcome={passed:true};
 }
 }
}catch(error){report.failure=error.message;throw error;}finally{await writeFile(join(directory,phone?'phone-engine.log':'desktop-engine.log'),engineLog.join('\n')+'\n');await writeFile(output,JSON.stringify(report,null,2)+'\n');await browser?.close();server.kill();await stopped;}
