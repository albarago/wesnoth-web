// Final-SHA nested Preferences QA: all 21 Advanced rows (incl. orb colours + logger dialogs, every
// save-compression choice), Hotkeys, Friends, and Preferences opened from the real in-game menu.
// Pointer/touch targets come from the stock `--log-debug=gui/draw` widget log (as widget-actions.mjs).
// Verification = the game's own /userdata/preferences after the dialog closes (written by the engine),
// plus live effects where observable. No seeded preferences; no non-local network (all aborted).
// Usage: node final-nested.mjs desktop|phone-landscape|phone-portrait [section,...]
import {chromium} from '../../../relay/node_modules/playwright-core/index.mjs';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {startServer, parsePrefs, manifest, outDir, ocr} from './lib.mjs';

const device = process.argv[2] || 'desktop';
const only = process.argv[3] ? new Set(process.argv[3].split(',')) : null;
const phone = device.startsWith('phone'), portrait = device === 'phone-portrait';
const viewport = phone ? (portrait ? {width: 390, height: 844} : {width: 844, height: 390}) : {width: 1440, height: 900};
const T0 = Date.now(), BUDGET = +(process.env.QA_BUDGET_MS || 600000);
const outFile = join(outDir, `final-nested-${device}.json`);
const results = [], errors = [], blocked = [];
const rec = (section, id, status, evidence = {}, repro) => { results.push({section, id, status, ...evidence, ...(repro ? {repro} : {})}); console.log(status.padEnd(9), section + '/' + id, status !== 'pass' ? JSON.stringify(evidence).slice(0, 220) : ''); };
let page, ctx;
const save = async (extra = {}) => writeFile(outFile, JSON.stringify({source: manifest.source_commit, device, viewport, elapsedMs: Date.now() - T0, blocked, errors,
  fatal: page ? await page.evaluate(() => window.fatal).catch(() => []) : [], results, ...extra}, null, 1) + '\n');

