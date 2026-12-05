// Shared core for the focused Advanced-dialog tests (advanced-logging.mjs, advanced-orbs.mjs).
// Pinned build: WESNOTH_QA_SITE must name an immutable release directory (not the `current` link)
// whose manifest source commit starts with QA_EXPECT_COMMIT (default 8e7cf67b).
// Targets come from the stock `--log-debug=gui/draw` widget log. Every lookup is restricted to
// widgets drawn after a tick mark taken just before the action, so no stale coordinates are reused.
// Usage of a test: node <test>.mjs desktop|phone-landscape
import {chromium} from '../../../relay/node_modules/playwright-core/index.mjs';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {basename, join} from 'node:path';
import {manifest, ocr, outDir, parsePrefs, site, startServer} from './lib.mjs';

export const expectCommit = process.env.QA_EXPECT_COMMIT;
export const device = process.argv[2] || 'desktop';
if (!['desktop', 'phone-landscape'].includes(device)) throw Error(`unsupported device ${device}`);
export const phone = device !== 'desktop';
export const viewport = phone ? {width: 844, height: 390} : {width: 1440, height: 900};

const sha = p => new Promise((ok, no) => { const h = createHash('sha256'); createReadStream(p).on('data', d => h.update(d)).on('end', () => ok(h.digest('hex'))).on('error', no); });
export async function pin() {
  if (!process.env.WESNOTH_QA_SITE) throw Error('set WESNOTH_QA_SITE to the immutable release directory');
  if (basename(process.env.WESNOTH_QA_SITE.replace(/\/$/, '')) === 'current') throw Error('WESNOTH_QA_SITE must not be the mutable `current` link');
  if (!expectCommit) throw Error('Set QA_EXPECT_COMMIT to the expected source hash');
  if (!manifest.source_commit.startsWith(expectCommit)) throw Error(`site ${site} is ${manifest.source_commit}, expected ${expectCommit}`);
  const sums = Object.fromEntries((await readFile(join(site, 'SHA256SUMS'), 'utf8')).trim().split('\n').map(l => l.trim().split(/\s+\*?/)).map(([h, f]) => [f, h]));
  const files = {};
  for (const f of ['index.html', 'wesnoth.js', 'wesnoth.wasm']) { const h = await sha(join(site, f)); files[f] = {sha256: h, matchesSHA256SUMS: sums[f] === h}; if (sums[f] !== h) throw Error(`${f} does not match SHA256SUMS`); }
  return {site, release: basename(site), sourceCommit: manifest.source_commit, files};
}

