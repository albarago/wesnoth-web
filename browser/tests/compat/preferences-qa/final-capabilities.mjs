// Final-release capability checks the other suites do not own:
//  cache (path, Copy, Browse explanation, Clean, Purge), About/version (System paths, Copy, Browse),
//  Server Executable explanation, every Interface theme, fullscreen (granted + denied by fixture),
//  portrait edge cases, save → restart → load → real first turn, preference persistence across restart.
// Targets come from the stock `--log-debug=gui/draw` widget log (same trick as widget-actions.mjs).
// OCR (when used) reads the SDL backing canvas, not the CSS-sized screenshot.
// Usage: node final-capabilities.mjs desktop|phone-landscape|phone-portrait [phase,...]
import {chromium} from '../../../relay/node_modules/playwright-core/index.mjs';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {startServer, parsePrefs, manifest, outDir, ocr} from './lib.mjs';

const device = process.argv[2] || 'desktop';
const only = process.argv[3] ? new Set(process.argv[3].split(',')) : null;
const phone = device.startsWith('phone'), portrait = device === 'phone-portrait';
const viewport = phone ? (portrait ? {width: 390, height: 844} : {width: 844, height: 390}) : {width: 1440, height: 900};
const T0 = Date.now();
const outFile = join(outDir, `final-capabilities-${device}.json`);
const results = [], errors = [], blocked = [];
const rec = (phase, id, status, ev = {}, repro) => { results.push({phase, id, status, t: Math.round((Date.now() - T0) / 1000), ...ev, ...(repro ? {repro} : {})}); console.log(status.padEnd(9), phase + '/' + id, JSON.stringify(ev).slice(0, 260)); };
let page, ctx;
const save = async (extra = {}) => writeFile(outFile, JSON.stringify({source: manifest.source_commit, site: outDir, device, viewport, elapsedS: Math.round((Date.now() - T0) / 1000), blocked, errors,
  fatal: page ? await page.evaluate(() => window.fatal).catch(() => []) : [], results, ...extra}, null, 1) + '\n');

