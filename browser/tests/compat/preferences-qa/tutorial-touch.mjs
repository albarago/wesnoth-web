// Focused proof: in the Tutorial's first turn, does a single touch tap on the theme Menu button work,
// or does the first tap only dismiss an intended blocking layer (objectives popup / narration)?
// Every tap records a backing-canvas frame (PNG + OCR) before and after, DOM touch/mouse event counts,
// and recent GUI2 widget-log entries. Usage: node tutorial-touch.mjs phone-portrait|phone-landscape
import {chromium} from '../../../relay/node_modules/playwright-core/index.mjs';
import {writeFile, mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {startServer, manifest, outDir, ocr} from './lib.mjs';

const device = process.argv[2] || 'phone-landscape';
const viewport = device === 'phone-portrait' ? {width: 390, height: 844} : {width: 844, height: 390};
const dir = join(outDir, 'tutorial-touch-' + device); await mkdir(dir, {recursive: true});
const steps = []; let n = 0;
const server = await startServer(), browser = await chromium.launch({args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
let page;
const save = () => writeFile(join(dir, 'steps.json'), JSON.stringify({source: manifest.source_commit, device, viewport, steps}, null, 1) + '\n');
try {
  const ctx = await browser.newContext({viewport, screen: viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2, locale: 'en-US'});
  await ctx.route('**/*', r => new URL(r.request().url()).origin === server.origin ? r.continue() : r.abort());
  page = await ctx.newPage();
  await page.addInitScript(() => {
    window.widgets = new Map(); window.drawTick = 0; window.ev = [];
    const rec = e => { window.ev.push([e.type, Math.round(performance.now())]); if (window.ev.length > 400) window.ev.shift(); };
    for (const t of ['touchstart', 'touchend', 'touchmove', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'mousemove', 'click']) addEventListener(t, rec, {capture: true, passive: true});
    window.wesnothPrepareAcceptance = ({FS, arguments: args}) => { args.push('--log-debug=gui/draw', '--noaddons'); console.log = console.warn = () => {};
      window.wesnothAcceptanceLog = t => { const m = t.match(/styled_widget\(([^)]+)\) \[([^\]]*)\] impl_draw_background: label '(.*)' size \[(-?\d+),(-?\d+)\|(\d+),(\d+)\]/);
        if (m) { const [x, y, w, h] = m.slice(4).map(Number); const r = {type: m[1], id: m[2], name: m[3], x, y, w, h, tick: ++window.drawTick}; window.widgets.set([r.type, r.id, x, y].join(), r); } }; };
  });
  await page.goto(server.origin);
  await page.waitForFunction(() => Array.from(window.widgets.values()).some(v => v.id === 'preferences'), undefined, {timeout: 180000});
  await page.waitForTimeout(700);
  const settle = ms => page.waitForTimeout(ms);
  const tick = () => page.evaluate(() => window.drawTick);
  const rows = s => page.evaluate(s => Array.from(window.widgets.values()).filter(r => r.tick > s).sort((a, b) => b.tick - a.tick), s);
  const cv = () => page.evaluate(() => { const c = document.querySelector('canvas'), b = c.getBoundingClientRect(); return {bw: c.width, bh: c.height, x: b.x, y: b.y, w: b.width, h: b.height}; });
  const toCss = async (r, f = .5) => { const c = await cv(); return [c.x + (r.x + r.w * f) * c.w / c.bw, c.y + (r.y + r.h / 2) * c.h / c.bh]; };
  const frame = async name => { const url = await page.evaluate(() => document.querySelector('canvas').toDataURL('image/png')); const f = join(dir, `${String(++n).padStart(2, '0')}-${name}.png`);
    await writeFile(f, Buffer.from(url.split(',')[1], 'base64')); const L = ocr(f); return {file: f.split('/').pop(), lines: L, text: L.map(l => l.text.trim())}; };
  const classify = t => ({
    narration: t.some(x => /spacebar to continue|Click a mouse button/i.test(x)),
    selectCharacter: t.some(x => /Select Character|Who do you want/i.test(x)),
    objectives: t.some(x => /You will learn the basics|^Victory:$|Destroy a fierce enemy/i.test(x)),
    gameMenuOpen: t.some(x => /^Save Game$/.test(x)) && t.some(x => /^Load Game$|^Preferences$/.test(x)),
    saveDialog: t.some(x => /^Save Game$/.test(x)) && t.some(x => /^(Save|Cancel)$/.test(x)) && !t.some(x => /^Load Game$/.test(x)),
    prefsDialog: t.some(x => /^Preferences$/.test(x)) && t.some(x => /^(General|Hotkeys|Display)$/.test(x)),
    endTurn: t.some(x => /^End Turn$/i.test(x)),
  });
  const tapCss = async (x, y) => { await page.touchscreen.tap(x, y); };
  // One instrumented step: pre frame, action, wait, post frame.
  const step = async (label, action, wait = 1500) => {
    const pre = await frame(label + '-pre'); const t0 = await tick(); const e0 = await page.evaluate(() => window.ev.length);
    const what = await action(pre); await settle(wait);
    const post = await frame(label + '-post');
    const evs = await page.evaluate(n => window.ev.slice(n).map(e => e[0]), e0);
    const widgetsDrawn = (await rows(t0)).filter(r => r.type !== 'image' && r.type !== 'spacer').map(r => `${r.type}[${r.id}]=${r.name.slice(0, 30)}`).slice(0, 12);
    const s = {label, action: what, pre: {frame: pre.file, state: classify(pre.text)}, post: {frame: post.file, state: classify(post.text)}, domEvents: evs.join(','), widgetsDrawnAfter: widgetsDrawn,
      postText: post.text.slice(0, 18)};
    steps.push(s); console.log(label.padEnd(28), JSON.stringify(s.pre.state), '->', JSON.stringify(s.post.state), what?.note || '', '|', s.domEvents); await save(); return {pre, post, s, st: s.post.state};
  };
  const ocrRow = (fr, re) => fr.lines.find(l => re.test(l.text.trim()));
  const tapOcr = re => async fr => { const m = ocrRow(fr, re); if (!m) return {note: `no OCR match ${re}`}; const c = await cv(); const x = c.x + m.x * c.w, y = c.y + m.y * c.h; await tapCss(x, y); return {note: `tap ${m.text} @${x.toFixed(0)},${y.toFixed(0)}`}; };
  const doubleOcr = re => async fr => { const m = ocrRow(fr, re); if (!m) return {note: `no OCR match ${re}`}; const c = await cv(); const x = c.x + m.x * c.w, y = c.y + m.y * c.h; await tapCss(x, y); await settle(120); await tapCss(x, y); return {note: `DOUBLE tap ${m.text} @${x.toFixed(0)},${y.toFixed(0)}`}; };

  // ---- reach the tutorial through the stock dialogs (widget-log targets) ----
  let t = await tick(); const camp = (await rows(0)).find(r => r.id === 'campaign'); await tapCss(...await toCss(camp)); await settle(1500);
  const tut = (await rows(t)).find(r => /Tutorial/.test(r.name)); if (tut) { await tapCss(...await toCss(tut)); await settle(400); }
  const play = (await rows(t)).find(r => r.type === 'button' && r.id === 'ok'); await tapCss(...await toCss(play)); await settle(6000);
  // Intended blocking layers, answered one recorded step at a time: narration (single tap, seconds apart), Select Character (Konrad + OK)
  let answeredSelect = false, cleanFrames = 0;
  for (let i = 0; i < 24; i++) {
    const fr = await frame('state'); const st = classify(fr.text);
    if (st.selectCharacter) {
      if (ocrRow(fr, /^Konrad$/)) await step('select-konrad-' + i, tapOcr(/^Konrad$/), 700);
      const ok = (await rows(0)).find(r => r.type === 'button' && r.id === 'ok');
      await step('select-ok-' + i, async () => { await tapCss(...await toCss(ok)); return {note: 'tap OK (widget log)'}; }, 2500); answeredSelect = true; cleanFrames = 0;
    } else if (st.narration) {
      cleanFrames = 0; await step('narration-single-tap-' + i, async () => { const c = await cv(); await tapCss(c.x + c.w * 0.25, c.y + c.h * 0.85); return {note: 'single tap on map (narration says "Click a mouse button")'}; }, 3000);
    } else { cleanFrames = st.endTurn ? cleanFrames + 1 : 0; if (answeredSelect && cleanFrames >= 2) break; await settle(2500); }
  }
  // ---- the question: Menu with whatever layer is up, single taps several seconds apart ----
  const r1 = await step('menu-single-tap-1', tapOcr(/^Menu$/), 2000);
  let open = r1.st.gameMenuOpen;
  if (!open) { await settle(4000); const r2 = await step('menu-single-tap-2-after-4s', tapOcr(/^Menu$/), 2000); open = r2.st.gameMenuOpen; }
  if (!open) { await settle(4000); const r3 = await step('menu-single-tap-3-after-4s', tapOcr(/^Menu$/), 2000); open = r3.st.gameMenuOpen; }
  // Save Game from the opened menu with one tap
  if (open) {
    { const fr = await frame('menu-open'); const o = ocrRow(fr, /^Save Game$/); const c = await cv();
      const logged = (await rows(0)).filter(r => r.name === 'Save Game').map(r => ({tick: r.tick, css: [c.x + (r.x + r.w / 2) * c.w / c.bw, c.y + (r.y + r.h / 2) * c.h / c.bh].map(v => Math.round(v))}));
      steps.push({label: 'save-row-target-comparison', ocrCss: o ? [Math.round(c.x + o.x * c.w), Math.round(c.y + o.y * c.h)] : null, widgetLogEntries: logged.slice(0, 4), note: 'widget-log keeps the last drawn position per (type,id,x,y); droplist rows that are not redrawn keep older coordinates'}); }
    const s1 = await step('save-row-single-tap', tapOcr(/^Save Game$/), 2000);
    if (s1.st.saveDialog) {
      const c = await step('save-dialog-cancel', tapOcr(/^Cancel$/), 1500);
    }
  }
  // ---- after all layers dismissed: single tap again (control) and a true double tap ----
  const clean = await frame('clean-check');
  const cls = classify(clean.text);
  if (cls.gameMenuOpen || cls.saveDialog || cls.prefsDialog) await page.keyboard.press('Escape'), await settle(800);
  const r4 = await step('menu-single-tap-clean', tapOcr(/^Menu$/), 2000);
  if (r4.st.gameMenuOpen) {
    const p = await step('preferences-row-single-tap', tapOcr(/^Preferences$/), 2000);
    if (p.st.prefsDialog) await step('prefs-close-single-tap', tapOcr(/^Close$/), 1500);
  }
  const r5pre = await frame('pre-double-check');
  if (classify(r5pre.text).gameMenuOpen) { await page.keyboard.press('Escape'); await settle(800); }
  await step('menu-double-tap-clean', doubleOcr(/^Menu$/), 2000);
} finally { await save().catch(() => {}); await browser.close(); await server.stop(); console.log('wrote', join(dir, 'steps.json')); }
