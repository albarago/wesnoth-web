// Shared harness for the Preferences regression suite.
// Isolation: every profile is a fresh Playwright browser context (empty IndexedDB / IDBFS),
// the site is served by distribution/serve.py on an ephemeral 127.0.0.1 port, and every
// request to a non-local origin is aborted and recorded.
import {defaultSite} from '../../paths.mjs';
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, readFile, writeFile, copyFile} from 'node:fs/promises';
import {join, resolve, basename} from 'node:path';
import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from '../../../relay/node_modules/playwright-core/index.mjs';

export const here = fileURLToPath(new URL('./', import.meta.url));
export const workspace = resolve(here, '../..');
export const site = realpathSync(resolve(process.env.WESNOTH_QA_SITE || defaultSite));
export const release = basename(site);
export const manifest = JSON.parse(await readFile(join(site, 'build-manifest.json')));
export const buildId = release + '-' + manifest.source_commit.slice(0, 12);
export const outDir = join(here, 'runs', buildId);
await mkdir(join(outDir, 'shots'), {recursive: true});

const ocrSource = `import Foundation
import Vision
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.usesLanguageCorrection = false
req.recognitionLanguages = ["en-US"]
try VNImageRequestHandler(url: URL(fileURLWithPath:CommandLine.arguments[1])).perform([req])
let lines=req.results!.compactMap { o -> [String:Any]? in
 guard let text=o.topCandidates(1).first?.string else {return nil}
 let b=o.boundingBox
 return ["text":text,"x":b.midX,"y":1-b.midY,"w":b.width,"h":b.height,"x0":b.minX,"x1":b.maxX]
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject:lines))`;
const ocrBin = join(here, '.ocr-bin');
async function ensureOcr() {
  try { await readFile(ocrBin); return; } catch {}
  await writeFile(join(here, '.ocr.swift'), ocrSource);
  execFileSync('swiftc', ['-O', '-o', ocrBin, join(here, '.ocr.swift')]);
}
await ensureOcr();
export function ocr(png) { return JSON.parse(execFileSync(ocrBin, [png], {encoding: 'utf8'})); }