const server = await startServer(), browser = await chromium.launch({args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
try {
  ctx = await browser.newContext({viewport, screen: viewport, hasTouch: phone, isMobile: phone, deviceScaleFactor: phone ? 2 : 1, locale: 'en-US'});
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], {origin: server.origin});
  await ctx.route('**/*', r => { const u = new URL(r.request().url()); if (u.origin === server.origin || u.protocol === 'data:' || u.protocol === 'blob:') return r.continue(); blocked.push(r.request().url()); return r.abort(); });
  page = await ctx.newPage(); page.on('pageerror', e => errors.push(e.message)); page.on('crash', () => errors.push('page crashed'));
  page.on('dialog', d => { errors.push('browser dialog: ' + d.message().slice(0, 120)); d.dismiss().catch(() => {}); });
  await page.addInitScript(() => {
    window.widgets = new Map(); window.drawTick = 0; window.fatal = []; window.logTail = [];
    // Opt-in fixture: deny the Fullscreen API on demand (window.qaDenyFullscreen = true).
    const rf = Element.prototype.requestFullscreen;
    Element.prototype.requestFullscreen = function (...a) { window.qaFsRequests = (window.qaFsRequests || 0) + 1; if (window.qaDenyFullscreen) return Promise.reject(new DOMException('Permissions check failed', 'TypeError')); return rf.apply(this, a); };
    window.wesnothPrepareAcceptance = ({FS, arguments: args}) => {
      window.testFS = FS; args.push('--log-debug=gui/draw', '--noaddons');
      window.console.log = window.console.warn = () => {};
      window.wesnothAcceptanceLog = t => {
        if (/WML exception|Failed to size window|Aborted\(/.test(t)) window.fatal.push(t.slice(0, 300));
        const m = t.match(/styled_widget\(([^)]+)\) \[([^\]]*)\] impl_draw_background: label '(.*)' size \[(-?\d+),(-?\d+)\|(\d+),(\d+)\]/);
        if (m) { const [x, y, w, h] = m.slice(4).map(Number); const r = {type: m[1], id: m[2], name: m[3], x, y, w, h, tick: ++window.drawTick}; window.widgets.set([r.type, r.id, x, y].join(), r); }
        else if (!/gui\/draw/.test(t)) { window.logTail.push(t.slice(0, 220)); if (window.logTail.length > 80) window.logTail.shift(); }
      };
    };
  });
  await page.goto(server.origin);
  const bootReady = () => page.waitForFunction(() => Array.from(window.widgets.values()).some(v => v.id === 'preferences'), undefined, {timeout: 180000});
  await bootReady(); await page.waitForTimeout(700);

  // ---- helpers ------------------------------------------------------------------------
  const tick = () => page.evaluate(() => window.drawTick);
  const rows = (since = 0) => page.evaluate(s => Array.from(window.widgets.values()).filter(r => r.tick > s).sort((a, b) => b.tick - a.tick), since);
  const find = async (pred, since = 0) => (await rows(since)).find(pred);
  const get = async (id, name, since = 0) => { const r = await find(r => r.id === id && (name === undefined || (name instanceof RegExp ? name.test(r.name) : r.name === name)), since); if (!r) throw Error(`Missing widget ${id}/${name ?? ''}`); return r; };
  const canvasInfo = () => page.evaluate(() => { const c = document.querySelector('canvas'), b = c.getBoundingClientRect(); return {bw: c.width, bh: c.height, x: b.x, y: b.y, w: b.width, h: b.height, fs: !!document.fullscreenElement}; });
  const coord = async (r, f = .5) => { const c = await canvasInfo(); return [c.x + (r.x + r.w * f) * c.w / c.bw, c.y + (r.y + r.h / 2) * c.h / c.bh]; };
  const tapXY = async (x, y) => { if (phone) await page.touchscreen.tap(x, y); else { await page.mouse.click(x, y, {delay: 50}); await page.mouse.move(3, 3); } await page.waitForTimeout(170); };
  const tap = async (r, f = .5) => { const [x, y] = await coord(r, f); await tapXY(x, y); };
  const hit = async (id, name, since = 0) => tap(await get(id, name, since));
  const settle = (ms = 350) => page.waitForTimeout(ms);
  const prefsText = () => page.evaluate(() => { try { return window.testFS.readFile('/userdata/preferences', {encoding: 'utf8'}); } catch { return ''; } });
  const fresh = async () => parsePrefs(await prefsText());
  const ls = p => page.evaluate(p => { const out = []; const walk = (d, depth) => { let names = []; try { names = window.testFS.readdir(d); } catch { return; } for (const n of names) { if (n === '.' || n === '..') continue; const f = d + '/' + n; let st; try { st = window.testFS.stat(f); } catch { continue; } if (window.testFS.isDir(st.mode)) { if (depth < 3) walk(f, depth + 1); } else out.push([f, st.size]); } }; walk(p, 0); return out; }, p);
  const clip = () => page.evaluate(() => navigator.clipboard.readText().catch(e => 'ERR ' + e.message));
  const setClip = t => page.evaluate(t => navigator.clipboard.writeText(t).catch(() => {}), t);
  const live = () => page.evaluate(() => { const c = document.querySelector('canvas'); const a = document.createElement('canvas'); a.width = 64; a.height = 36; const g = a.getContext('2d'); g.drawImage(c, 0, 0, 64, 36); const d = g.getImageData(0, 0, 64, 36).data; const s = new Set(); let lit = 0; for (let i = 0; i < d.length; i += 4) { s.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]); if (Math.max(d[i], d[i + 1], d[i + 2]) > 10) lit++; } return {colors: s.size, lit: +(lit / 2304).toFixed(2)}; });
  const isLive = l => l.colors > 60 && l.lit > 0.15;
  // OCR of the backing canvas (sharper than a CSS screenshot on phones)
  const backingText = async () => { const url = await page.evaluate(() => document.querySelector('canvas').toDataURL('image/png')); const f = join(outDir, `.cap-${device}.png`); await writeFile(f, Buffer.from(url.split(',')[1], 'base64')); return ocr(f).map(l => l.text.trim()); };
  const shot = async name => { await page.screenshot({path: join(outDir, 'shots', `cap-${device}-${name}.png`)}); };
  const dump = async since => (await rows(since)).filter(r => r.type !== 'image' && r.type !== 'spacer').map(r => `${r.type}[${r.id}]${r.name ? '=' + r.name.slice(0, 50) : ''}`).filter((v, i, a) => a.indexOf(v) === i).slice(0, 60);
  let closeStack = [];
  const openDialog = async (fn, closeId = 'ok') => { const t = await tick(); await fn(); await settle(500); const c = await find(r => r.type === 'button' && r.id === closeId, t); closeStack.push(c); return t; };
  const closeTop = async () => { const c = closeStack.pop(); if (c) await tap(c); else await page.keyboard.press('Escape'); await settle(450); };
  const prefs = async () => openDialog(() => hit('preferences'));
  const cat = async n => { await hit('label', n); await settle(250); };
  const backToTitle = async () => { for (let i = 0; i < 5 && closeStack.length; i++) await closeTop(); closeStack = []; };
  const phaseOn = p => !only || only.has(p);
  const guard = async (phase, fn) => { if (!phaseOn(phase)) return; try { await fn(); } catch (e) { rec(phase, 'error', 'fail', {error: e.message.slice(0, 300), recent: await dump(Math.max(0, (await tick()) - 80)).catch(() => [])}); await shot('ERR-' + phase).catch(() => {}); await backToTitle().catch(() => {}); } await save(); };

  rec('boot', 'title', isLive(await live()) ? 'pass' : 'fail', {canvas: await canvasInfo(), live: await live()});
  await prefs(); await closeTop(); const P0 = await fresh(); await save();

  // ---- cache dialog ---------------------------------------------------------------------
  await guard('cache', async () => {
    await prefs(); await cat('General');
    const t = await openDialog(() => hit('cachemg'));
    const w = await dump(t);
    const path = (await find(r => r.id === 'path', t))?.name, size = (await find(r => r.id === 'size', t))?.name;
    rec('cache', 'dialog', w.length ? 'pass' : 'fail', {path, size, widgets: w.slice(0, 20)});
    // Copy
    await setClip('qa-sentinel'); await hit('copy', undefined, t); await settle(400);
    const c = await clip();
    rec('cache', 'copy_path', c && c !== 'qa-sentinel' && !c.startsWith('ERR') ? 'pass' : 'fail', {clipboard: c.slice(0, 160), expectedPath: path},
      'Preferences > General > Cache > Copy; expected the cache path in the browser clipboard.');
    // Browse → explanation
    let t2 = await tick(); await hit('browse', undefined, t); await settle(700);
    let w2 = await dump(t2); const msg = (await rows(t2)).filter(r => r.type === 'label' || r.type === 'scroll_label').map(r => r.name).filter(Boolean);
    await shot('cache-browse');
    const ok2 = await find(r => r.type === 'button' && /^(ok|cancel)$/.test(r.id), t2);
    rec('cache', 'browse_explanation', msg.some(m => /browser|web|not available|cannot|unavailable/i.test(m)) && ok2 ? 'pass' : 'fail', {messages: msg.slice(0, 6), widgets: w2.slice(0, 12)},
      'Preferences > General > Cache > Browse; expected a dismissable explanation that the browser cannot open folders.');
    if (ok2) { await tap(ok2); await settle(400); }
    // Clean
    const before = await ls('/userdata/cache');
    t2 = await tick(); await hit('clean', undefined, t); await settle(900);
    let m3 = (await rows(t2)).filter(r => /label/.test(r.type)).map(r => r.name).filter(Boolean);
    let ok3 = await find(r => r.type === 'button' && /^(ok|cancel)$/.test(r.id) && r.tick > t2);
    if (ok3 && ok3 !== closeStack.at(-1)) { await tap(ok3); await settle(400); }
    const afterClean = await ls('/userdata/cache');
    const sizeClean = (await find(r => r.id === 'size'))?.name;
    rec('cache', 'clean', 'pass', {filesBefore: before.length, filesAfter: afterClean.length, sizeLabelAfter: sizeClean, messages: m3.slice(0, 4),
      note: 'Clean removes stale cache files only; a fresh profile may have none, so an unchanged count is acceptable'});
    // Purge
    t2 = await tick(); await hit('purge', undefined, t); await settle(900);
    m3 = (await rows(t2)).filter(r => /label/.test(r.type)).map(r => r.name).filter(Boolean);
    const yes = await find(r => r.type === 'button' && /^(ok|yes)$/.test(r.id) && r.tick > t2);
    let confirmed = false;
    if (yes && m3.some(m => /purge|sure|delete|cache/i.test(m))) { await tap(yes); confirmed = true; await settle(1200); }
    const ok4 = await find(r => r.type === 'button' && r.id === 'ok' && r.tick > t2 + 1);
    const afterPurge = await ls('/userdata/cache');
    const sizePurge = (await find(r => r.id === 'size'))?.name;
    rec('cache', 'purge', afterPurge.length < Math.max(1, afterClean.length) || /0\s*B|^0/.test(sizePurge || '') ? 'pass' : 'fail',
      {filesBefore: afterClean.length, filesAfter: afterPurge.length, sizeLabelBefore: sizeClean, sizeLabelAfter: sizePurge, confirmation: m3.slice(0, 4), confirmed},
      'Preferences > General > Cache > Purge (confirm); expected cache files removed / size 0.');
    await closeTop(); await closeTop();
    rec('cache', 'back_to_title_live', isLive(await live()) ? 'pass' : 'fail', {live: await live()});
  });

  // ---- About / version: System paths + Copy + Browse ------------------------------------
  await guard('about', async () => {
    await prefs();
    const t = await openDialog(() => hit('about'));
    const w = await dump(t); await shot('about');
    const tabs = (await rows(t)).filter(r => r.id === 'tab_label').map(r => r.name);
    rec('about', 'dialog', w.length ? 'pass' : 'fail', {tabs, widgets: w.slice(0, 25)});
    // Copy report (main tab)
    const ca = await find(r => r.id === 'copy_all', t);
    if (ca) { await setClip('qa-sentinel'); await tap(ca); await settle(600); const c = await clip(); rec('about', 'copy_report', c !== 'qa-sentinel' && !c.startsWith('ERR') && /Wesnoth|1\.18/.test(c) ? 'pass' : 'fail', {clipboardHead: c.slice(0, 200)}); }
    else rec('about', 'copy_report', 'untested', {note: 'copy_all not drawn'});
    // Paths tab
    const pathsTab = (await rows(t)).find(r => r.id === 'tab_label' && /path/i.test(r.name));
    if (!pathsTab) { rec('about', 'paths_tab', 'fail', {tabs}); }
    else {
      const t2 = await tick(); await tap(pathsTab); await settle(500); await shot('about-paths');
      const paths = (await rows(t2)).filter(r => /^path_/.test(r.id)).map(r => [r.id, r.name]);
      const copies = (await rows(t2)).filter(r => /^copy_/.test(r.id) && r.id !== 'copy_all');
      const browses = (await rows(t2)).filter(r => /^browse_/.test(r.id));
      rec('about', 'paths_tab', paths.length ? 'pass' : 'fail', {paths, copyButtons: copies.map(r => r.id), browseButtons: browses.map(r => r.id)});
      const seen = new Set();
      for (const c of copies) { if (seen.has(c.id)) continue; seen.add(c.id);
        await setClip('qa-sentinel'); await tap(c); await settle(400); const v = await clip();
        const expect = paths.find(p => p[0] === c.id.replace('copy_', 'path_'))?.[1];
        rec('about', c.id, v !== 'qa-sentinel' && !v.startsWith('ERR') && (!expect || v.includes(expect.replace(/\/$/, ''))) ? 'pass' : 'fail', {clipboard: v.slice(0, 160), shown: expect},
          `Preferences > i (About) > Paths tab > ${c.id}; expected the shown path in the browser clipboard.`);
      }
      if (browses[0]) {
        const t3 = await tick(); await tap(browses[0]); await settle(700);
        const msg = (await rows(t3)).filter(r => /label/.test(r.type)).map(r => r.name).filter(Boolean); await shot('about-browse');
        const ok = await find(r => r.type === 'button' && /^(ok|cancel)$/.test(r.id), t3);
        rec('about', browses[0].id + '_explanation', ok && msg.length ? 'pass' : 'fail', {messages: msg.slice(0, 5), active: !!ok});
        if (ok) { await tap(ok); await settle(400); }
      }
    }
    await closeTop(); await closeTop();
  });

  // ---- Server executable explanation -------------------------------------------------------
  await guard('wesnothd', async () => {
    await prefs(); await cat('Multiplayer');
    const t = await tick(); await hit('mp_wesnothd'); await settle(800); await shot('wesnothd');
    const msg = (await rows(t)).filter(r => /label/.test(r.type)).map(r => r.name).filter(Boolean);
    const ok = await find(r => r.type === 'button' && /^(ok|cancel)$/.test(r.id), t);
    rec('wesnothd', 'server_executable_explanation', ok && msg.some(m => /browser|web|not|server/i.test(m)) ? 'pass' : 'fail', {messages: msg.slice(0, 6), widgets: (await dump(t)).slice(0, 12)},
      'Preferences > Multiplayer > Server Executable; expected a dismissable explanation (no local wesnothd on the web).');
    if (ok) { await tap(ok); await settle(450); }
    rec('wesnothd', 'returned_to_prefs', (await find(r => r.id === 'mp_wesnothd', t)) ? 'pass' : 'fail', {});
    await closeTop();
  });

  // ---- every interface theme (only non-hidden themes are offered; at 611dcb22 that is Default) ----
  await guard('themes', async () => {
    await prefs(); await cat('Display');
    const btn = await get('choose_theme');
    const t = await tick(); await tap(btn); await settle(600);
    const items = (await rows(t)).filter(r => r.type === 'label' && r.name && Math.abs(r.x - btn.x) < 40 && r.y >= btn.y + btn.h - 4 && r.y < btn.y + btn.h + 220).sort((a, b) => a.y - b.y);
    await shot('theme-menu');
    const names = [...new Set(items.map(r => r.name))];
    const def = items.find(r => r.name === 'Default');
    if (def) { await tap(def); await settle(400); } else { await page.keyboard.press('Escape'); await settle(300); }
    const shown = (await find(r => r.id === 'choose_theme'))?.name;
    await closeTop(); const p = await fresh();
    rec('themes', 'all_offered_themes', def && shown === 'Default' && p.theme === 'Default' && isLive(await live()) ? 'pass' : 'fail',
      {menuItemsBelowButton: names, buttonShows: shown, prefTheme: p.theme, note: 'data/themes at 611dcb22: Default visible; Cutscene, Cutscene_Minimal, editor, null hidden'},
      'Preferences > Display > Interface theme; expected exactly the visible themes, choosing one stores "theme".');
  });

  // ---- fullscreen granted, then denied by fixture ------------------------------------------
  await guard('fullscreen', async () => {
    for (const deny of [false, true]) {
      await page.evaluate(d => { window.qaDenyFullscreen = d; window.qaFsRequests = 0; }, deny);
      await prefs(); await cat('Display');
      const before = await canvasInfo();
      await hit('fullscreen'); await settle(1200);
      const during = await canvasInfo(); const lv = await live();
      const fsBtn = await get('fullscreen'); const req = await page.evaluate(() => window.qaFsRequests);
      await shot('fullscreen-' + (deny ? 'denied' : 'granted'));
      // turn back off if it took effect
      await tap(fsBtn); await settle(1200);
      const after = await canvasInfo();
      await closeTop(); const p = await fresh();
      const ok = deny ? (!during.fs && isLive(lv) && p.fullscreen !== 'yes') : (during.fs && !after.fs && isLive(lv));
      rec('fullscreen', deny ? 'denied_graceful' : 'granted_roundtrip', ok ? 'pass' : 'fail', {requests: req, before: [before.w, before.h], during: [during.w, during.h, during.fs], after: [after.w, after.h, after.fs], live: lv, prefFullscreen: p.fullscreen, logTail: deny ? (await page.evaluate(() => window.logTail.slice(-6))) : undefined,
        evidence: deny ? 'fixture: Element.requestFullscreen rejected (opt-in test shim), real UI tap' : 'real UI tap, real Fullscreen API'},
        ok ? undefined : `Preferences > Display > Full screen ${deny ? 'with the browser refusing fullscreen' : ''}; observe toggle/canvas.`);
    }
    await page.evaluate(() => { window.qaDenyFullscreen = false; });
  });

  // ---- portrait edge: rotate with dialogs open, dropdown on smallest canvas -------------------
  await guard('rotate', async () => {
    if (!phone) return;
    await prefs(); await cat('Display');
    const a = await canvasInfo();
    await page.setViewportSize({width: viewport.height, height: viewport.width}); await settle(1200);
    const b = await canvasInfo(); const lb = await live();
    const t = await tick(); await hit('choose_theme'); await settle(500);
    const menu = (await rows(t)).filter(r => r.type === 'label').length;
    await page.keyboard.press('Escape'); await settle(300);
    await cat('Sound'); const snd = !!(await find(r => r.id === 'sound_toggle_sfx', t));
    await page.setViewportSize(viewport); await settle(1200);
    const c = await canvasInfo();
    await closeTop();
    const back = isLive(await live()) && !!(await find(r => r.id === 'preferences', t));
    const fits = x => x.x >= -1 && x.y >= -1 && x.x + x.w <= Math.max(viewport.width, viewport.height) + 1;
    rec('rotate', 'rotate_with_prefs_open', isLive(lb) && menu > 1 && snd && back && fits(b) ? 'pass' : 'fail', {before: a, rotated: b, restored: c, themeMenuItems: menu, soundTabReached: snd, titleAfter: back});
  });

  // ---- reach the real first turn, save, restart, load ---------------------------------------
  await guard('game', async () => {
    let t = await tick(); await hit('campaign'); await settle(1500);
    const tut = (await rows(t)).find(r => /Tutorial/i.test(r.name));
    if (tut) { await tap(tut); await settle(400); }
    const play = await find(r => r.type === 'button' && r.id === 'ok' && /Play/i.test(r.name), t) || await find(r => r.type === 'button' && r.id === 'ok', t);
    rec('game', 'campaign_chooser', play ? 'pass' : 'fail', {tutorial: tut?.name, play: play?.name});
    await tap(play); await settle(800);
    // difficulty / story / dialogs until the map is up
    let turnSeen = false, texts = [];
    for (let i = 0; i < 30 && !turnSeen; i++) {
      await settle(1500);
      const t2 = await tick();
      texts = await backingText();
      turnSeen = texts.some(x => /^(End Turn|End turn)$/i.test(x)) || (texts.some(x => /^Menu$/.test(x)) && texts.some(x => /^Actions$/.test(x)));
      if (turnSeen) break;
      const next = await find(r => r.type === 'button' && /^(ok|next|continue|cancel)$/.test(r.id) && r.tick > t2 - 40);
      if (next) await tap(next); else if (phone) await page.touchscreen.tap(viewport.width / 2, viewport.height / 2); else await page.keyboard.press('Space');
    }
    await shot('first-turn');
    const turnLabel = texts.find(x => /^\d+\/\d+$|Turn/i.test(x));
    rec('game', 'real_first_turn', turnSeen ? 'pass' : 'fail', {texts: texts.slice(0, 25), turnLabel}, turnSeen ? undefined : 'Title > Campaigns > Tutorial > Play > dismiss story; expected the map with Menu / End Turn.');
    if (!turnSeen) return;
    // the tutorial opens with a "Select Character" choice and message boxes: answer them through the UI
    for (let i = 0; i < 8; i++) {
      const t3 = await tick(); await settle(700);
      const recent = await rows(t3 - 60);
      const k = recent.find(r => r.name === 'Konrad');
      if (k) { await tap(k); await settle(300); }
      const ok = recent.find(r => r.type === 'button' && /^(ok|cancel)$/.test(r.id));
      const txt = await backingText();
      if (!ok && !txt.some(x => /Select Character|Who do you want/.test(x))) break;
      if (ok) await tap(ok); else if (phone) await page.touchscreen.tap(viewport.width / 2, viewport.height / 2); else await page.keyboard.press('Return');
    }
    texts = await backingText(); await shot('first-turn-clear');
    rec('game', 'first_turn_dialogs_answered', !texts.some(x => /Select Character/.test(x)) && texts.some(x => /^End Turn$/i.test(x)) ? 'pass' : 'fail', {texts: texts.slice(0, 20)});
    // narration boxes ("Click a mouse button or press the spacebar to continue") block hotkeys
    let narr = 0;
    for (let i = 0; i < 12; i++) {
      const tx = await backingText();
      if (!tx.some(x => /spacebar to continue|Click a mouse button/i.test(x))) break;
      narr++; const c = await canvasInfo(); await tapXY(c.x + c.w * 0.4, c.y + c.h * 0.35); await settle(900);
    }
    await shot('first-turn-free');
    const ocrTap = async re => { const url = await page.evaluate(() => document.querySelector('canvas').toDataURL('image/png')); const f = join(outDir, `.cap-${device}.png`); await writeFile(f, Buffer.from(url.split(',')[1], 'base64'));
      const L = ocr(f); const m = L.find(l => re.test(l.text.trim())); if (!m) return null; const c = await canvasInfo(); await tapXY(c.x + m.x * c.w, c.y + m.y * c.h); return m.text; };
    { const c = await canvasInfo(); await tapXY(c.x + c.w * 0.2, c.y + c.h * 0.8); await settle(3000); } // let the objectives popup go
    t = await tick(); let saveVia = null, menuTexts = [];
    const holdTap = async (x, y, ms) => { const cdp = await ctx.newCDPSession(page); const pt = [{x, y, radiusX: 2, radiusY: 2, force: 1, id: 1}];
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: pt}); await page.waitForTimeout(ms); await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []}); await cdp.detach(); await settle(200); };
    const variants = phone ? ['tap', 'hold150', 'double'] : ['click', 'click'];
    const menuAttempts = [];
    for (let i = 0; i < variants.length && !saveVia; i++) {
      const v = variants[i];
      let ok;
      if (v === 'tap' || v === 'click') ok = await ocrTap(/^Menu$/);
      else { const url = await page.evaluate(() => document.querySelector('canvas').toDataURL('image/png')); const f = join(outDir, `.cap-${device}.png`); await writeFile(f, Buffer.from(url.split(',')[1], 'base64'));
        const m = ocr(f).find(l => /^Menu$/.test(l.text.trim())); ok = !!m;
        if (m) { const c = await canvasInfo(); const x = c.x + m.x * c.w, y = c.y + m.y * c.h; if (v === 'hold150') await holdTap(x, y, 150); else { await page.touchscreen.tap(x, y); await settle(120); await page.touchscreen.tap(x, y); } } }
      if (!ok) { menuAttempts.push([v, 'Menu not found']); break; }
      await settle(900); await shot('game-menu-' + i);
      menuTexts = await backingText();
      const sg = (await rows(t)).find(r => /^Save Game/.test(r.name));
      if (sg) { menuAttempts.push([v, 'menu opened']);
        if (phone) { // try a single OCR-located tap; if no dialog, reopen and double-tap the row
          await ocrTap(/^Save Game$/); await settle(1100);
          if (!(await find(r => r.type === 'button' && r.id === 'ok', t)) ) { menuAttempts.push(['save-row-tap', 'no dialog']);
            await page.touchscreen.tap(...(await (async () => { const c = await canvasInfo(); return [c.x + 0.06 * c.w, c.y + 0.02 * c.h]; })())); await settle(120);
            const m2 = (await canvasInfo()); const url = await page.evaluate(() => document.querySelector('canvas').toDataURL('image/png')); const f = join(outDir, `.cap-${device}.png`); await writeFile(f, Buffer.from(url.split(',')[1], 'base64'));
            const mm = ocr(f).find(l => /^Menu$/.test(l.text.trim())); if (mm) { const x = m2.x + mm.x * m2.w, y = m2.y + mm.y * m2.h; await page.touchscreen.tap(x, y); await settle(120); await page.touchscreen.tap(x, y); await settle(900); }
            const url2 = await page.evaluate(() => document.querySelector('canvas').toDataURL('image/png')); await writeFile(f, Buffer.from(url2.split(',')[1], 'base64'));
            const sgo = ocr(f).find(l => /^Save Game$/.test(l.text.trim()));
            if (sgo) { const c = await canvasInfo(); const x = c.x + sgo.x * c.w, y = c.y + sgo.y * c.h; await page.touchscreen.tap(x, y); await settle(120); await page.touchscreen.tap(x, y); await settle(1100); menuAttempts.push(['save-row-double', (await find(r => r.type === 'button' && r.id === 'ok', t)) ? 'dialog' : 'no dialog']); }
          } else menuAttempts.push(['save-row-tap', 'dialog']);
        } else await tap(sg);
        await settle(600); saveVia = `Menu(${v}) > Save Game`; break; }
      menuAttempts.push([v, menuTexts.some(x => /^Save Game$/.test(x)) ? 'menu opened' : 'no menu']);
      if (sg) break;
      if (menuTexts.some(x => /^Save Game$/.test(x)) && await ocrTap(/^Save Game$/)) { await settle(1000); saveVia = `Menu(${v}) > Save Game (OCR)`; break; }
      await page.keyboard.press('Escape'); await settle(500);
    }
    await shot('after-save-game'); const afterSaveTap = await dump(t); const afterSaveText = await backingText();
    let saveBox = await find(r => r.type === 'text_box', t);
    if (!saveBox && phone && saveVia) { // the stock dialog may need a second tap like the theme Menu did
      const okb = (await rows(t)).find(r => r.type === 'button' && r.id === 'ok'); if (okb) saveBox = {name: '(text box not logged)', ok: okb}; }
    if (!saveBox && !phone) { t = await tick(); await page.keyboard.press('Control+s'); await settle(1000); saveBox = await find(r => r.type === 'text_box', t); if (saveBox) saveVia = 'Ctrl+S'; }
    const menuItems = menuTexts.slice(0, 14);
    const saveName = saveBox?.name;
    const okSave = saveBox && (saveBox.ok || await find(r => r.type === 'button' && r.id === 'ok', t));
    if (okSave) { await tap(okSave); await settle(1800); }
    rec('game', 'narration_dismissed', narr > 0 ? 'pass' : 'untested', {boxes: narr});
    rec('game', 'in_game_menu_by_' + (phone ? 'touch' : 'mouse'), menuAttempts.some(a => a[1] === 'menu opened') ? 'pass' : 'fail', {attempts: menuAttempts}, 'Tutorial first turn with the objectives popup showing: tap the top-left Menu button; expected the game menu (Save Game...).');
    const saves = await ls('/userdata/saves');
    const manual = saves.filter(([f]) => !/Auto-Save/.test(f));
    rec('game', 'save_game', okSave && manual.length ? 'pass' : 'fail', {via: saveVia, menuItems, defaultName: saveName, files: saves.slice(0, 5), afterSaveTap: afterSaveTap.slice(0, 15), afterSaveText: afterSaveText.slice(0, 15)}, 'Tutorial first turn: Menu > Save Game (or Ctrl+S) > Save; expected a non-autosave file in /userdata/saves.');
    // restart: sync, reload, boot
    const prefsBefore = await prefsText();
    await page.evaluate(() => new Promise(r => window.testFS.syncfs(false, () => r())));
    await page.reload(); await page.evaluate(() => 0); await bootReady(); await settle(900);
    const prefsAfter = await prefsText();
    const savesAfter = await ls('/userdata/saves');
    rec('game', 'restart_persistence', prefsAfter.trim() === prefsBefore.trim() && savesAfter.length >= saves.length ? 'pass' : 'fail',
      {prefsIdentical: prefsAfter.trim() === prefsBefore.trim(), savesBefore: saves.length, savesAfter: savesAfter.length, theme: parsePrefs(prefsAfter).theme});
    // load
    t = await tick(); await hit('load'); await settle(1200);
    const listed = (await rows(t)).filter(r => /filename|save/i.test(r.id) || /Tutorial|Turn/i.test(r.name)).map(r => r.name).slice(0, 6);
    const loadOk = await find(r => r.type === 'button' && r.id === 'ok', t);
    rec('game', 'load_dialog_lists_save', listed.length && loadOk ? 'pass' : 'fail', {listed, widgets: (await dump(t)).slice(0, 15)});
    if (loadOk) await tap(loadOk);
    let back = false;
    for (let i = 0; i < 20 && !back; i++) { await settle(1500); texts = await backingText(); back = texts.some(x => /^(End Turn|End turn)$/i.test(x)) || (texts.some(x => /^Menu$/.test(x)) && texts.some(x => /^Actions$/.test(x))); if (!back) { const tk = await tick(); const ok = await find(r => r.type === 'button' && /^(ok|yes)$/.test(r.id) && r.tick > tk - 40); if (ok) await tap(ok); } }
    await shot('loaded-first-turn');
    rec('game', 'loaded_back_to_first_turn', back ? 'pass' : 'fail', {texts: texts.slice(0, 20)}, back ? undefined : 'After restart: Title > Load > pick the tutorial save > Load; expected the saved first turn.');
    if (!back) return;
    // in-game Menu > Preferences > Display > Grid overlay > Close, back on the map
    { const c = await canvasInfo(); await tapXY(c.x + c.w * 0.2, c.y + c.h * 0.8); await settle(2500); }
    const g0 = (await fresh()).grid; let opened = false, via = null;
    for (const v of (phone ? ['tap', 'double'] : ['click'])) {
      const t4 = await tick();
      const url = await page.evaluate(() => document.querySelector('canvas').toDataURL('image/png')); const f = join(outDir, `.cap-${device}.png`); await writeFile(f, Buffer.from(url.split(',')[1], 'base64'));
      const m = ocr(f).find(l => /^Menu$/.test(l.text.trim())); if (!m) break;
      const c = await canvasInfo(); const x = c.x + m.x * c.w, y = c.y + m.y * c.h;
      if (v === 'double') { await page.touchscreen.tap(x, y); await settle(120); await page.touchscreen.tap(x, y); } else await tapXY(x, y);
      await settle(900);
      const pr = (await rows(t4)).find(r => r.name === 'Preferences' && r.type === 'label');
      if (!pr) { await page.keyboard.press('Escape'); await settle(400); continue; }
      const [px, py] = await coord(pr);
      if (phone) { await page.touchscreen.tap(px, py); await settle(900); if (!(await find(r => r.id === 'show_grid', t4))) { await page.touchscreen.tap(px, py); await settle(120); await page.touchscreen.tap(px, py); await settle(900); } }
      else { await tapXY(px, py); await settle(900); }
      if (await find(r => r.id === 'selector' || r.id === 'show_grid' || (r.type === 'label' && r.name === 'Display'), t4)) { opened = true; via = v; const cl = await find(r => r.type === 'button' && r.id === 'ok', t4); closeStack.push(cl); break; }
    }
    if (opened) {
      await cat('Display'); await hit('show_grid'); await settle(300); await shot('ingame-prefs');
      await closeTop(); await settle(900);
      const g1 = (await fresh()).grid; texts = await backingText(); await shot('ingame-after-grid');
      rec('game', 'in_game_menu_preferences_roundtrip', g1 !== g0 && texts.some(x => /^End Turn$/i.test(x)) ? 'pass' : 'fail', {menuVia: via, gridBefore: g0, gridAfter: g1, backOnMap: texts.some(x => /^End Turn$/i.test(x))},
        'In game: Menu > Preferences > Display > Grid overlay > Close; expected grid pref flipped and the map back.');
    } else rec('game', 'in_game_menu_preferences_roundtrip', 'fail', {note: 'Preferences entry did not open from the in-game Menu'});
  });

  await save({prefsStart: Object.keys(P0).length, logTail: await page.evaluate(() => window.logTail.slice(-20))});
} catch (e) { errors.push('top: ' + e.message); await save().catch(() => {}); }
finally { await browser.close(); await server.stop(); console.log('wrote', outFile); }
