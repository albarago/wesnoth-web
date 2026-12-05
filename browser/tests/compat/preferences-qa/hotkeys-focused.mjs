// Focused Hotkeys QA (Preferences > Hotkeys): stock Ctrl+P at title, add J / Ctrl+Shift+J / F8 and
// actuate each at the title, conflict reassignment (No then Yes), category filter, Clear deactivates,
// Defaults restores stock Ctrl+P in the same session. Esc and a touch tap cancel capture;
// a physical mouse button creates a binding. Phone text entry uses #touch-text-editor + Done.
// Pin the build: WESNOTH_QA_SITE=/path/to/site node hotkeys-focused.mjs desktop|phone-landscape
// Output: runs/<release>-<sha>/hotkeys-focused-<device>.json (+ shots/hk-*). Exit 1 on any fail, 2 on harness error.
import {chromium} from '../../../relay/node_modules/playwright-core/index.mjs';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {startServer, manifest, outDir, release, ocr} from './lib.mjs';

const device = process.argv[2] || 'desktop';
if (!process.env.WESNOTH_QA_SITE) console.warn('WARNING: WESNOTH_QA_SITE not set; using the default local build.');
const expectSha = process.env.EXPECT_SHA; if (expectSha && !manifest.source_commit.startsWith(expectSha)) { console.error(`site is ${manifest.source_commit}, expected ${expectSha}`); process.exit(2); }
const phone = device.startsWith('phone');
const viewport = phone ? (device === 'phone-portrait' ? {width: 390, height: 844} : {width: 844, height: 390}) : {width: 1440, height: 900};
const outFile = join(outDir, `hotkeys-focused-${device}.json`);
const T0 = Date.now(), results = [], errors = [], blocked = [], otherDialogs = [];
let page, ctx;
const rec = (id, status, ev = {}, repro) => { results.push({id, status, ...ev, ...(repro && status !== 'pass' ? {repro} : {})}); console.log(status.padEnd(8), id, status !== 'pass' ? JSON.stringify(ev).slice(0, 400) : ''); };
const save = async (extra = {}) => writeFile(outFile, JSON.stringify({release, source: manifest.source_commit, device, viewport, elapsedMs: Date.now() - T0, blocked, errors,
  fatal: page ? await page.evaluate(() => window.fatal).catch(() => []) : [], results, otherDialogs, ...extra}, null, 1) + '\n');