export const devices = {
  desktop: {viewport: {width: 1440, height: 900}, deviceScaleFactor: 1, hasTouch: false, isMobile: false},
  'phone-portrait': {viewport: {width: 412, height: 915}, deviceScaleFactor: 1, hasTouch: true, isMobile: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36'},
  'phone-landscape': {viewport: {width: 915, height: 412}, deviceScaleFactor: 1, hasTouch: true, isMobile: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36'},
};

export async function startServer() {
  const server = spawn('python3', [join(workspace, '../serve.py'), '--site', site, '--port', '0']);
  const [ready] = await once(server.stdout, 'data');
  const origin = ready.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  return {origin, stop: async () => { server.kill(); await once(server, 'exit').catch(() => {}); }};
}

export async function launch() {
  return chromium.launch({args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required']});
}

// One isolated profile = one context. seed: optional {preferences: string} written before boot
// (engine-applied fallback evidence, never counted as UI evidence).
export async function openProfile(browser, origin, deviceName, {seed, label = deviceName} = {}) {
  const ctx = await browser.newContext({...devices[deviceName], locale: 'en-US'});
  const blocked = [];
  await ctx.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.hostname === '127.0.0.1' || u.protocol === 'data:' || u.protocol === 'blob:') return route.continue();
    blocked.push(route.request().url()); return route.abort();
  });
  ctx.on('websocket', ws => { if (!ws.url().startsWith('ws://127.0.0.1')) blocked.push(ws.url()); });
  await ctx.addInitScript(seedPrefs => {
    window.qa = {ready: false, log: []};
    window.wesnothPrepareAcceptance = ({FS, arguments: args}) => {
      window.qaFS = FS;
      FS.writeFile('/qa-observe.lua', `return function() while true do local _,_,info=coroutine.yield() if info.name=='titlescreen' then std_print('QA_TITLE_READY') end end end`);
      if (seedPrefs != null) FS.writeFile('/userdata/preferences', seedPrefs);
      args.push('--plugin=/qa-observe.lua', '--noaddons');
    };
    window.wesnothAcceptanceLog = t => {
      if (t.includes('QA_TITLE_READY')) window.qa.ready = true;
      if (/error|assert|abort|exception|warning/i.test(t)) { window.qa.log.push(t.slice(0, 300)); if (window.qa.log.length > 200) window.qa.log.shift(); }
    };
  }, seed?.preferences ?? null);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('crash', () => errors.push('page crashed'));
  return new Session(ctx, page, origin, deviceName, label, blocked, errors);
}

export class Session {
  constructor(ctx, page, origin, deviceName, label, blocked, errors) {
    Object.assign(this, {ctx, page, origin, deviceName, label, blocked, errors});
    this.touch = devices[deviceName].hasTouch;
    this.n = 0;
  }
  async boot(timeout = 120000) {
    await this.page.goto(this.origin);
    await this.page.waitForFunction(() => window.qa?.ready, undefined, {timeout});
    await this.page.waitForTimeout(800);
  }
  async reload(timeout = 120000) {
    await this.page.evaluate(() => new Promise(r => window.qaFS.syncfs(false, () => r())));
    await this.page.reload();
    await this.page.waitForFunction(() => window.qa?.ready, undefined, {timeout});
    await this.page.waitForTimeout(800);
  }
  // Capture, OCR and canvas liveness. keep=true stores a representative/actionable screenshot.
  async screen(name, {keep = false, settle = 350} = {}) {
    await this.page.waitForTimeout(settle);
    const png = join(outDir, `.latest-${this.label}.png`);
    await this.page.screenshot({path: png, scale: 'css'});
    const lines = ocr(png);
    const state = await this.page.evaluate(() => {
      const c = document.querySelector('#canvas'); const b = c.getBoundingClientRect();
      const a = document.createElement('canvas'); a.width = 64; a.height = 36; const g = a.getContext('2d');
      if (c.width && c.height) g.drawImage(c, 0, 0, 64, 36);
      const px = g.getImageData(0, 0, 64, 36).data; const colors = new Set(); let lit = 0;
      for (let i = 0; i < px.length; i += 4) { colors.add((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]); if (Math.max(px[i], px[i + 1], px[i + 2]) > 10) lit++; }
      return {viewport: [innerWidth, innerHeight], backing: [c.width, c.height], bounds: [b.x, b.y, b.width, b.height].map(Math.round), colors: colors.size, lit: +(lit / 2304).toFixed(3)};
    });
    if (keep) await copyFile(png, join(outDir, 'shots', `${this.label}-${String(++this.n).padStart(2, '0')}-${name}.png`));
    const vp = this.page.viewportSize();
    for (const l of lines) { l.px = l.x * vp.width; l.py = l.y * vp.height; }
    return {name, lines, state, png, texts: lines.map(l => l.text)};
  }
  async keep(shot, name) { await copyFile(shot.png, join(outDir, 'shots', `${this.label}-${String(++this.n).padStart(2, '0')}-${name}.png`)); }
  async tapAt(x, y) {
    if (this.touch) { await this.page.touchscreen.tap(x, y); }
    else { await this.page.mouse.move(x, y); await this.page.waitForTimeout(60); await this.page.mouse.down(); await this.page.waitForTimeout(90); await this.page.mouse.up(); await this.page.waitForTimeout(40); await this.park(); }
    await this.page.waitForTimeout(60);
  }
  // move the pointer to a neutral in-canvas spot (canvas corner) so hover tooltips/highlights clear
  async park() {
    const [x, y] = await this.page.evaluate(() => { const b = document.querySelector('#canvas').getBoundingClientRect(); return [Math.max(b.x, 0) + 6, Math.max(b.y, 0) + 6]; });
    await this.page.mouse.move(x, y, {steps: 2});
  }
  async drag(x0, y0, x1, y1, steps = 14) {
    if (this.touch) {
      const cdp = await this.ctx.newCDPSession(this.page);
      const pt = (x, y) => [{x, y, radiusX: 2, radiusY: 2, force: 1, id: 1}];
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: pt(x0, y0)});
      for (let i = 1; i <= steps; i++) { await cdp.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: pt(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps)}); await this.page.waitForTimeout(16); }
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
      await cdp.detach();
    } else {
      await this.page.mouse.move(x0, y0, {steps: 3}); await this.page.waitForTimeout(100); await this.page.mouse.down(); await this.page.waitForTimeout(100);
      for (let i = 1; i <= steps; i++) { await this.page.mouse.move(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps); await this.page.waitForTimeout(30); }
      await this.page.waitForTimeout(60); await this.page.mouse.up(); await this.page.waitForTimeout(40); await this.park();
    }
    await this.page.waitForTimeout(80);
  }
  find(shot, re, {last = false, near} = {}) {
    let m = shot.lines.filter(l => re.test(l.text.trim()));
    if (near) m = m.sort((a, b) => Math.abs(a.py - near) - Math.abs(b.py - near));
    return last ? m.at(-1) : m[0];
  }
  async tap(shot, re, opts = {}) {
    const row = this.find(shot, re, opts);
    assert.ok(row, `No on-screen text ${re} in [${shot.texts.join(' | ')}]`);
    await this.tapAt(row.px + (opts.dx || 0), row.py + (opts.dy || 0));
    return row;
  }
  async key(k, times = 1) { for (let i = 0; i < times; i++) await this.page.keyboard.press(k); }
  async type(text) { await this.page.keyboard.type(text, {delay: 25}); }
  // Instrumentation read-back (opt-in fixture only): the engine's in-memory /userdata/preferences.
  async prefs() {
    const text = await this.page.evaluate(() => { try { return window.qaFS.readFile('/userdata/preferences', {encoding: 'utf8'}); } catch { return ''; } });
    return parsePrefs(text);
  }
  async prefsText() { return this.page.evaluate(() => { try { return window.qaFS.readFile('/userdata/preferences', {encoding: 'utf8'}); } catch { return ''; } }); }
  async engineLog() { return this.page.evaluate(() => window.qa.log.splice(0)); }
  async close() { await this.ctx.close(); }
}

export function parsePrefs(text) {
  const out = {};
  let depth = 0; const stack = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    let m;
    if ((m = line.match(/^\[\/(\w+)\]$/))) { stack.pop(); continue; }
    if ((m = line.match(/^\[(\w+)\]$/))) { stack.push(m[1]); continue; }
    if ((m = line.match(/^([\w]+)\s*=\s*"?(.*?)"?$/)) && stack.length === 0) out[m[1]] = m[2];
    else if (m && stack.length) { const k = stack.join('/') + '/' + m[1]; (out[k] ??= []).push(m[2]); }
  }
  return out;
}

export function live(shot) {
  return shot.state.colors > 60 && shot.state.lit > 0.15 && shot.lines.length > 0;
}

export async function saveJson(name, data) { await writeFile(join(outDir, name), JSON.stringify(data, null, 1) + '\n'); }
