// Drive the stock Advanced slider from a fresh profile. Each checkpoint is obtained from a real
// canvas draw, and the preference file is read only after Close returns to the title screen.
import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {openProfile, launch, startServer, parsePrefs, ocr, workspace, manifest, release} from './lib.mjs';

const server = await startServer();
const browser = await launch();
const devices = process.argv.slice(2);
try {
  for (const device of devices.length ? devices : ['desktop','phone-landscape']) {
    assert.ok(['desktop','phone-landscape'].includes(device));
    const output = join(workspace,'compat/evidence/resolution',manifest.source_commit.slice(0,12),'font-roundtrip-'+device);
    await mkdir(output,{recursive:true});
    const session = await openProfile(browser,server.origin,device,{label:'font-roundtrip-'+device});
    const report = {source:manifest.source_commit,release,engine:'Chromium',browser:browser.version(),device,steps:[]};
    let sequence = 0;
    try {
      const {page} = session;
      // The private hook only enables normal engine draw diagnostics. No game preferences are seeded.
      await page.addInitScript(() => {
        window.roundtrip = {events:[],seq:0};
        const mount = window.wesnothPrepareAcceptance;
        window.wesnothPrepareAcceptance = container => {
          mount(container); container.arguments.push('--log-debug=gui/draw','--nosound','--nomusic');
          window.console.log = window.console.warn = () => {};
          const logger=window.wesnothAcceptanceLog;
          window.wesnothAcceptanceLog = message => {
            logger(message);
            const match = message.match(/styled_widget\(([^)]+)\) \[([^\]]*)\] impl_draw_background: label '(.*)' size \[(-?\d+),(-?\d+)\|(\d+),(\d+)\]/);
            if (!match) return;
            const [,type,id,text,x,y,w,h] = match;
            if(!['pref_name','value','setter','ok','preferences'].includes(id)) return;
            window.roundtrip.events.push({type,id,text,x:+x,y:+y,w:+w,h:+h,seq:++window.roundtrip.seq});
            if (window.roundtrip.events.length>1600) window.roundtrip.events.splice(0,300);
          };
        };
      });
      const rows = async () => page.evaluate(() => window.roundtrip.events);
      const snap = async (label,keep=true) => {
        await page.waitForTimeout(260);
        const state = await page.evaluate(() => {const c=document.querySelector('canvas'),b=c.getBoundingClientRect();return {bw:c.width,bh:c.height,x:b.x,y:b.y,w:b.width,h:b.height,frame:c.toDataURL('image/png').split(',')[1]};});
        const file=join(output,'current-frame.png');await writeFile(file,Buffer.from(state.frame||'','base64'));delete state.frame;
        const labels=ocr(file);
        if(keep){const n=String(++sequence).padStart(2,'0');await page.screenshot({path:join(output,n+'-'+label+'.png'),scale:'css'});report.steps.push({label,geometry:state,visible:labels.map(r=>r.text)});}
        return {labels,state};
      };
      const point=(s,r)=>[s.state.x+s.state.w*r.x,s.state.y+s.state.h*r.y];
      const pick=(s,re,first=true)=>{const hits=s.labels.filter(l=>re.test(l.text.trim()));return first?hits[0]:hits.at(-1);};
      const tap = async (s,re,first=true) => {const r=pick(s,re,first);assert.ok(r,`Missing ${re}: ${s.labels.map(l=>l.text).join(' / ')}`);await session.tapAt(...point(s,r));};
      const isTitle = s=>!!pick(s,/^Campaigns$/i)&&!!pick(s,/^Quit$/i)&&!pick(s,/^Hotkeys$/i);
      const readScale = async () => parsePrefs(await session.prefsText()).font_scale;
      const openFont = async () => {
        let s=await snap('title',false);assert.ok(isTitle(s),'Preferences was already open');await tap(s,/^Preferences$/i);s=await snap('general',false);await tap(s,/^Advanced$/i);
        s=await snap('advanced',false);
        for(let i=0;i<10&&!pick(s,/font size scale/i);i++){
          const from=point(s,{x:.57,y:.60}),to=point(s,{x:.57,y:.45});
          if(session.touch) await session.drag(...from,...to);else{await page.mouse.move(...from);await page.mouse.wheel(0,75);}
          s=await snap('scroll-list',false);
        }
        await tap(s,/font size scale/i);
        return await snap('font-options');
      };
      const adjust = async (from,to) => {
        let s=await openFont();
        const label=pick(s,/font size scale/i);
        const sameRow=s.labels.filter(r=>Math.abs(r.y-label.y)<.019&&r.x>label.x).map(r=>r.text);
        assert.ok(sameRow.includes(String(from)),`Expected UI ${from}, saw ${sameRow}`);
        const y=label.y*s.state.bh;
        const slider=(await rows()).reverse().filter(r=>r.id==='setter'&&r.type==='slider'&&r.y>y&&r.y<y+90).sort((a,b)=>b.seq-a.seq)[0];
        assert.ok(slider,`No drawn slider for font row at ${y}`);
        const frac=(from-80)/70;const knob=8;
        const by=(slider.y+slider.h/2)/s.state.bh;
        const a=point(s,{x:(slider.x+knob+(slider.w-2*knob)*frac)/s.state.bw,y:by});
        const b=point(s,{x:(slider.x+(to===150?slider.w+8:-8))/s.state.bw,y:by});
        await session.drag(...a,...b);s=await snap('slider-'+to);
        const near=s.labels.find(r=>r.text.trim()===String(to)&&Math.abs(r.y-label.y)<.04);
        const latest=(await rows()).reverse().find(r=>r.id==='value'&&r.text===String(to)&&Math.abs(r.y-y)<35);
        assert.ok(near||latest,`Slider did not visibly reach ${to}`);
        report.steps.at(-1).drawnValue=to;
        if(!pick(s,/^Close$/i)){
          const left=pick(s,/^General$/i);assert.ok(left);
          // The outer scrollbar sits just inside the right edge of the stock Preferences dialog.
          // Its horizontal position comes from the actual title label, mirrored across the canvas.
          const pref=pick(s,/^Preferences$/i);assert.ok(pref);
          const leftEdge=pref.x0-0.012;
          const scrollX=1-leftEdge-0.015;
          const a=point(s,{x:scrollX,y:.47}),b=point(s,{x:scrollX,y:.90});
          await session.drag(...a,...b);s=await snap('scrolled-to-close-'+to);
        }
        await tap(s,/^Close$/i,false);
        s=await snap('closed-'+to);assert.ok(isTitle(s),'Close did not return to title');
        assert.equal(await readScale(),String(to),'Value written by game after actual Close');
        report.steps.at(-1).savedScale=await readScale();
        // The engine calls FS.syncfs after writing preferences. Reload without forcing a test-side flush.
        await page.waitForTimeout(1600);await page.reload({waitUntil:'domcontentloaded'});
        await page.waitForFunction(()=>window.qa?.ready,undefined,{timeout:120000});
        s=await snap('reloaded-'+to);assert.ok(isTitle(s));assert.equal(await readScale(),String(to));
        report.steps.at(-1).reloadedScale=await readScale();
        console.log(device,from+'→'+to,'verified after Close and browser reload');
      };
      await session.boot(); await adjust(100,150); await adjust(150,80);
      const after=await openFont();const label=pick(after,/font size scale/i);assert.ok(after.labels.some(r=>r.text.trim()==='80'&&Math.abs(r.y-label.y)<.04),'Reopened slider did not read 80');
      report.errors=session.errors;report.externalRequests=session.blocked;assert.deepEqual(report.errors,[]);assert.deepEqual(report.externalRequests,[]);report.passed=true;
    } catch(error){report.passed=false;report.failure=error.message;process.exitCode=1;console.error(device,error.stack);}
    finally {await writeFile(join(output,'result.json'),JSON.stringify(report,null,2)+'\n');await session.close();}
  }
} finally {await browser.close();await server.stop();}