const server = await startServer();
const browser = await chromium.launch({args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
let harnessError = false;
try {
  ctx = await browser.newContext({viewport, screen: viewport, hasTouch: phone, isMobile: phone, deviceScaleFactor: phone ? 2 : 1, locale: 'en-US'});
  await ctx.route('**/*', r => { const u = new URL(r.request().url()); if (u.origin === server.origin || u.protocol === 'data:' || u.protocol === 'blob:') return r.continue(); blocked.push(r.request().url()); return r.abort(); });
  page = await ctx.newPage(); page.on('pageerror', e => errors.push(e.message)); page.on('crash', () => errors.push('page crashed'));
  await page.addInitScript(() => {
    window.widgets = new Map(); window.drawTick = 0; window.fatal = [];
    window.wesnothPrepareAcceptance = ({FS, arguments: args}) => {
      window.testFS = FS; args.push('--log-debug=gui/draw', '--noaddons');
      window.console.log = window.console.warn = () => {};
      window.wesnothAcceptanceLog = t => {
        if (/WML exception|Failed to size window|Aborted\(/.test(t)) window.fatal.push(t.slice(0, 300));
        const m = t.match(/styled_widget\(([^)]+)\) \[([^\]]*)\] impl_draw_background: label '(.*)' size \[(-?\d+),(-?\d+)\|(\d+),(\d+)\]/);
        if (m) { const [x, y, w, h] = m.slice(4).map(Number); const r = {type: m[1], id: m[2], name: m[3], x, y, w, h, tick: ++window.drawTick}; window.widgets.set([r.type, r.id, x, y].join(), r); }
      };
    };
  });
  await page.goto(server.origin);
  await page.waitForFunction(() => Array.from(window.widgets.values()).some(v => v.id === 'preferences'), undefined, {timeout: 150000});
  await page.waitForTimeout(800);

  // ---- helpers (labels in the stock draw log are truncated to 15 chars) ----------------
  const P = s => s.slice(0, 15);
  const settle = (ms = 300) => page.waitForTimeout(ms);
  const tick = () => page.evaluate(() => window.drawTick);
  const rows = (since = 0) => page.evaluate(s => Array.from(window.widgets.values()).filter(r => r.tick > s).sort((a, b) => b.tick - a.tick), since);
  const find = async (pred, since = 0) => (await rows(since)).find(pred);
  const waitFor = async (pred, since, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { const r = await find(pred, since); if (r) return r; await settle(120); } return undefined; };
  const get = async (id, name, since = 0) => { const r = await find(r => r.id === id && (name === undefined || r.name === P(name)), since); if (!r) throw Error(`Missing widget ${id}/${name ?? ''}`); return r; };
  const canvas = () => page.evaluate(() => { const c = document.querySelector('canvas'), b = c.getBoundingClientRect(); return {bw: c.width, bh: c.height, x: b.x, y: b.y, w: b.width, h: b.height}; });
  const coord = async (r, f = .5) => { const c = await canvas(); return [c.x + (r.x + r.w * f) * c.w / c.bw, c.y + (r.y + r.h / 2) * c.h / c.bh]; };
  const tapXY = async (x, y) => { if (phone) await page.touchscreen.tap(x, y); else { await page.mouse.click(x, y, {delay: 60}); await page.mouse.move(2, 2); } await settle(200); };
  const tap = async (r, f) => { const [x, y] = await coord(r, f); await tapXY(x, y); };
  const hit = async (id, name, since) => tap(await get(id, name, since));
  const prefsText = () => page.evaluate(() => { try { return window.testFS.readFile('/userdata/preferences', {encoding: 'utf8'}); } catch { return ''; } });
  const hotkeysInFile = async () => [...(await prefsText()).matchAll(/\[hotkey\]([\s\S]*?)\[\/hotkey\]/g)].map(m => Object.fromEntries([...m[1].matchAll(/(\w+)\s*=\s*"?([^"\n]*)"?/g)].map(x => [x[1], x[2]])));
  const bindingsFor = (hks, cmd) => hks.filter(h => h.command === cmd);
  const shot = async n => page.screenshot({path: join(outDir, 'shots', `hk-${device}-${n}.png`)});
  const isPrefsOpenSince = m => waitFor(r => r.id === 'label' && r.name === 'Hotkeys', m, 3500);
  const focusCanvas = async () => page.evaluate(() => { const c = document.querySelector('canvas'); c.tabIndex = c.tabIndex < 0 ? 0 : c.tabIndex; c.focus(); return document.activeElement?.id || document.activeElement?.tagName; });
  // Title actuation: press a hardware key at the title, report whether Preferences opened, then close it via its Close button.
  const titleKey = async key => {
    await focusCanvas(); const m = await tick(); await page.keyboard.press(key); const open = !!(await isPrefsOpenSince(m));
    if (open) await closePrefs();
    else { const other = await waitFor(r => r.type === 'button' && (r.name === 'Close' || /^(ok|cancel)$/.test(r.id)), m, 3000); if (other) { otherDialogs.push({key, button: [other.id, other.name]}); await tap(other); await settle(600); } else { const png = join(outDir, `.hk-ocr-${device}.png`); await page.screenshot({path: png}); const c = ocr(png).find(l => /^Close$/.test(l.text.trim()));
        if (c) { otherDialogs.push({key, closedViaOcr: true, title: ocr(png).slice(0, 3).map(l => l.text)}); await tapXY(c.x * viewport.width, c.y * viewport.height); await settle(800); } } }
    return open;
  };
  const openPrefs = async () => { const m = await tick(); await hit('preferences'); if (!(await isPrefsOpenSince(m))) { await shot('openprefs-failed'); throw Error('Preferences did not open from title button; recent=' + JSON.stringify((await rows(m)).slice(0, 12).map(r => [r.type, r.id, r.name, r.x, r.y]))); } await settle(300); };
  // Genuine close: tap Close, then require the title's Preferences button to redraw and no Close button afterwards.
  const closePrefs = async () => {
    const m = await tick(); await hit('ok', 'Close'); const back = await waitFor(r => r.id === 'preferences', m, 3000); await settle(250);
    const m2 = await tick(); await settle(400); const stillClose = await find(r => r.id === 'ok' && r.name === 'Close', m2);
    if (!back || stillClose) throw Error('Preferences did not close genuinely');
  };
  const hotkeysTab = async () => { const m = await tick(); await hit('label', 'Hotkeys'); await waitFor(r => r.id === 'lbl_desc', m); await settle(300); return m; };
  // Text entry into the stock Filter box: desktop keyboard; phone real touch tap -> #touch-text-editor -> Done.
  const typeFilter = async text => {
    const f = await get('filter'); const m = await tick(); await tap(f);
    if (phone) {
      const editor = page.locator('#touch-text-editor'), input = editor.getByRole('textbox');
      await editor.waitFor({timeout: 4000}); await input.fill(text); await editor.getByRole('button', {name: 'Done'}).tap();
    } else { if (process.env.QA_CTRL_A) await page.keyboard.press('Control+a'); else { await page.keyboard.press('End'); for (let i = 0; i < 14; i++) await page.keyboard.press('Backspace'); } await page.keyboard.type(text, {delay: 35}); }
    await settle(700); return m;
  };
  // Visible hotkey rows = newest lbl_desc per row position drawn after the filter mark.
  const visibleRows = async since => {
    const byY = new Map(); for (const r of (await rows(0)).filter(r => r.id === 'lbl_desc').reverse()) byY.set(r.y, r);
    const cur = [...byY.values()].filter(r => r.tick > since); const newest = Math.max(0, ...cur.map(r => r.tick));
    return cur.filter(r => r.tick > newest - 80).sort((a, b) => a.y - b.y);
  };
  const hotkeyLabel = async row => { const all = (await rows(0)).filter(r => r.id === 'lbl_hotkey' && Math.abs(r.y - row.y) < row.h); return all[0]?.name; };
  const selectCommand = async (filterText, desc) => {
    const m = await typeFilter(filterText); const vis = await visibleRows(m); const row = vis.find(r => r.name === P(desc));
    if (!row) throw Error(`row ${desc} not visible after filter "${filterText}": ${vis.map(r => r.name).join('|')}`);
    await tap(row, .3); await settle(250); return {row, vis};
  };
  // Open the bind prompt for the selected row; returns the mark if the "Press desired hotkey" prompt appeared.
  const openBind = async () => { const m = await tick(); await hit('btn_add_hotkey'); const p = await waitFor(r => r.name === P('Press desired hotkey (Esc cancels)'), m, 2500); return {m, prompt: p}; };
  const promptGoneSince = async m => { await settle(500); const m2 = await tick(); await settle(500); return !(await find(r => r.name === P('Press desired hotkey (Esc cancels)'), m2)) && !!(await find(r => r.id === 'btn_add_hotkey' || r.id === 'lbl_hotkey', m)); };

  // ---- 1. stock Ctrl+P at title before any binding ---------------------------------------
  const stock = await titleKey('Control+p');
  rec('stock_ctrl_p_at_title', stock ? 'pass' : 'fail', {opened: stock, activeElement: await focusCanvas()}, 'Fresh profile, title screen: press Ctrl+P; expect Preferences.');
  { const lg = await get('revision_number').catch(() => null); const c = await canvas(); if (lg) await tap(lg); else await tapXY(c.x + c.w * .5, c.y + c.h * .98); await settle(400);
    const again = await titleKey('Control+p'); const third = await titleKey('Control+p');
    rec('stock_ctrl_p_after_pointer_tap', again ? 'pass' : 'fail', {first: again, repeat: third, note: 'tap on title (version label) then Ctrl+P'}); }
  await save();

  // ---- 2. add J, Ctrl+Shift+J, F8 to Preferences; each actuated at the title --------------
  const keys = [['j', 'j', 'plain J'], ['Control+Shift+j', 'j', 'Ctrl+Shift+J'], ['F8', 'f8', 'F8']];
  for (const [press, keyName, label] of keys) {
    const ev = {press};
    try {
      await openPrefs(); await hotkeysTab(); const {row, vis} = await selectCommand('preferences', 'Preferences'); ev.filtered = vis.map(r => r.name);
      ev.labelBefore = await hotkeyLabel(row); const {prompt} = await openBind(); ev.prompt = !!prompt; if (!prompt) throw Error('bind prompt did not appear');
      await page.keyboard.press(press); ev.promptClosed = await promptGoneSince(0); ev.labelAfter = await hotkeyLabel(row);
      await closePrefs(); const hks = await hotkeysInFile(); ev.fileBindings = bindingsFor(hks, 'preferences');
      ev.inFile = ev.fileBindings.some(h => (h.key || '').toLowerCase() === keyName && (press.includes('Shift') ? h.shift === 'yes' && h.ctrl === 'yes' : h.shift !== 'yes' && h.ctrl !== 'yes'));
      ev.titleOpens = await titleKey(press);
    } catch (e) { ev.error = e.message; try { await page.keyboard.press('Escape'); await settle(300); await closePrefs(); } catch {} }
    const ok = ev.inFile && ev.titleOpens; rec(`add_${keyName}${press.includes('Shift') ? '_ctrl_shift' : ''}`, ok ? 'pass' : 'fail', ev,
      `Preferences > Hotkeys > filter "preferences" > select Preferences > Add Hotkey > press ${label} > Close > at title press ${label}; expect binding in preferences file and Preferences opens.`);
    await shot(`after-${keyName}${press.includes('Shift') ? '-cs' : ''}`); await save();
  }

  // ---- 3. conflict: bind F8 (held by Preferences) to Help; No keeps it, Yes reassigns --------
  for (const answer of ['no', 'yes']) {
    const ev = {answer};
    try {
      await openPrefs(); await hotkeysTab(); await selectCommand('help', 'Help');
      const {prompt} = await openBind(); if (!prompt) throw Error('bind prompt did not appear');
      const m = await tick(); await page.keyboard.press('F8');
      const dlg = await waitFor(r => r.name === P('Reassign Hotkey') || /in use by/.test(r.name), m, 2500); ev.reassignDialog = dlg?.name;
      const btns = (await rows(m)).filter(r => r.type === 'button').map(r => [r.id, r.name]); ev.buttons = btns;
      if (!dlg) throw Error('no reassign confirmation shown');
      await hit(answer === 'yes' ? 'ok' : 'cancel', undefined, m); await settle(500);
      await closePrefs(); const hks = await hotkeysInFile(); ev.f8 = hks.filter(h => (h.key || '').toLowerCase() === 'f8');
      ev.f8Owner = ev.f8.find(h => h.command !== 'null' && h.disabled !== 'yes')?.command;
      ev.titleF8OpensPrefs = await titleKey('F8');
    } catch (e) { ev.error = e.message; try { await page.keyboard.press('Escape'); await settle(300); await closePrefs(); } catch {} }
    const ok = answer === 'no' ? ev.reassignDialog && ev.titleF8OpensPrefs : ev.reassignDialog && ev.f8Owner === 'help' && !ev.titleF8OpensPrefs;
    rec(`conflict_reassign_${answer}`, ok ? 'pass' : 'fail', ev, `Hotkeys > filter "help" > select Help > Add Hotkey > press F8 > answer ${answer} > Close > press F8 at title (expect Preferences ${answer === 'no' ? 'still opens' : 'no longer opens'}).`);
    await save();
  }

  // ---- 4. category filter -------------------------------------------------------------------
  {
    const ev = {};
    try {
      await openPrefs(); const m0 = await hotkeysTab(); await typeFilter(''); const all = (await visibleRows(m0)).map(r => r.name); ev.before = all;
      const cm = await get('hotkey_category_menu'); ev.menuBefore = cm.name; let m = await tick(); await tap(cm); await settle(600);
      const opts = (await rows(m)).filter(r => r.type !== 'button' && r.name && r.name !== cm.name); ev.options = [...new Set(opts.map(r => r.name))];
      const pick = opts.find(r => r.name === P('Map Commands')) || opts.find(r => r.name === 'General'); if (!pick) throw Error('category option not drawn');
      ev.picked = pick.name; m = await tick(); await tap(pick); await settle(400);
      // dismiss the multimenu by tapping its button again (no keyboard)
      await tap(await get('hotkey_category_menu')); await settle(700);
      const after = (await visibleRows(m)).map(r => r.name); ev.after = after; ev.menuAfter = (await get('hotkey_category_menu')).name;
      ev.changed = after.length > 0 && after.join() !== all.join();
      // restore: reopen and untick
      await tap(await get('hotkey_category_menu')); await settle(500); const again = await find(r => r.name === pick.name && r.type !== 'button', 0); if (again) await tap(again); await tap(await get('hotkey_category_menu')); await settle(500);
      await closePrefs();
    } catch (e) { ev.error = e.message; try { await page.keyboard.press('Escape'); await settle(300); await closePrefs(); } catch {} }
    rec('category_filter', ev.changed && ev.menuAfter !== ev.menuBefore ? 'pass' : 'fail', ev, 'Hotkeys > category menu > tick Map Commands > dismiss; expect menu label and list to change.');
    await save();
  }

  // ---- 5. Clear: removes every Preferences binding, keys inert at title ----------------------
  {
    const ev = {};
    try {
      await openPrefs(); await hotkeysTab(); const {row} = await selectCommand('preferences', 'Preferences'); ev.labelBefore = await hotkeyLabel(row);
      await hit('btn_clear_hotkey'); await settle(500); ev.labelAfter = await hotkeyLabel(row); await closePrefs();
      ev.fileBindings = bindingsFor(await hotkeysInFile(), 'preferences');
      ev.title = {j: await titleKey('j'), ctrlShiftJ: await titleKey('Control+Shift+j'), ctrlP: await titleKey('Control+p')};
    } catch (e) { ev.error = e.message; try { await closePrefs(); } catch {} }
    const ok = ev.title && !ev.title.j && !ev.title.ctrlShiftJ && !ev.title.ctrlP;
    rec('clear_deactivates', ok ? 'pass' : 'fail', ev, 'Hotkeys > select Preferences > Clear Hotkey > Close > press J, Ctrl+Shift+J, Ctrl+P at title; expect none opens Preferences.');
    await save();
  }

  // ---- 6. Defaults restores stock Ctrl+P in the same session ---------------------------------
  {
    const ev = {};
    try {
      await openPrefs(); await hotkeysTab(); const m = await tick(); await hit('btn_reset_hotkeys'); await settle(700);
      const msg = (await rows(m)).filter(r => /Hotkeys Reset|reset to their/.test(r.name) || r.name === P('All hotkeys have been reset to their default values.')); ev.message = msg.map(r => r.name);
      if (msg.length) { const [x, y] = await coord(msg[0]); await tapXY(x, y); await settle(500); }
      const {row} = await selectCommand('preferences', 'Preferences'); ev.labelAfterReset = await hotkeyLabel(row);
      await closePrefs(); ev.fileHotkeys = await hotkeysInFile();
      ev.title = {ctrlP: await titleKey('Control+p'), j: await titleKey('j'), f8OpensPrefs: await titleKey('F8')};
      ev.fileRestored = !ev.fileHotkeys.some(h => h.command === 'preferences' || (h.key || '').toLowerCase() === 'f8'); ev.labelShowsCtrlP = /ctrl\+p$/.test(ev.labelAfterReset || '');
    } catch (e) { ev.error = e.message; try { await closePrefs(); } catch {} }
    const ok = ev.title?.ctrlP && !ev.title.j && !ev.title.f8OpensPrefs;
    rec('reset_restores_ctrl_p', ok ? 'pass' : 'fail', ev, 'After Clear: Hotkeys > Defaults > dismiss message > Close > press Ctrl+P at title (same session); expect Preferences opens, J does not.');
    await save();
  }

  // ---- 7. bind-prompt cancellation ---------------------------------------------------------
  const cancelCase = async (id, how) => {
    const ev = {how};
    try {
      await openPrefs(); await hotkeysTab(); const {row} = await selectCommand('preferences', 'Preferences'); ev.labelBefore = await hotkeyLabel(row);
      const {prompt} = await openBind(); if (!prompt) throw Error('bind prompt did not appear'); const [px, py] = await coord(prompt);
      if (how === 'touch') await page.touchscreen.tap(px, py);
      else if (how === 'mouse') { await page.mouse.click(px, py, {button: 'middle', delay: 60}); await page.mouse.move(2, 2); }
      else await page.keyboard.press('Escape');
      ev.promptClosed = await promptGoneSince(0); ev.labelAfter = await hotkeyLabel(row);
      if (!ev.promptClosed) { await shot(`${id}-stuck`); await page.keyboard.press('Escape'); await settle(500); ev.neededEscape = true; }
      try { await closePrefs(); } catch (e) { ev.closedOk = false; ev.closeProblem = e.message; await shot(`${id}-close-problem`); }
      const b = (await hotkeysInFile()); ev.fileHotkeys = b; ev.fileBindings = bindingsFor(b, 'preferences');
      ev.newBinding = ev.fileBindings.filter(h => h.mouse !== undefined || h.button !== undefined || (h.key || '').toLowerCase() === 'escape');
      if (ev.closedOk !== false) ev.ctrlPAtTitle_info = await titleKey('Control+p');
    } catch (e) { ev.error = e.message; try { await page.keyboard.press('Escape'); await settle(300); await closePrefs(); } catch {} }
    const captured = how === 'mouse'
      ? ev.newBinding?.some(binding => binding.mouse !== undefined && binding.button === '2')
      : !ev.newBinding?.length && ev.labelAfter === ev.labelBefore;
    const ok = ev.promptClosed && !ev.neededEscape && !ev.error && ev.closedOk !== false && captured;
    rec(id, ok ? 'pass' : 'fail', ev, how === 'mouse'
      ? 'Middle-click the binding prompt, close Preferences and read back the saved mouse button 2.'
      : 'Cancel the binding prompt using Esc or a touch tap, close Preferences and check the saved bindings.');
    await shot(id); await save();
  };
  await cancelCase('capture_cancel_escape', 'escape');
  if (phone) await cancelCase('capture_cancel_touch_tap', 'touch');
  else await cancelCase('capture_middle_mouse_button', 'mouse');
  await save({done: true});
} catch (e) { harnessError = true; errors.push('harness: ' + e.message); console.error(e); await save().catch(() => {}); }
finally { await browser.close(); await server.stop(); }
const fails = results.filter(r => r.status === 'fail').length;
console.log(outFile, `${results.length - fails}/${results.length} pass`);
process.exitCode = harnessError ? 2 : fails ? 1 : 0;