const server = await startServer(), browser = await chromium.launch({args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
try {
  ctx = await browser.newContext({viewport, screen: viewport, hasTouch: phone, isMobile: phone, deviceScaleFactor: phone ? 2 : 1, locale: 'en-US'});
  await ctx.route('**/*', r => { const u = new URL(r.request().url()); if (u.origin === server.origin || u.protocol === 'data:' || u.protocol === 'blob:') return r.continue(); blocked.push(r.request().url()); return r.abort(); });
  page = await ctx.newPage(); page.on('pageerror', e => errors.push(e.message)); page.on('crash', () => errors.push('page crashed'));
  await page.addInitScript(() => {
    window.widgets = new Map(); window.drawTick = 0; window.fatal = []; window.logCount = {}; window.logTail = [];
    window.wesnothPrepareAcceptance = ({FS, arguments: args}) => {
      window.testFS = FS; args.push('--log-debug=gui/draw', '--noaddons');
      window.console.log = window.console.warn = () => {};
      window.wesnothAcceptanceLog = t => {
        if (/WML exception|Failed to size window|Aborted\(/.test(t)) window.fatal.push(t.slice(0, 300));
        const d = t.match(/\b(debug|info|warning|error) (gui\/layout)\b/); if (d) window.logCount[d[1] + ' ' + d[2]] = (window.logCount[d[1] + ' ' + d[2]] || 0) + 1;
        const m = t.match(/styled_widget\(([^)]+)\) \[([^\]]*)\] impl_draw_background: label '(.*)' size \[(-?\d+),(-?\d+)\|(\d+),(\d+)\]/);
        if (m) { const [x, y, w, h] = m.slice(4).map(Number); const r = {type: m[1], id: m[2], name: m[3], x, y, w, h, tick: ++window.drawTick}; window.widgets.set([r.type, r.id, x, y].join(), r); }
        else if (!/gui\/draw/.test(t)) { window.logTail.push(t.slice(0, 200)); if (window.logTail.length > 60) window.logTail.shift(); }
      };
    };
  });
  await page.goto(server.origin);
  await page.waitForFunction(() => Array.from(window.widgets.values()).some(v => v.id === 'preferences'), undefined, {timeout: 150000});
  await page.waitForTimeout(600);

  // ---- widget-log helpers -------------------------------------------------------------
  const tick = () => page.evaluate(() => window.drawTick);
  const rows = (since = 0) => page.evaluate(s => Array.from(window.widgets.values()).filter(r => r.tick > s).sort((a, b) => b.tick - a.tick), since);
  const find = async (pred, since = 0) => (await rows(since)).find(pred);
  const get = async (id, name, since = 0) => { const r = await find(r => r.id === id && (name === undefined || (name instanceof RegExp ? name.test(r.name) : r.name === name)), since); if (!r) throw Error(`Missing widget ${id}/${name ?? ''}`); return r; };
  const canvasInfo = () => page.evaluate(() => { const c = document.querySelector('canvas'), b = c.getBoundingClientRect(); return {bw: c.width, bh: c.height, x: b.x, y: b.y, w: b.width, h: b.height}; });
  const coord = async (r, f = .5) => { const c = await canvasInfo(); return [c.x + (r.x + r.w * f) * c.w / c.bw, c.y + (r.y + r.h / 2) * c.h / c.bh]; };
  const tapXY = async (x, y) => { if (phone) await page.touchscreen.tap(x, y); else { await page.mouse.click(x, y, {delay: 50}); await page.mouse.move(3, 3); } await page.waitForTimeout(160); };
  const tap = async (r, f = .5) => { const [x, y] = await coord(r, f); await tapXY(x, y); };
  const hit = async (id, name, since = 0) => tap(await get(id, name, since));
  const settle = (ms = 300) => page.waitForTimeout(ms);
  const prefsText = () => page.evaluate(() => { try { return window.testFS.readFile('/userdata/preferences', {encoding: 'utf8'}); } catch { return ''; } });
  const fresh = async () => parsePrefs(await prefsText());
  const touchDrag = async (x0, y0, x1, y1, steps = 10) => {
    const cdp = await ctx.newCDPSession(page); const pt = (x, y) => [{x, y, radiusX: 1, radiusY: 1, force: 1, id: 1}];
    await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: pt(x0, y0)});
    for (let i = 1; i <= steps; i++) { await cdp.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: pt(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps)}); await page.waitForTimeout(16); }
    await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []}); await cdp.detach(); await settle(250);
  };
  const shot = async name => { const p = join(outDir, 'shots', `final-${device}-${name}.png`); await page.screenshot({path: p}); return p; };
  const openPrefs = async () => { const m = await tick(); await hit('preferences'); await settle(500); return m; };
  const closePrefs = async () => { await hit('ok', 'Close'); await settle(450); };
  const cat = async n => { const m = await tick(); await hit('label', n); await settle(450); return m; };
  const budgetLeft = () => BUDGET - (Date.now() - T0);

  // Advanced list navigation: rows are 'pref_name' labels; a scroll redraws the whole list, so the
  // widgets drawn after the scroll mark are exactly the visible rows.
  let view = new Map(), listTop = 0, listBottom = 0;
  const refreshView = async since => { const fr = (await rows(since)).filter(r => r.id === 'pref_name'); if (fr.length) { view = new Map(); for (const r of fr.reverse()) view.set(r.name, r); } };
  const enterAdvanced = async () => {
    const m = await cat('Advanced'); await refreshView(m);
    const close = await get('ok', 'Close'); listBottom = close.y - 4;
    listTop = Math.min(...[...view.values()].map(r => r.y)) - 2;
  };
  const scroll = async dir => {
    const any = [...view.values()][0]; const c = await canvasInfo(); const [x] = await coord(any, .5); const y = c.y + ((listTop + listBottom) / 2) * c.h / c.bh; const m = await tick();
    if (phone) await touchDrag(x, y + (dir > 0 ? 60 : -60), x, y + (dir > 0 ? -60 : 60));
    else { await page.mouse.move(x, y); await page.mouse.wheel(0, 120 * dir); await settle(300); await page.mouse.move(3, 3); await settle(150); }
    await refreshView(m);
  };
  const locate = async re => {
    let dir = 1;
    for (let i = 0; i < 16; i++) {
      const r = [...view.values()].find(v => v.name === re.slice(0, 15));
      if (r && r.y >= listTop - 12 && r.y + r.h <= listBottom) return r;
      if (r) dir = r.y < listTop ? -1 : 1;
      else if (i === 8) dir = -dir;
      await scroll(dir);
    }
    throw Error(`advanced row ${re} not reachable; top=${listTop} bottom=${listBottom} view=${JSON.stringify([...view.values()].map(v=>[v.name.slice(0,18),v.y,v.h]))}`);
  };
  const near = async (id, label, since, type) => { const c = label.y + label.h / 2; const all = (await rows(since)).filter(r => r.id === id && (!type || r.type === type)); return all.sort((a, b) => Math.abs(a.y + a.h / 2 - c) - Math.abs(b.y + b.h / 2 - c))[0]; };
  const below = async (id, label, since) => (await rows(since)).filter(r => r.id === id && r.y > label.y).sort((a, b) => a.y - b.y)[0];

  const section = n => (!only || only.has(n)) && budgetLeft() > 30000;

  // ---- Advanced: 15 booleans ----------------------------------------------------------
  const bools = [
    ['damage_prediction_allow_monte_carlo_simulation', "Allow damage calculation with Monte Carlo simulation"], ['lobby_auto_open_whisper_windows', "Auto-open whisper windows in lobby"],
    ['ask_delete', "Confirm deleting saves"], ['confirm_load_save_from_different_version', "Confirm loading saves from a different version"],
    ['scroll_to_action', "Follow unit actions"], ['scroll_when_mouse_outside', "Keep scrolling when mouse leaves window"], ['middle_click_scrolls', "Middle-click scrolling"],
    ['mouse_scrolling', "Mouse scrolling"], ['show_all_units_in_help', "Show all unit types in help"], ['color_cursors', "Show color cursors"],
    ['show_combat', "Show combat"], ['show_deprecation', "Show deprecation messages in-game"], ['use_twelve_hour_clock_format', "Use 12-hour clock format"],
    ['addon_icons', "Whether to show icons in the add-ons list on the add-ons manager"]];
  // (14 above + Monte Carlo counted once) — the cfg defines 14 booleans, 4 ints, 1 combo, 2 custom = 21.
  if (section('Advanced')) {
    await openPrefs(); await closePrefs(); const base = await fresh(); const baseText = await prefsText();
    // Pass 1: flip every boolean via its checkbox, one dialog session.
    await openPrefs(); await enterAdvanced(); const flipped = {};
    for (const [key, re] of bools) {
      try { const l = await locate(re); const m0 = l.tick - 1; const tg = await near('value_toggle', l, 0, 'toggle_button');
        if (!tg || Math.abs(tg.y + tg.h / 2 - (l.y + l.h / 2)) > l.h) throw Error('checkbox not aligned with label');
        const m = await tick(); await tap(tg); await settle(200); await refreshView(m); flipped[key] = {label: l.name, toggle: [tg.x, tg.y, tg.w, tg.h]};
      } catch (e) { flipped[key] = {error: e.message}; }
    }
    await closePrefs(); const p1 = await fresh(); await shot('adv-bools-after');
    // Pass 2: flip back, proving both directions and persistence of each.
    await openPrefs(); await enterAdvanced();
    for (const [key, re] of bools) { if (flipped[key].error) continue; try { const l = await locate(re); const tg = await near('value_toggle', l, 0, 'toggle_button'); const m = await tick(); await tap(tg); await settle(200); await refreshView(m); } catch (e) { flipped[key].backError = e.message; } }
    await closePrefs(); const p2 = await fresh();
    const def = {damage_prediction_allow_monte_carlo_simulation: 'yes', lobby_auto_open_whisper_windows: 'yes', ask_delete: 'yes', confirm_load_save_from_different_version: 'yes', scroll_to_action: 'yes', scroll_when_mouse_outside: 'yes', middle_click_scrolls: 'yes', mouse_scrolling: 'yes', show_all_units_in_help: 'no', color_cursors: 'yes', show_combat: 'yes', show_deprecation: 'no', use_twelve_hour_clock_format: 'no', addon_icons: 'yes'};
    for (const [key] of bools) {
      const b = base[key] ?? `(unset, default ${def[key]})`, a = p1[key], c = p2[key]; const start = base[key] ?? def[key];
      const ok = !flipped[key].error && a !== undefined && a !== start && (c === start);
      rec('Advanced', key, ok ? 'pass' : 'fail', {kind: 'toggle', method: 'ui+file', before: b, afterFlip: a, afterFlipBack: c, ...flipped[key]},
        ok ? undefined : `Fresh profile: Preferences > Advanced > scroll to "${flipped[key].label || key}" > tap checkbox > Close (expect ${key} != ${start}) > reopen > tap again > Close (expect ${start}).`);
    }
    await save();

    // ---- 4 sliders: drive to max and min through the UI --------------------------------
    const sliders = [['chat_message_aging', "Chat message aging", 0, 60, 20], ['editor_max_recent_files', "Editor recent files limit", 1, 64, 10], ['font_scale', "Font size scale (experimental)", 80, 150, 100], ['keepalive_timeout', "Server disconnect timeout", 10, 300, 10]];
    for (const [key, re, min, max] of sliders) {
      if (budgetLeft() < 40000) { rec('Advanced', key, 'untested', {reason: 'time budget'}); continue; }
      const ev = {kind: 'slider', min, max, method: 'ui+file'};
      try {
        await openPrefs(); await enterAdvanced(); let l = await locate(re); let m = await tick(); await tap(l, .3); await settle(400); await refreshView(m);
        l = await locate(re); let sl = await below('setter', l, m); if (!sl) sl = await below('setter', l, 0); if (!sl) throw Error('slider not shown after selecting row');
        ev.slider = [sl.x, sl.y, sl.w, sl.h];
        const valueNow = async () => { const v = await near('value', l, 0); return v ? v.name : undefined; };
        ev.labelBefore = await valueNow();
        const push = async f => { const target = f > .5 ? max : min;
          for (let i = 0; i < 6; i++) { const cur = Number(await valueNow()); const fr = isNaN(cur) ? .5 : (cur - min) / (max - min);
            const [hx, y] = await coord(sl, .02 + fr * .96); const [ex] = await coord(sl, f > .5 ? 1.05 : -0.05);
            if (phone) await touchDrag(hx, y, ex, y, 12);
            else { await page.mouse.move(hx, y); await page.mouse.down(); for (let k = 1; k <= 12; k++) await page.mouse.move(hx + (ex - hx) * k / 12, y); await page.mouse.up(); await page.mouse.move(3, 3); }
            await settle(350); const v = await valueNow(); if (String(v) === String(target)) return v; }
          for (let i = 0; i < 70; i++) { const [x, y] = await coord(sl, f); await tapXY(x, y); await settle(380); const v = await valueNow(); if (String(v) === String(target)) return v; }
          return valueNow(); };
        ev.labelAtMax = await push(.995); await closePrefs(); ev.fileAtMax = (await fresh())[key];
        await openPrefs(); await enterAdvanced(); l = await locate(re); m = await tick(); await tap(l, .3); await settle(400); await refreshView(m); l = await locate(re);
        sl = await below('setter', l, m) || await below('setter', l, 0); ev.labelAtMin = await push(.005); if (key === 'font_scale') await shot('font-scale-at-min'); await closePrefs(); ev.fileAtMin = (await fresh())[key];
      } catch (e) { ev.error = e.message; try { await closePrefs(); } catch {} }
      const ok = String(ev.fileAtMax) === String(max) && String(ev.fileAtMin) === String(min);
      rec('Advanced', key, ok ? 'pass' : 'fail', ev, ok ? undefined : `Preferences > Advanced > select "${re}" > drag/tap slider to right end (expect ${max}) > Close; reopen > drag to left end (expect ${min}) > Close.`);
      await save();
    }

    // ---- combo: every save-compression choice -----------------------------------------
    for (const [label, id] of [['Bzip2', 'bzip2'], ['No', 'none'], ['Gzip', 'gzip']]) {
      const ev = {kind: 'combo', choice: label, method: 'ui+file'};
      try {
        await openPrefs(); await enterAdvanced(); let l = await locate("Compress saved games"); let m = await tick(); await tap(l, .3); await settle(400); await refreshView(m); l = await locate("Compress saved games");
        const mb = await below('setter', l, m) || await below('setter', l, 0); if (!mb) throw Error('menu button not shown'); ev.buttonLabel = mb.name;
        m = await tick(); await tap(mb); await settle(500);
        const opts = (await rows(m)).filter(r => r.type === 'label' && /Gzip|Bzip2|^No/.test(r.name)); ev.options = [...new Set(opts.map(o => o.name))];
        const o = opts.find(r => new RegExp('^' + label + '\\b').test(r.name)); if (!o) throw Error('option not drawn');
        await tap(o); await settle(400); ev.buttonAfter = (await below('setter', l, 0))?.name; await closePrefs(); ev.file = (await fresh()).compress_saves;
      } catch (e) { ev.error = e.message; try { await closePrefs(); } catch {} }
      const ok = ev.file === id; rec('Advanced', `compress_saves=${id}`, ok ? 'pass' : 'fail', ev, ok ? undefined : `Preferences > Advanced > select "Compress saved games" > open dropdown > choose ${label} > Close; expect compress_saves=${id}.`);
      await save();
    }

    // ---- custom: orb colours (nested dialog) --------------------------------------------
    if (budgetLeft() > 40000) {
      const ev = {kind: 'custom-dialog', method: 'ui+file'};
      try {
        const before = await fresh();
        await openPrefs(); await enterAdvanced(); const l = await locate("Customize orb colors"); let m = await tick(); await tap(l, .3); await settle(900);
        const dlg = await rows(m); const orbs = dlg.filter(r => /^orb_/.test(r.id)); ev.orbWidgets = [...new Set(orbs.map(r => r.id))].length;
        if (!orbs.length) throw Error('orb dialog not drawn');
        await shot('orb-dialog');
        const pick = (g) => orbs.filter(r => r.id.startsWith(`orb_${g}_`) && !/_(show|selection|two_color)$/.test(r.id));
        const un = pick('unmoved'); ev.unmovedChoices = un.map(r => r.id);
        const target = un.find(r => r.id === 'orb_unmoved_blue') || un[0]; await tap(target); ev.unmovedPicked = target.id.replace('orb_unmoved_', '');
        const en = pick('enemy'); const et = en.find(r => r.id === 'orb_enemy_white'); if (et) { await tap(et); ev.enemyPicked = et.id.replace('orb_enemy_', ''); }
        await hit('orb_moved_show', undefined, m); await hit('orb_ally_two_color', undefined, m);
        await shot('orb-dialog-changed'); await hit('ok', undefined, (await tick()) - 400); await settle(500); await closePrefs();
        const after = await fresh(); ev.keyDiff = Object.fromEntries(Object.keys({...before, ...after}).filter(k => before[k] !== after[k]).map(k => [k, [before[k], after[k]]])); ev.after = {unmoved_color: after.unmoved_color, enemy_color: after.enemy_color, show_moved_orb: after.show_moved_orb, show_status_on_ally_orb: after.show_status_on_ally_orb};
        ev.okSaved = Object.values(ev.keyDiff).some(v => v[1] === ev.unmovedPicked) && (!ev.enemyPicked || Object.values(ev.keyDiff).some(v => v[1] === ev.enemyPicked)) && after.show_moved_orb === 'no' && after.show_status_on_ally_orb !== undefined;
        // Defaults button
        await openPrefs(); await enterAdvanced(); const l2 = await locate("Customize orb colors"); m = await tick(); await tap(l2, .3); await settle(900);
        await hit('orb_defaults', undefined, m); await settle(300); await hit('ok', undefined, m); await settle(500); await closePrefs();
        const reset = await fresh(); ev.afterDefaults = {unmoved_color: reset.unmoved_color, enemy_color: reset.enemy_color, show_moved_orb: reset.show_moved_orb, show_status_on_ally_orb: reset.show_status_on_ally_orb};
        ev.defaultsRestored = reset.show_moved_orb === 'yes' && !Object.values(reset).includes(ev.unmovedPicked);
        // Cancel discards
        await openPrefs(); await enterAdvanced(); const l3 = await locate("Customize orb colors"); m = await tick(); await tap(l3, .3); await settle(900);
        await hit('orb_moved_show', undefined, m); await hit('cancel', undefined, m); await settle(400); await closePrefs(); ev.cancelDiscarded = (await fresh()).show_moved_orb === reset.show_moved_orb;
      } catch (e) { ev.error = e.message; try { await page.keyboard.press('Escape'); await settle(300); await closePrefs(); } catch {} }
      const ok = ev.okSaved && ev.defaultsRestored && ev.cancelDiscarded;
      rec('Advanced', 'orb_color', ok ? 'pass' : 'fail', ev, ok ? undefined : 'Preferences > Advanced > Customize orb colors > pick another Unmoved + Enemy colour, untick Moved "show", toggle Ally two-colour > OK > Close (check file); reopen > Defaults > OK; reopen > toggle Moved show > Cancel.');
      await save();
    } else rec('Advanced', 'orb_color', 'untested', {reason: 'time budget'});

    // ---- custom: logger (nested dialog, typed filter, live effect) ----------------------
    if (budgetLeft() > 30000) {
      const ev = {kind: 'custom-dialog', method: 'ui+live-log', note: 'log severities are session state, not saved to preferences (stock behaviour)'};
      try {
        const count = () => page.evaluate(() => window.logCount['debug gui/layout'] || 0);
        await openPrefs(); await enterAdvanced(); const l = await locate("Logging"); let m = await tick(); await tap(l, .3); await settle(900);
        const fb = await get('filter_box', undefined, m); await tap(fb); await page.keyboard.type('gui/layout', {delay: 30}); await settle(500);
        const rowsAfter = (await rows(m)).filter(r => r.id === 'label' && /\//.test(r.name)); const mine = rowsAfter.find(r => r.name === 'gui/layout');
        ev.filteredDomains = [...new Set(rowsAfter.filter(r => r.tick > fb.tick).map(r => r.name))].slice(0, 10);
        if (!mine) throw Error('gui/layout row not shown after typing filter');
        await shot('logger-filtered');
        const dbg = await near('debug', mine, m, 'toggle_button'); ev.debugToggle = dbg && [dbg.x, dbg.y]; await tap(dbg); const c0 = await count();
        await hit('ok', undefined, m); await settle(500); await cat('General'); await cat('Advanced'); const c1 = await count(); ev.layoutDebugLinesDuringUse = c1 - c0;
        // back to warn → stops
        await tap(await locate("Keep scrolling when mouse leaves window"), .3); await settle(300); const l2 = await locate("Logging"); m = await tick(); await tap(l2, .3); await settle(900); const fb2 = await get('filter_box', undefined, m); await tap(fb2); await page.keyboard.type('gui/layout', {delay: 30}); await settle(500);
        const mine2 = (await rows(m)).find(r => r.id === 'label' && r.name === 'gui/layout'); const warn = await near('warn', mine2, m, 'toggle_button'); await tap(warn); await hit('ok', undefined, m); await settle(500);
        const c2 = await count(); await cat('General'); await cat('Advanced'); const c3 = await count(); ev.layoutDebugLinesAfterWarn = c3 - c2; await closePrefs();
      } catch (e) { ev.error = e.message; try { await page.keyboard.press('Escape'); await settle(300); await closePrefs(); } catch {} }
      const ok = ev.layoutDebugLinesDuringUse > 0 && ev.layoutDebugLinesAfterWarn === 0;
      rec('Advanced', 'logging', ok ? 'pass' : 'fail', ev, ok ? undefined : 'Preferences > Advanced > Logging > type "gui/layout" in filter > tick Debug > OK > switch categories (expect "debug gui/layout" lines); reopen > Warning > OK (expect none).');
      await save();
    } else rec('Advanced', 'logging', 'untested', {reason: 'time budget'});
    rec('Advanced', 'coverage', 'info', {rows: bools.length + 4 + 1 + 2, note: '14 boolean + 4 int + compress_saves combo (3 choices) + 2 custom dialogs = 21 rows'});
  }

  // ---- Hotkeys -----------------------------------------------------------------------
  if (section('Hotkeys')) {
    const ev = {};
    try {
      await openPrefs(); let m = await cat('Hotkeys'); const total = new Set((await rows(m)).filter(r => r.id === 'lbl_desc').map(r => r.name)).size;
      const f = await get('filter', undefined, m); await tap(f); let m2 = await tick(); await page.keyboard.type('preferences', {delay: 30}); await settle(600);
      const byY = new Map(); for (const r of (await rows(0)).filter(r => r.id === 'lbl_desc').reverse()) byY.set(r.y, r);
      const lastFrame = [...byY.values()].filter(r => r.tick > m2); const newest = Math.max(...lastFrame.map(r => r.tick)); const shown = [...new Set(lastFrame.filter(r => r.tick > newest - 60).map(r => r.name))]; ev.filter = {visibleBefore: total, after: shown};
      rec('Hotkeys', 'filter', shown.length && shown.every(n => /prefer/i.test(n)) ? 'pass' : 'fail', ev.filter, 'Preferences > Hotkeys > type "preferences" in Filter; expect only Preferences actions.');
      const row = (await rows(m2)).find(r => r.id === 'lbl_desc' && /^Preferences$/.test(r.name)); await tap(row); await hit('btn_add_hotkey'); await settle(600);
      await page.keyboard.press('j'); await settle(600); const hk = (await rows(0)).find(r => r.id === 'lbl_hotkey' && Math.abs(r.y - row.y) < row.h); ev.bindLabel = hk?.name;
      await closePrefs(); const p = await prefsText(); ev.fileHasBinding = /command="?preferences"?[\s\S]{0,80}key="?j"?|key="?j"?[\s\S]{0,80}command="?preferences"?/.test(p);
      let mt = await tick(); await page.keyboard.press('j'); await settle(800); ev.jOpensPrefs = !!(await find(r => r.id === 'ok' && r.name === 'Close', mt));
      if (ev.jOpensPrefs) await closePrefs();
      rec('Hotkeys', 'btn_add_hotkey', ev.fileHasBinding && ev.jOpensPrefs ? 'pass' : 'fail', {bindLabel: ev.bindLabel, fileHasBinding: ev.fileHasBinding, jOpensPrefsAtTitle: ev.jOpensPrefs}, 'Hotkeys > filter "preferences" > select Preferences > Add Hotkey > press J > Close > press J at title.');
      await save();
      // clear
      await openPrefs(); m = await cat('Hotkeys'); await tap(await get('filter', undefined, m)); m2 = await tick(); await page.keyboard.type('preferences', {delay: 30}); await settle(600);
      const row2 = (await rows(m2)).find(r => r.id === 'lbl_desc' && /^Preferences$/.test(r.name)); await tap(row2); await hit('btn_clear_hotkey'); await settle(500); await closePrefs();
      mt = await tick(); await page.keyboard.press('j'); await settle(800); const stillJ = !!(await find(r => r.id === 'ok' && r.name === 'Close', mt)); if (stillJ) await closePrefs();
      rec('Hotkeys', 'btn_clear_hotkey', !stillJ ? 'pass' : 'fail', {jStillOpensPrefs: stillJ}, 'Hotkeys > select Preferences > Clear Hotkey > Close > press J at title (expect nothing).');
      // category menu
      await openPrefs(); m = await cat('Hotkeys'); const cm = await get('hotkey_category_menu', undefined, m); let m3 = await tick(); await tap(cm); await settle(500);
      const opts = (await rows(m3)).filter(r => r.type === 'label' || r.type === 'toggle_button'); const map = opts.find(r => /^Map Commands$/.test(r.name)) || opts.find(r => /Commands|General/.test(r.name));
      ev.catOptions = [...new Set(opts.map(r => r.name))].filter(Boolean).slice(0, 16);
      if (map) { await tap(map); await settle(300); }
      await page.keyboard.press('Escape'); await settle(500); const m4 = await tick(); await page.mouse.move(5, 5); await settle(200);
      const catMenuAfter = (await find(r => r.id === 'hotkey_category_menu', 0))?.name; ev.cat = {chosen: map?.name, menuLabel: catMenuAfter};
      rec('Hotkeys', 'hotkey_category_menu', map && catMenuAfter && catMenuAfter !== cm.name ? 'pass' : 'fail', ev.cat, 'Hotkeys > open category menu > tick Map Commands > dismiss; expect menu label to change and list filtered.');
      // reset defaults: bind, reset, verify
      await tap(await get('filter', undefined, 0)); await page.keyboard.type('preferences', {delay: 30}); await settle(500);
      try { await closePrefs(); } catch { await page.keyboard.press('Escape'); await settle(400); await closePrefs(); }
      await openPrefs(); m = await cat('Hotkeys'); await tap(await get('filter', undefined, m)); m2 = await tick(); await page.keyboard.type('preferences', {delay: 30}); await settle(600);
      const row3 = (await rows(m2)).find(r => r.id === 'lbl_desc' && /^Preferences$/.test(r.name));
      if (row3) { await tap(row3); await hit('btn_add_hotkey'); await settle(600); await page.keyboard.press('j'); await settle(500); }
      const mr = await tick(); await hit('btn_reset_hotkeys'); await settle(700); const conf = (await rows(mr)).filter(r => r.type === 'button').map(r => [r.id, r.name]); ev.resetDialogButtons = conf;
      const yes = (await rows(mr)).find(r => r.type === 'button' && /^(ok|yes)$/i.test(r.id) && r.name !== 'Close'); if (yes) { await tap(yes); await settle(500); }
      await closePrefs(); mt = await tick(); await page.keyboard.press('j'); await settle(800); const jAfterReset = !!(await find(r => r.id === 'ok' && r.name === 'Close', mt)); if (jAfterReset) await closePrefs();
      rec('Hotkeys', 'btn_reset_hotkeys', row3 && !jAfterReset ? 'pass' : 'fail', {confirmButtons: conf, jOpensPrefsAfterReset: jAfterReset}, 'Hotkeys > bind J to Preferences > Defaults (confirm) > Close > press J (expect nothing).');
    } catch (e) { rec('Hotkeys', 'error', 'fail', {error: e.message}); try { await page.keyboard.press('Escape'); await settle(300); await closePrefs(); } catch {} }
    await save();
  }

  // ---- Friends -----------------------------------------------------------------------
  if (section('Friends')) {
    const ev = {};
    try {
      await openPrefs(); await cat('Multiplayer'); const mt = await tick();
      const tab = (await rows(0)).filter(r => r.name === 'Friends').sort((a, b) => b.tick - a.tick)[0]; await tap(tab); await settle(600);
      const box = await get('friend_name_box', undefined, 0);
      const add = async (name, btn) => { await tap(box); await page.keyboard.press('Control+A'); await page.keyboard.press('Backspace'); await page.keyboard.type(name, {delay: 30}); await settle(200); const m = await tick(); await hit(btn); await settle(600); return m; };
      await add('qafriend', 'add_friend'); await add('qafoe', 'add_ignored'); const mb = await add('bad name!', 'add_friend');
      const after = await rows(mb); ev.errorDialog = after.filter(r => r.type === 'label' && /invalid|name/i.test(r.name)).map(r => r.name).slice(0, 3);
      const okBtn = after.find(r => r.type === 'button' && r.id === 'ok' && r.name !== 'Close'); if (okBtn) { await tap(okBtn); await settle(400); }
      ev.listed = [...new Set((await rows(mt)).filter(r => r.id === 'friend_name').map(r => r.name))];
      await closePrefs(); let p = await prefsText(); ev.fileAfterAdd = (p.match(/\[acquaintance\][\s\S]*?\[\/acquaintance\]/g) || []).map(s => s.replace(/\s+/g, ' '));
      // remove qafriend
      await openPrefs(); await cat('Multiplayer'); const t2 = (await rows(0)).filter(r => r.name === 'Friends').sort((a, b) => b.tick - a.tick)[0]; let m = await tick(); await tap(t2); await settle(600);
      const fr = (await rows(m)).find(r => r.id === 'friend_name' && r.name === 'qafriend') || (await rows(0)).find(r => r.id === 'friend_name' && r.name === 'qafriend');
      if (fr) { await tap(fr); await hit('remove'); await settle(500); }
      await closePrefs(); p = await prefsText(); ev.fileAfterRemove = (p.match(/\[acquaintance\][\s\S]*?\[\/acquaintance\]/g) || []).map(s => s.replace(/\s+/g, ' '));
      const has = (arr, n, s) => arr.some(a => a.includes(`nick="${n}"`) && a.includes(`status="${s}"`));
      rec('Friends', 'add_friend', has(ev.fileAfterAdd, 'qafriend', 'friend') ? 'pass' : 'fail', {listed: ev.listed, file: ev.fileAfterAdd}, 'Multiplayer > Friends > type qafriend > Add as Friend > Close.');
      rec('Friends', 'add_ignored', has(ev.fileAfterAdd, 'qafoe', 'ignore') ? 'pass' : 'fail', {file: ev.fileAfterAdd}, 'Multiplayer > Friends > type qafoe > Add as Ignored > Close.');
      rec('Friends', 'invalid_name_rejected', !ev.fileAfterAdd.some(a => a.includes('bad name')) ? 'pass' : 'fail', {errorDialog: ev.errorDialog, dismissedVia: okBtn ? 'ok' : 'none'});
      rec('Friends', 'remove', fr && !ev.fileAfterRemove.some(a => a.includes('"qafriend"')) && has(ev.fileAfterRemove, 'qafoe', 'ignore') ? 'pass' : 'fail', {file: ev.fileAfterRemove}, 'Multiplayer > Friends > select qafriend > Remove > Close.');
    } catch (e) { rec('Friends', 'error', 'fail', {error: e.message}); try { await page.keyboard.press('Escape'); await settle(300); await closePrefs(); } catch {} }
    await save();
  }

  // ---- In-game: Menu > Preferences > change > back to game ----------------------------
  if (section('InGame')) {
    const ev = {};
    try {
      let m = await tick(); await hit('campaign'); await settle(1500);
      const tut = (await rows(m)).find(r => /^Tutorial/.test(r.name)); ev.campaignListHasTutorial = !!tut; if (!tut) throw Error('Tutorial not in campaign list');
      await tap(tut); await settle(400); m = await tick(); await hit('ok', undefined, 0); await settle(2500);
      // wait for the game (theme drawn) and dismiss tutorial dialogs through their own buttons/taps
      for (let i = 0; i < 40; i++) {
        await settle(800); const fr = await rows(m); const btn = fr.find(r => r.type === 'button' && /^(ok|cancel)$/.test(r.id) && r.tick > m);
        const msg = fr.find(r => /message|speaker/.test(r.id));
        if (btn) { m = await tick(); await tap(btn); ev.dismissed = (ev.dismissed || 0) + 1; continue; }
        if (msg) { m = await tick(); await tapXY(viewport.width / 2, viewport.height * .45); ev.dismissed = (ev.dismissed || 0) + 1; continue; }
        if (i > 6) break;
      }
      // theme Menu button is not GUI2: OCR the backing-resolution canvas, transform to CSS
      const c = await canvasInfo(); const png = join(outDir, 'shots', `final-${device}-ingame.png`);
      const data = await page.evaluate(() => document.querySelector('canvas').toDataURL('image/png').split(',')[1]); await writeFile(png, Buffer.from(data, 'base64'));
      let lines = ocr(png); const menu = lines.find(l => /^Menu$/i.test(l.text.trim())); ev.ocrTop = lines.filter(l => l.y < .1).map(l => l.text).slice(0, 12);
      if (!menu) throw Error('in-game Menu button not found by OCR');
      const mx = c.x + menu.x * c.w, my = c.y + menu.y * c.h; m = await tick(); await tapXY(mx, my); await settle(700);
      const items = (await rows(m)).map(r => r.name).filter(Boolean); ev.menuItems = [...new Set(items)].slice(0, 25);
      const pi = (await rows(m)).find(r => /^Preferences$/.test(r.name)); if (!pi) throw Error('Preferences item not in in-game menu');
      const before = await fresh(); m = await tick(); await tap(pi); await settle(800); ev.prefsOpenedInGame = !!(await find(r => r.id === 'ok' && r.name === 'Close', m));
      await enterAdvanced(); const l = await locate("Show color cursors"); const tg = await near('value_toggle', l, 0, 'toggle_button'); await tap(tg); await settle(200);
      await closePrefs(); const after = await fresh(); ev.color_cursors = [before.color_cursors ?? '(default yes)', after.color_cursors];
      m = await tick(); await tapXY(mx, my); await settle(700); ev.menuReopens = (await rows(m)).some(r => /^Preferences$/.test(r.name)); await page.keyboard.press('Escape'); await settle(500);
      await shot('ingame-after');
      const ok = ev.prefsOpenedInGame && after.color_cursors !== (before.color_cursors ?? 'yes') && ev.menuReopens;
      rec('InGame', 'menu>preferences>change>return', ok ? 'pass' : 'fail', ev, ok ? undefined : 'Title > Tutorial > dismiss dialogs > Menu > Preferences > Advanced > toggle Show color cursors > Close > Menu again.');
    } catch (e) { rec('InGame', 'menu>preferences>change>return', 'fail', {...ev, error: e.message}); }
    await save();
  }
  await save({logTail: await page.evaluate(() => window.logTail.slice(-15))});
  console.log(outFile, results.filter(r => r.status === 'pass').length, '/', results.filter(r => r.status !== 'info').length, 'pass');
} catch (e) { errors.push('harness: ' + e.message); await save().catch(() => {}); console.error(e); }
finally { await browser.close(); await server.stop(); }
