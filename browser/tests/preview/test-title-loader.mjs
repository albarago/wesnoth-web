#!/usr/bin/env node
// Installed Chromium and macOS Vision OCR come from the project's existing UI acceptance harness.
// WESNOTH_QA_SITE=/path/to/site node preview/test-title-loader.mjs --out=/path/to/results [--baseline]
import {defaultSite} from '../paths.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { origin as publicOrigin, servedShell } from '../distribution/oci/acceptance/site.mjs';
import { chromium } from '../../relay/node_modules/playwright-core/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const site = await realpath(process.env.WESNOTH_QA_SITE || defaultSite);
const option = (key, fallback) =>
  process.argv.find((v) => v.startsWith(`--${key}=`))?.slice(key.length + 3) || fallback;
const live = process.argv.includes('--live');
const checkGate = process.argv.includes('--test-live-gate');
const expectedRelease = option('release', '');
const baseline = process.argv.includes('--baseline');
const visualOnly = process.argv.includes('--layout-only');
const assets = ['wesnoth.data.js', 'wesnoth.js', 'wesnoth.wasm', 'wesnoth.data'];
const sizes = Object.fromEntries(
  await Promise.all(assets.map(async (name) => [name, (await stat(join(site, name))).size])),
);
const mode = option('profile', live ? 'desktop' : 'all');
if (live || checkGate) {
  assert.ok(!(live && checkGate), 'Choose either the live verifier or its local fixture');
  assert.ok(process.env.WESNOTH_QA_SITE, 'Pass the immutable candidate directory in WESNOTH_QA_SITE');
  const candidate = /^wesnoth-web-(\d+\.\d+\.\d+)-([a-f0-9]{12})$/.exec(expectedRelease);
  assert.ok(
    candidate,
    'Pass the full expected release basename with --release=wesnoth-web-X.Y.Z-<12 hex>',
  );
  const manifest = JSON.parse(await readFile(join(site, 'build-manifest.json')));
  assert.equal(
    manifest.source_commit.slice(0, 12),
    candidate[2],
    'Release does not match the immutable local site',
  );
  assert.ok(
    !live || (mode === 'desktop' && !baseline && !visualOnly),
    'The live check requires one desktop profile and the complete test',
  );
  assert.ok(
    process.argv.some((arg) => arg.startsWith('--out=')),
    'Choose a dedicated --out= directory for live verification evidence',
  );
}
assert.ok(['desktop', 'phone', 'all'].includes(mode));
const output = resolve(option('out', join(root, 'preview/title-loader-results')));
await mkdir(output, { recursive: true });
const temporary = await mkdtemp(join(tmpdir(), 'wesnoth-title-test-'));
let ocr = join(root, 'compat/preferences-qa/.ocr-bin');
try {
  await access(ocr);
} catch {
  ocr = join(temporary, 'ocr');
  execFileSync('swiftc', ['-O', '-o', ocr, join(root, 'compat/recognize-ui.swift')]);
}
const indexBytes = await readFile(join(site, 'index.html'));
const reportsFirstDownload = indexBytes.includes('wesnothPackageEncoding') || indexBytes.includes('wesnothReadPackage');
const shell = live || checkGate ? servedShell(indexBytes) : indexBytes;
const report = {
  startedUTC: new Date().toISOString(),
  baseline,
  live,
  visualOnly,
  site,
  assetSizes: sizes,
  shellSHA256: createHash('sha256').update(shell).digest('hex'),
  profiles: [],
};
let server, exited;
class WaitingForRelease extends Error {}
async function verifyRelease(origin, get = fetch) {
  const request = (path) =>
    get(origin + path, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000) });
  const status = await request('/maintenance/status');
  if (!status.ok) throw Error(`Checking active release returned HTTP ${status.status}`);
  const current = await status.json();
  if (current.phase !== 'ready' || current.release !== expectedRelease)
    throw new WaitingForRelease(
      `Waiting for ${expectedRelease}; observed ${current.phase} ${current.release}`,
    );
  report.shellSHA256 = createHash('sha256').update(servedShell(indexBytes,current)).digest('hex');
  const response = await request('/');
  if (response.status !== 200 || !response.headers.get('content-type')?.includes('text/html'))
    throw Error(`Expected the public HTML shell, received HTTP ${response.status}`);
  const received = createHash('sha256')
    .update(Buffer.from(await response.arrayBuffer()))
    .digest('hex');
  assert.equal(received, report.shellSHA256, 'The served HTML differs from the immutable local release');
  return {
    checkedUTC: new Date().toISOString(),
    release: current.release,
    assetBase: current.assetBase || '/',
    phase: current.phase,
    publicIndexSHA256: received,
  };
}
async function testReleaseGate() {
  const fixture = 'http://127.0.0.1';
  for (const [name, phase, release, body, exact, requests] of [
    ['older release', 'ready', 'wesnoth-web-1.18.8-000000000000', shell, false, 1],
    ['maintenance', 'updating', expectedRelease, shell, false, 1],
    ['different shell', 'ready', expectedRelease, Buffer.from('different'), false, 2],
    ['matching candidate', 'ready', expectedRelease, shell, true, 2],
  ]) {
    let visited = [];
    const stub = async (url) => {
      const path = new URL(url).pathname;
      visited.push(path);
      if (path === '/maintenance/status') return Response.json({ phase, release });
      assert.equal(path, '/');
      return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    };
    const check = verifyRelease(fixture, stub);
    if (exact) assert.equal((await check).release, expectedRelease);
    else await assert.rejects(check, requests === 1 ? WaitingForRelease : /differs from the immutable/);
    assert.deepEqual(visited, requests === 1 ? ['/maintenance/status'] : ['/maintenance/status', '/']);
    report.gateFixtures.push({ name, requests: visited, passed: true });
  }
}