export async function start(name, {logDomains = []} = {}) {
  const pinned = await pin();
  const evDir = join(outDir, 'advanced-dialogs'); await mkdir(join(evDir, 'shots'), {recursive: true});
  const outFile = join(evDir, `${name}-${device}.json`);
  const T0 = Date.now(), results = [], errors = [], blocked = [];
  const server = await startServer();
  const browser = await chromium.launch({args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
  const ctx = await browser.newContext({viewport, screen: viewport, hasTouch: phone, isMobile: phone, deviceScaleFactor: phone ? 2 : 1, locale: 'en-US'});
  await ctx.route('**/*', r => { const u = new URL(r.request().url()); if (u.origin === server.origin || u.protocol === 'data:' || u.protocol === 'blob:') return r.continue(); blocked.push(r.request().url()); return r.abort(); });
  ctx.on('websocket', ws => { if (!ws.url().startsWith(server.origin.replace('http', 'ws'))) blocked.push(ws.url()); });
  const page = await ctx.newPage(); page.on('pageerror', e => errors.push(e.message)); page.on('crash', () => errors.push('page crashed'));
  await page.addInitScript(domains => {
    window.widgets = new Map(); window.drawTick = 0; window.fatal = []; window.domainLog = []; window.domainCount = {}; window.logTail = [];
    const re = domains.length ? new RegExp(`\\b(debug|info|warning|error) (${domains.map(d => d.replace(/[/]/g, '\\/')).join('|')}):`) : null;
    window.wesnothPrepareAcceptance = ({FS, arguments: args}) => {
      window.testFS = FS; args.push('--log-debug=gui/draw', '--noaddons');
      window.console.log = window.console.warn = () => {};
      window.wesnothAcceptanceLog = t => {
        if (/WML exception|Failed to size window|Aborted\(/.test(t)) window.fatal.push(t.slice(0, 300));
        const m = t.match(/styled_widget\(([^)]+)\) \[([^\]]*)\] impl_draw_background: label '(.*)' size \[(-?\d+),(-?\d+)\|(\d+),(\d+)\]/);
        if (m) { const [x, y, w, h] = m.slice(4).map(Number); const r = {type: m[1], id: m[2], name: m[3], x, y, w, h, tick: ++window.drawTick}; window.widgets.set([r.type, r.id, x, y].join(), r); return; }
        if (re) { const d = t.match(re); if (d) { const k = d[1] + ' ' + d[2]; window.domainCount[k] = (window.domainCount[k] || 0) + 1; window.domainLog.push({k, t: t.slice(0, 160), tick: window.drawTick, seq: window.domainSeq = (window.domainSeq || 0) + 1}); if (window.domainLog.length > 400) window.domainLog.shift(); return; } }
        if (!/gui\/draw/.test(t)) { window.logTail.push(t.slice(0, 200)); if (window.logTail.length > 40) window.logTail.shift(); }
      };
    };
  }, logDomains);
  await page.goto(server.origin);
  await page.waitForFunction(() => [...window.widgets.values()].some(v => v.id === 'preferences'), undefined, {timeout: 150000});
  await page.waitForTimeout(700);

  const settle = (ms = 300) => page.waitForTimeout(ms);
  const tick = () => page.evaluate(() => window.drawTick);
  // Latest draw of every widget (by type/id/position) since a mark, newest first.
  const rows = (since = 0) => page.evaluate(s => [...window.widgets.values()].filter(r => r.tick > s).sort((a, b) => b.tick - a.tick), since);
  const match = (r, id, name) => r.id === id && (name === undefined || (name instanceof RegExp ? name.test(r.name) : r.name === name));
  const get = async (id, name, since) => {
    if (since === undefined) throw Error('get() needs an explicit since-mark');
    const r = (await rows(since)).find(r => match(r, id, name)); if (!r) throw Error(`Missing widget ${id}/${name ?? ''} since tick ${since}`); return r;
  };
  const waitFor = async (id, name, since, ms = 6000) => { const t = Date.now(); for (;;) { const r = (await rows(since)).find(r => match(r, id, name)); if (r) return r; if (Date.now() - t > ms) throw Error(`Timed out waiting for ${id}/${name ?? ''}`); await settle(150); } };
  const canvasInfo = () => page.evaluate(() => { const c = document.querySelector('canvas'), b = c.getBoundingClientRect(); return {bw: c.width, bh: c.height, x: b.x, y: b.y, w: b.width, h: b.height}; });
  const coord = async (r, f = .5) => { const c = await canvasInfo(); return [c.x + (r.x + r.w * f) * c.w / c.bw, c.y + (r.y + r.h / 2) * c.h / c.bh]; };
  const cssRect = async r => { const c = await canvasInfo(); return {x: c.x + r.x * c.w / c.bw, y: c.y + r.y * c.h / c.bh, w: r.w * c.w / c.bw, h: r.h * c.h / c.bh}; };
  const park = async () => { if (!phone) await page.mouse.move(2, 2); };
  const tapXY = async (x, y) => { if (phone) await page.touchscreen.tap(x, y); else { await page.mouse.click(x, y, {delay: 50}); await park(); } await settle(170); };
  const tap = async (r, f = .5) => { const [x, y] = await coord(r, f); await tapXY(x, y); };
  const touchDrag = async (x0, y0, x1, y1, steps = 10) => {
    const cdp = await ctx.newCDPSession(page); const pt = (x, y) => [{x, y, radiusX: 1, radiusY: 1, force: 1, id: 1}];
    await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: pt(x0, y0)});
    for (let i = 1; i <= steps; i++) { await cdp.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: pt(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps)}); await settle(16); }
    await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []}); await cdp.detach(); await settle(250);
  };
  const prefsText = () => page.evaluate(() => { try { return window.testFS.readFile('/userdata/preferences', {encoding: 'utf8'}); } catch { return ''; } });
  const prefs = async () => parsePrefs(await prefsText());
  const shot = async n => { const p = join(evDir, 'shots', `${name}-${device}-${n}.png`); await page.screenshot({path: p}); return p.slice(outDir.length + 1); };
  const shotOcr = async n => { const rel = await shot(n); return {shot: rel, ocr: ocr(join(outDir, rel)).map(l => l.text)}; };

  // Preferences dialog, scoped to the current session's Close button.
  let prefsClose = null, openMark = 0;
  const openPrefs = async () => { const m = await tick(); openMark = m; await tap(await get('preferences', undefined, 0)); prefsClose = await waitFor('ok', 'Close', m); await settle(400); return m; };
  const closePrefs = async () => { const m = await tick(); await tap(prefsClose); prefsClose = null; try { await waitFor('preferences', undefined, m, 4000); } catch {} await settle(350); };

  // Advanced list: rows are 'pref_name' labels (15-char truncated by stock debug_truncate).
  let view = new Map(), listTop = 0, listBottom = 0;
  const refreshView = async since => { const fr = (await rows(since)).filter(r => r.id === 'pref_name'); if (fr.length) { view = new Map(); for (const r of fr.reverse()) view.set(r.name, r); } };
  const enterAdvanced = async () => {
    let m = await tick(); await tap(await get('label', 'Advanced', openMark));
    try { await waitFor('pref_name', undefined, m, 3000); } catch { m = openMark; await waitFor('pref_name', undefined, m, 3000); } await settle(450);
    view = new Map(); await refreshView(m); listBottom = prefsClose.y - 4; listTop = Math.min(...[...view.values()].map(r => r.y)) - 2;
  };
  const scroll = async dir => {
    const any = [...view.values()][0]; const c = await canvasInfo(); const [x] = await coord(any, .5); const y = c.y + ((listTop + listBottom) / 2) * c.h / c.bh; const m = await tick();
    if (phone) await touchDrag(x, y + (dir > 0 ? 60 : -60), x, y + (dir > 0 ? -60 : 60));
    else { await page.mouse.move(x, y); await page.mouse.wheel(0, 120 * dir); await settle(300); await park(); await settle(150); }
    await refreshView(m);
  };
  const locate = async label => {
    let dir = 1;
    for (let i = 0; i < 16; i++) {
      const r = view.get(label.slice(0, 15));
      if (r && r.y >= listTop - 12 && r.y + r.h <= listBottom) return r;
      if (r) dir = r.y < listTop ? -1 : 1; else if (i === 8) dir = -dir;
      await scroll(dir);
    }
    throw Error(`advanced row ${label} not reachable`);
  };
  // Open a custom Advanced row's nested dialog; `probeId` is a widget that only that dialog draws.
  // Stock opens the dialog on row *selection*, so if the row was already selected, select a neighbour first.
  const openCustom = async (label, probeId) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const l = await locate(label); const m = await tick(); await tap(l, .3);
      try { await waitFor(probeId, undefined, m, 4000); await settle(500); return m; } catch {}
      // Re-select via a neutral row: a combo/slider row only reveals its setter (no value change).
      const other = await locate(attempt ? 'Chat message aging' : 'Compress saved games');
      const m2 = await tick(); await tap(other, .3); await settle(400); await refreshView(m2);
    }
    throw Error(`${label} dialog did not open`);
  };

  // Text entry into a GUI2 text box. Phone: the port's native #touch-text-editor (trusted tap -> fill -> Done).
  const enterText = async (box, text) => {
    const ev = {};
    if (phone) {
      await tap(box);
      const editor = page.locator('#touch-text-editor'); await editor.waitFor({state: 'visible', timeout: 6000});
      const input = editor.getByRole('textbox'); ev.editorFocused = await input.evaluate(el => document.activeElement === el);
      ev.initial = await input.inputValue(); await input.fill(text); ev.filled = await input.inputValue();
      ev.editorShot = await shot('touch-editor-' + text.replace(/\W+/g, '_'));
      ev.mark = await tick(); await editor.getByRole('button', {name: 'Done', exact: true}).tap(); await editor.waitFor({state: 'detached', timeout: 6000});
      ev.via = 'touch-text-editor + Done';
    } else {
      await tap(box); await page.keyboard.press('Control+a'); await page.keyboard.press('Backspace'); await page.keyboard.type(text.slice(0, -1), {delay: 25}); await settle(400);
      ev.mark = await tick(); await page.keyboard.type(text.slice(-1)); ev.via = 'keyboard';
    }
    await settle(500); return ev;
  };

  // ev.mark: draw tick just before the final edit, so rows drawn after it are the final filtered list.
  // Rendered-state readback: compare same-sized widget crops of one screenshot. For a radio group,
  // the selected member renders differently from the unselected ones (odd one out).
  const crops = async rects => {
    const css = await Promise.all(rects.map(cssRect)); const png = (await page.screenshot()).toString('base64');
    return page.evaluate(async ({png, css}) => {
      const img = new Image(); img.src = 'data:image/png;base64,' + png; await img.decode();
      const k = img.width / innerWidth, N = 8, g = document.createElement('canvas'); g.width = N; g.height = N; const c = g.getContext('2d', {willReadFrequently: true});
      return css.map(r => { c.clearRect(0, 0, N, N); c.drawImage(img, r.x * k, r.y * k, r.w * k, r.h * k, 0, 0, N, N); const d = c.getImageData(0, 0, N, N).data; const v = []; for (let i = 0; i < d.length; i += 4) v.push(d[i], d[i + 1], d[i + 2]); return v; });
    }, {png, css});
  };
  const oddOneOut = vecs => {
    const dist = (a, b) => Math.sqrt(a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0) / a.length);
    const score = vecs.map((v, i) => { const ds = vecs.filter((_, j) => j !== i).map(w => dist(v, w)).sort((a, b) => a - b); return ds[Math.floor(ds.length / 2)]; });
    const order = score.map((s, i) => [s, i]).sort((a, b) => b[0] - a[0]);
    return {index: order[0][1], score: score.map(s => +s.toFixed(1)), separation: +(order[0][0] / Math.max(order[1][0], .01)).toFixed(2)};
  };

  const rec = (id, status, ev = {}, repro) => { results.push({id, status, ...ev, ...(repro && status !== 'pass' ? {repro} : {})}); console.log(status.padEnd(6), id, status !== 'pass' ? JSON.stringify(ev).slice(0, 260) : ''); };
  const save = async (extra = {}) => writeFile(outFile, JSON.stringify({test: name, device, viewport, input: phone ? 'CDP touchscreen (trusted taps), Chromium phone emulation DPR2' : 'Playwright mouse + keyboard, Chromium desktop', pinned,
    elapsedMs: Date.now() - T0, blocked, pageErrors: errors, fatal: await page.evaluate(() => window.fatal).catch(() => ['page gone']), results, ...extra}, null, 1) + '\n');
  const finish = async extra => { await save(extra); await browser.close(); await server.stop(); const f = results.filter(r => r.status === 'fail').length; console.log(outFile, `${results.filter(r => r.status === 'pass').length} pass, ${f} fail`); process.exitCode = f || errors.length || blocked.length ? 1 : 0; };
  const abort = async e => { errors.push('harness: ' + (e.stack || e.message)); try { await save(); } catch {} try { await browser.close(); await server.stop(); } catch {} console.error(e); process.exitCode = 2; };

  return {page, ctx, device, phone, settle, tick, rows, get, waitFor, tap, tapXY, coord, park, prefs, prefsText, shot, shotOcr, openPrefs, closePrefs, enterAdvanced, locate, openCustom, enterText, crops, oddOneOut, rec, save, finish, abort, pinned};
}