// Runs before the HTML parser. Observes layout/paint and reads native title context without changing gameplay.
function initObservation() {
  const data = (window.titleQA = { stages: [], firstPaints: {}, native: [], errors: [] });
  const stamp = () => Math.round(performance.now());
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) data.firstPaints[e.name] = Math.round(e.startTime);
  }).observe({ type: 'paint', buffered: true });
  const inspect = () => {
    const overlay = document.getElementById('loading-overlay');
    if (!overlay) return;
    data.loaderDomMs ??= stamp();
    const logo = document.getElementById('loading-logo');
    if (logo?.complete && logo.naturalWidth && logo.getClientRects().length && !data.logoDecodedMs) {
      data.logoDecodedMs = stamp();
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          data.logoFrameMs = stamp();
        }),
      );
    }
    const track = document.getElementById('loading-bar-track');
    const state = {
      stage: overlay.dataset.stage || '',
      message: document.getElementById('loading-message')?.textContent.trim(),
      phase: document.getElementById('loading-phase')?.textContent.trim(),
      transferred: document.getElementById('loading-transfer')?.getClientRects().length
        ? document.getElementById('loading-bytes').textContent : '',
      rate: document.getElementById('loading-transfer')?.getClientRects().length
        ? document.getElementById('loading-rate').textContent : '',
      amount: document.getElementById('loading-amount')?.textContent.trim(),
      value: track?.getAttribute('aria-valuenow'),
      max: track?.getAttribute('aria-valuemax'),
    };
    const prev = data.stages.at(-1);
    if (
      !prev ||
      Object.keys(state).some(k => prev[k] !== state[k])
    )
      data.stages.push({ ms: stamp(), ...state });
    if (!overlay.getClientRects().length || getComputedStyle(overlay).visibility === 'hidden')
      data.overlayHiddenMs ??= stamp();
  };
  new MutationObserver(inspect).observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
  const sample = setInterval(() => {
    inspect();
    if (data.overlayHiddenMs) clearInterval(sample);
  }, 75);
  window.wesnothPrepareAcceptance = ({ FS, arguments: args }) => {
    FS.writeFile(
      '/qa-title.lua',
      `return function() local last; while true do local _,_,i=coroutine.yield(); if i.name~=last then std_print('TITLE_ACCEPTANCE '..i.name); last=i.name end end end`,
    );
    args.push('--plugin=/qa-title.lua');
  };
  window.wesnothAcceptanceLog = (line) => {
    const m = String(line).match(/TITLE_ACCEPTANCE (\w+)/);
    if (m) data.native.push({ ms: stamp(), context: m[1] });
  };
}
// Evidence keeps stage boundaries or 5% milestones. Assertions still inspect every observed change.
function summarizeProgress(result) {
  const all = result.observer?.stages;
  if (!all?.length) return;
  result.observer.totalProgressSamples = all.length;
  const key = (s) => [s.stage, s.message, s.phase].join('|');
  const bucket = (s) => (Number(s.max) > 0 ? Math.floor((20 * Number(s.value)) / Number(s.max)) : 0);
  result.observer.stages = all.filter(
    (s, i) =>
      !i || i === all.length - 1 || key(s) !== key(all[i - 1]) || bucket(s) !== bucket(all[i - 1]),
  );
}
function monitor(cdp, origin) {
  let rows = new Map(),
    start;
  cdp.on('Network.requestWillBeSent', (e) => {
    if (!e.request.url.startsWith(origin + '/')) return;
    start ??= e.timestamp;
    rows.set(e.requestId, {
      path: new URL(e.request.url).pathname,
      method: e.request.method,
      startMs: Math.round((e.timestamp - start) * 1000),
      bytes: 0,
      fromCache: false,
    });
  });
  cdp.on('Network.requestServedFromCache', (e) => {
    const r = rows.get(e.requestId);
    if (r) r.fromCache = true;
  });
  cdp.on('Network.responseReceived', (e) => {
    const r = rows.get(e.requestId);
    if (r) {
      r.status = e.response.status;
      r.headersMs = Math.round((e.timestamp - start) * 1000);
      r.fromCache ||= !!e.response.fromDiskCache;
    }
  });
  cdp.on('Network.dataReceived', (e) => {
    const r = rows.get(e.requestId);
    if (r && e.dataLength > 0) r.firstBodyMs ??= Math.round((e.timestamp - start) * 1000);
  });
  cdp.on('Network.loadingFinished', (e) => {
    const r = rows.get(e.requestId);
    if (r) {
      r.bytes = e.encodedDataLength;
      r.endMs = Math.round((e.timestamp - start) * 1000);
    }
  });
  return {
    reset() {
      rows = new Map();
      start = undefined;
    },
    results() {
      return [...rows.values()];
    },
  };
}
async function readScreen(page, file) {
  const png = join(output, file + '.png');
  await page.screenshot({ path: png, scale: 'css' });
  if (!file.startsWith('phone-')) return JSON.parse(execFileSync(ocr, [png], { encoding: 'utf8' }));
  const target = join(temporary, file + '-readable.png');
  const { width, height } = page.viewportSize();
  execFileSync('sips', ['-z', String(height * 2), String(width * 2), png, '--out', target], {
    stdio: 'ignore',
  });
  return JSON.parse(execFileSync(ocr, [target], { encoding: 'utf8' }));
}
async function tap(page, rows, label, touch = false) {
  const find = label === 'Preferences' ? /^Pre[ft]erences$/i : new RegExp('^' + label + '$', 'i');
  const row = rows.find((r) => find.test(r.text));
  assert.ok(row, `Canvas label ${label} missing: ${rows.map((r) => r.text).join(' / ')}`);
  const { width, height } = page.viewportSize();
  const args = [row.x * width, row.y * height];
  if (touch) await page.touchscreen.tap(...args);
  else await page.mouse.click(...args);
}
async function stockControls(page, prefix, phone) {
  let rows = await readScreen(page, prefix + '-native-title');
  await tap(page, rows, 'Preferences', phone);
  await page.waitForTimeout(600);
  let prefs = await readScreen(page, prefix + '-native-preferences');
  assert.ok(
    prefs.some((r) => /^(General|Display|Sounds|Hotkeys|Advanced)$/i.test(r.text)),
    'Native Preferences did not open',
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  rows = await readScreen(page, prefix + '-native-return');
  await tap(page, rows, 'Credits', phone);
  await page.waitForTimeout(1200);
  let credits = await readScreen(page, prefix + '-native-credits');
  assert.ok(
    credits.some((r) => r.text === 'Close') &&
      credits.some((r) =>
        /adjust speed|David Hilton|Andreas Löf|Charles Dang|Daniel Franke/i.test(r.text),
      ),
    'Native rolling credits did not appear',
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(450);
  rows = await readScreen(page, prefix + '-native-final');
  assert.ok(
    rows.some((r) => /^Pre[ft]erences$/i.test(r.text)),
    'Native Credits did not return to the title',
  );
  return {
    preferences: prefs.map((r) => r.text).slice(0, 25),
    credits: credits.map((r) => r.text).slice(0, 25),
  };
}
async function probeLayout(page) {
  return page.evaluate(() => {
    const ids = ['loading-overlay', 'loading-logo', 'loading-bar-track', 'loading-credits'];
    let result = {
      viewport: [innerWidth, innerHeight],
      overflow: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
      boxes: {},
    };
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el) continue;
      const b = el.getBoundingClientRect();
      result.boxes[id] = [b.x, b.y, b.width, b.height].map(Math.round);
    }
    return result;
  });
}
function checkLayout(layout) {
  const [width, height] = layout.viewport;
  assert.deepEqual(layout.overflow, layout.viewport);
  for (const [name, [x, y, w, h]] of Object.entries(layout.boxes)) {
    assert.ok(
      w > 0 && h > 0 && x >= -1 && y >= -1 && x + w <= width + 1 && y + h <= height + 1,
      `${name} clipped: ${x},${y} ${w}x${h}, ${width}x${height}`,
    );
  }
}
async function run(origin, device) {
  const phone = device === 'phone';
  const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 800 };
  const bw = phone ? 70 : 40;
  const profile = join(temporary, device);
  const context = await chromium.launchPersistentContext(profile, {
    viewport,
    hasTouch: phone,
    isMobile: phone,
    deviceScaleFactor: 1,
    locale: 'en-US',
    headless: true,
    args: [
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
    ],
    ...(phone
      ? {
          userAgent:
            'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Mobile Safari/537.36',
        }
      : {}),
  });
  const shutdown = live && setTimeout(() => context.close().catch(() => {}), 14 * 60 * 1000);
  try {
    const page = context.pages()[0];
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 40,
      downloadThroughput: (bw * 1e6) / 8,
      uploadThroughput: (bw * 1e6) / 8,
      connectionType: 'wifi',
    });
    const events = monitor(cdp, origin);
    await page.addInitScript(initObservation);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('crash', () => errors.push('Page crashed'));
    for (const cache of phone || baseline ? ['cold'] : ['cold', 'warm']) {
      const prefix = `${device}-${cache}`;
      const result = {
        device,
        cache,
        bandwidthMbps: bw,
        latencyMs: 40,
        browser: (await cdp.send('Browser.getVersion')).product,
      };
      report.profiles.push(result);
      events.reset();
      try {
        const response = await page.goto(origin + '/', {
          waitUntil: 'domcontentloaded',
          timeout: live ? 60000 : 30000,
        });
        assert.equal(response.status(), 200);
        if (live) {
          assert.equal(response.url(), publicOrigin + '/');
          assert.equal(
            createHash('sha256')
              .update(await response.body())
              .digest('hex'),
            report.shellSHA256,
            'Actual browser navigation served a different release',
          );
        }
        if (cache === 'cold') {
          if (!baseline)
            await page.waitForFunction(() => window.titleQA?.logoDecodedMs, undefined, {
              timeout: 15000,
            });
          if (!baseline && reportsFirstDownload && !visualOnly) {
            await page.waitForFunction(() => document.getElementById('loading-phase')?.textContent.startsWith('First download · '));
          }
          await page.screenshot({ path: join(output, prefix + '-loading.png'), scale: 'css' });
          result.layout = await probeLayout(page);
          checkLayout(result.layout);
          if (!baseline) {
            const credits = page.getByRole('button', { name: 'Credits', exact: true });
            await credits.click();
            result.creditsOpenedMs = await page.evaluate(() => Math.round(performance.now()));
            const dialog = page.getByRole('dialog', { name: 'Credits' });
            await dialog.waitFor();
            const dialogBox = await dialog.boundingBox();
            const v = page.viewportSize();
            assert.ok(
              dialogBox &&
                dialogBox.x >= -1 &&
                dialogBox.y >= -1 &&
                dialogBox.x + dialogBox.width <= v.width + 1 &&
                dialogBox.y + dialogBox.height <= v.height + 1,
              'Credits clipped by the viewport',
            );
            assert.ok((await dialog.innerText()).includes('David White'));
            const programming = dialog.locator('summary').filter({ hasText: /^Programming$/ });
            await programming.click();
            const genuine = dialog.getByText('Alfredo Beaumont (ziberpunk)', { exact: true }).first();
            assert.ok(await genuine.isVisible(), 'Upstream programmer credits are missing');
            result.creditScroll = await dialog.locator('.credits-body').evaluate((el) => {
              el.scrollTop = el.scrollHeight;
              const facts = {
                height: el.clientHeight,
                scrollHeight: el.scrollHeight,
                bottom: el.scrollTop,
              };
              el.scrollTop = 0;
              return facts;
            });
            assert.ok(result.creditScroll.bottom > 0, 'Contributor list could not be scrolled');
            await programming.click();
            await page.screenshot({ path: join(output, prefix + '-browser-credits.png'), scale: 'css' });
            if (visualOnly) {
              if (phone) {
                await page.setViewportSize({ width: 844, height: 390 });
                await dialog.getByRole('button', { name: 'Close' }).click();
                result.landscapeLayout = await probeLayout(page);
                checkLayout(result.landscapeLayout);
                await page.screenshot({ path: join(output, prefix + '-landscape.png'), scale: 'css' });
              }
              result.passed = true;
              return;
            }
            await page.waitForFunction(
              () =>
                window.titleQA.stages.some(
                  (s) =>
                    s.stage === 'downloading' && Number(s.value) > 0 && Number(s.value) < Number(s.max),
                ),
              undefined,
              { timeout: live ? 150000 : 75000 },
            );
            result.progressWhileCreditsOpen = await dialog.isVisible();
            assert.ok(result.progressWhileCreditsOpen);
            result.progressAtFirstObservation = await page.evaluate(() => window.titleQA.stages.at(-1));
            if (!phone) {
              await page.keyboard.press('Escape');
              await dialog.waitFor({ state: 'hidden' });
              assert.ok(
                await credits.evaluate((b) => b === document.activeElement),
                'Keyboard focus did not return to Credits',
              );
              await page.screenshot({ path: join(output, prefix + '-transferring.png'), scale: 'css' });
              await credits.click();
              await dialog.waitFor();
            }
            if (phone) {
              await page.setViewportSize({ width: 844, height: 390 });
              await dialog.getByRole('button', { name: 'Close' }).click();
              result.landscapeLayout = await probeLayout(page);
              checkLayout(result.landscapeLayout);
              await page.screenshot({ path: join(output, prefix + '-landscape.png'), scale: 'css' });
            }
          }
        }
        await page.waitForFunction(
          () => window.titleQA.native.some((e) => e.context === 'titlescreen'),
          undefined,
          { timeout: live ? 8 * 60 * 1000 : 220000 },
        );
        await page.locator('#loading-overlay').waitFor({ state: 'hidden', timeout: 30000 });
        if (!baseline && cache === 'cold' && !phone) {
          const dialog = page.getByRole('dialog', { name: 'Credits' });
          assert.ok(await dialog.isVisible(), 'Credits closed during handoff');
          await page.screenshot({ path: join(output, prefix + '-credits-after-ready.png') });
          await dialog.getByRole('button', { name: 'Close' }).click();
        }
        await page.waitForTimeout(650);
        if (cache === 'cold' && (!phone || !baseline))
          result.stock = await stockControls(page, prefix, phone);
        else if (phone)
          await page.screenshot({ path: join(output, prefix + '-native-title.png'), scale: 'css' });
        result.observer = await page.evaluate(() => ({
          ...window.titleQA,
          isolated: crossOriginIsolated,
          navigation: performance.getEntriesByType('navigation')[0].toJSON(),
        }));
        assert.ok(result.observer.isolated);
        result.requests = events.results();
        result.totalWireBytes = result.requests.reduce((n, r) => n + r.bytes, 0);
        for (const asset of assets) {
          const matches = result.requests.filter((r) => r.method === 'GET' && r.path === (report.preflight?.assetBase || '/') + asset);
          assert.ok(matches.length <= 1, 'Duplicate asset GET: ' + asset);
          if (asset === 'wesnoth.data' && cache === 'warm') continue;
          assert.equal(matches.length, 1, 'Missing ' + asset);
          assert.ok([200, 304].includes(matches[0].status), 'Failed request ' + asset);
        }
        if (!baseline && cache === 'cold') {
          assert.ok(result.observer.logoDecodedMs < result.creditsOpenedMs);
          const data = result.requests.find((r) => r.path === (report.preflight?.assetBase || '/') + 'wesnoth.data' && r.method === 'GET');
          assert.ok(result.creditsOpenedMs < data.endMs, 'Credits opened after the download');
        }
        if (!baseline) {
          const stages = result.observer.stages,
            names = [...new Set(stages.map((s) => s.stage).filter(Boolean))];
          result.stageSequence = names;
          for (const stage of ['starting', 'ready', ...(cache === 'cold' ? ['downloading'] : [])])
            assert.ok(names.includes(stage), `Did not observe ${stage} (${names})`);
          assert.ok(names.indexOf('ready') > names.indexOf('starting') && !names.includes('error'));
          const downloads = stages.filter(
            (s) => s.stage === 'downloading' && s.value !== null && Number(s.max) > 0,
          );
          if (cache === 'cold') {
            if (reportsFirstDownload) {
              result.startupBodies = await page.evaluate(names => names.map(name => {
                const url = new URL(name, document.baseURI).href;
                const timing = performance.getEntriesByName(url, 'resource').find(entry => entry.encodedBodySize > 0);
                return {name, encoded: timing?.encodedBodySize, decoded: timing?.decodedBodySize};
              }), assets);
              const encoded = result.startupBodies.reduce((sum, body) => sum + body.encoded, 0);
              const expected = `First download · ${(encoded / 1e6).toLocaleString('en-US', {maximumFractionDigits: 1})} MB`;
              assert.ok(Number.isFinite(encoded) && downloads.some(s => s.phase === expected && /^\d+% loaded$/.test(s.amount)),
                `Missing measured first-download size (${expected}) and loading percentage`);
              if (indexBytes.includes('id="loading-transfer"')) {
                const samples = downloads.filter(s => s.transferred);
                const suffix = ' / ' + expected.split(' · ')[1];
                assert.ok(samples.length && samples.every(s => s.transferred.endsWith(suffix)));
                assert.ok(new Set(samples.map(s => s.transferred)).size > 1, 'Transferred bytes stayed fixed');
                assert.ok(samples.some(s => /^· [\d.,]+ [kM]b\/s$/.test(s.rate) && parseFloat(s.rate.slice(2)) > 0));
              }
            }
            assert.ok(
              downloads.some(
                (s) => Number(s.value) > 0 && Number(s.value) < Number(s.max) && /[0-9]/.test(s.amount),
              ),
              'Missing intermediate numeric download progress',
            );
            const actualBytes = Object.values(sizes).reduce((sum, n) => sum + n, 0);
            assert.ok(
              downloads.every((s) => Number(s.max) === actualBytes),
              'Advertised total differs from the built files',
            );
            assert.ok(downloads.every((s) => Number(s.value) >= 0 && Number(s.value) <= Number(s.max)));
            assert.ok(
              downloads.every((s, i) => i === 0 || Number(s.value) >= Number(downloads[i - 1].value)),
              'Downloaded byte count moved backwards',
            );
            assert.ok(
              stages.some((s) => Number(s.max) > 0 && Number(s.value) === Number(s.max)),
              'Final progress never reached the advertised total',
            );
          } else {
            assert.ok(stages.every(s => !s.rate), 'Reported a download rate while loading local game data');
            const data = result.requests.find((r) => r.path === (report.preflight?.assetBase || '/') + 'wesnoth.data' && r.method === 'GET');
            assert.ok(!data || data.bytes < 65536, 'Warm launch fetched the entire game data again');
            assert.ok(
              stages.some((s) =>
                /sav(ed|ing)|cache|stor(age|ed)/i.test([s.message, s.phase, s.amount].join(' ')),
              ),
              'Warm launch never indicated saved local game data',
            );
          }
        }
        assert.deepEqual(errors, []);
        result.passed = true;
        summarizeProgress(result);
      } catch (e) {
        result.failure = e.message;
        result.requests = events.results();
        result.observer = await page.evaluate(() => window.titleQA).catch(() => null);
        summarizeProgress(result);
        await page
          .screenshot({ path: join(output, prefix + '-failure.png'), timeout: 10000 })
          .catch(() => {});
        throw e;
      }
    }
  } finally {
    if (shutdown) clearTimeout(shutdown);
    await context.close();
  }
}
try {
  if (checkGate) {
    report.gateFixtures = [];
    await testReleaseGate();
  } else {
    let origin;
    if (live) {
      origin = publicOrigin;
      report.origin = origin;
      report.expectedRelease = expectedRelease;
      report.preflight = await verifyRelease(origin);
    } else {
      server = spawn('python3', [join(root, '../serve.py'), '--site', site, '--port', '0'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      exited = once(server, 'exit');
      const [ready] = await Promise.race([
        once(server.stdout, 'data'),
        exited.then(() => {
          throw Error('Server exited');
        }),
      ]);
      origin = ready.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
    }
    const runs = await Promise.allSettled(
      (mode === 'all' ? ['desktop', 'phone'] : [mode]).map((device) => run(origin, device)),
    );
    for (const r of runs) if (r.status === 'rejected') console.error(r.reason);
    if (runs.some((r) => r.status === 'rejected')) process.exitCode = 1;
  }
} catch (error) {
  report.preflightIssue = error.message;
  process.exitCode = error instanceof WaitingForRelease ? 75 : 1;
  console.error(error.message);
} finally {
  if (server) {
    server.kill();
    await exited;
  }
  report.finishedUTC = new Date().toISOString();
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  await rm(temporary, { recursive: true, force: true });
}
