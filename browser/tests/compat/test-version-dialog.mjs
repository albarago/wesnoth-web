// On macOS, exercise the real SDL widgets and read the resulting canvas with Apple Vision.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from '../../relay/node_modules/playwright-core/index.mjs';

const origin = 'http://127.0.0.1:8040';
const evidence = fileURLToPath(new URL('./evidence/', import.meta.url));
const stem = path.join(evidence, 'version-dialog');
const verifyClipboard = process.argv.includes('--clipboard');
const versionLabel = 'Version 1.18.8 wasm32';
const systemLabel = 'Running on Web browser (Emscripten)';
const viewport = {width: 1280, height: 720};
const ocr = fileURLToPath(new URL('./recognize-ui.swift', import.meta.url));

await mkdir(evidence, {recursive: true});
const browser = await chromium.launch();
try {
  const context = await browser.newContext({viewport, deviceScaleFactor: 1, locale: 'en-US'});
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], {origin});
  const page = await context.newPage();
  // The plugin only signals that the real title screen is ready to accept mouse input.
  await page.addInitScript(() => {
    window.wesnothPrepareAcceptance = ({FS, arguments: args}) => {
      FS.writeFile('/version-ready.lua', `return function()
        local announced = false
        while true do
          local _, _, info = coroutine.yield()
          if not announced and info.name == "titlescreen" then
            std_print("VERSION_TEST_TITLE_READY")
            announced = true
          end
        end
      end`);
      args.push('--plugin=/version-ready.lua', '--noaddons', '--nosound', '--nomusic');
    };
  });
  const ready = page.waitForEvent('console', {
    predicate: line => line.text().includes('VERSION_TEST_TITLE_READY'),
    timeout: 90000,
  });
  await page.goto(origin);
  await ready;
  if (verifyClipboard) {
    await page.evaluate(() => {
      const realCopy = window.wesnothCopyText;
      if (typeof realCopy !== 'function') throw new Error('Browser clipboard integration is missing');
      window.versionCopyCalls = 0;
      window.wesnothCopyText = text => {
        window.versionCopyCalls++;
        return realCopy(text);
      };
    });
  }
  const canvas = page.getByLabel('Wesnoth game canvas');
  const bounds = await canvas.boundingBox();
  assert.equal(bounds.width, viewport.width);
  assert.equal(bounds.height, viewport.height);
  const click = async (x, y) => {
    await page.mouse.move(x, y);
    await page.waitForTimeout(100);
    await page.mouse.down();
    await page.waitForTimeout(100);
    await page.mouse.up();
    await page.waitForTimeout(300);
  };
  await click(23, 694);
  const screenshot = stem + '.png';
  const deadline = Date.now() + 20000;
  let lines;
  do {
    await page.waitForTimeout(400);
    await canvas.screenshot({path: screenshot});
    lines = JSON.parse(execFileSync('swift', [ocr, screenshot], {encoding: 'utf8'}));
  } while (!lines.some(line => line.text.startsWith('Running on ')) && Date.now() < deadline);
  const texts = lines.map(line => line.text);
  const dialogLines = lines.filter(line => line.y < 0.5 && line.x > 0.25);
  const version = dialogLines.find(line => line.text.startsWith('Version '))?.text;
  const system = dialogLines.find(line => line.text.startsWith('Running on '))?.text;
  assert.ok(version && system, `Version dialog did not open or OCR could not read it: ${texts.join(', ')}`);

  // The unlabeled full-report icon shares its baseline with the visible Log File button.
  const logFile = lines.find(line => /^Log File$/i.test(line.text));
  assert.ok(logFile, 'The Version dialog footer did not render');
  const copyReport = () => click(349, Math.round(logFile.y * bounds.height));
  await page.bringToFront();
  await copyReport();
  if (verifyClipboard) {
    await page.waitForFunction(() => window.versionCopyCalls > 0, undefined, {timeout: 7000});
  }
  const clipboard = await page.evaluate(async () => {
    const text = await navigator.clipboard.readText();
    return text.startsWith('The Battle for Wesnoth version ') ? text : '';
  });
  // This SDL build can retain its generated report in process memory. Keep that
  // evidence separate from a successful copy into the system clipboard.
  const report = clipboard || await page.evaluate(() => {
    const heap = new Uint8Array(wasmMemory.buffer);
    const prefix = new TextEncoder().encode('The Battle for Wesnoth version ');
    for (let offset = heap.indexOf(prefix[0]); offset >= 0; offset = heap.indexOf(prefix[0], offset + 1)) {
      if (!prefix.every((byte, i) => heap[offset + i] === byte)) continue;
      const end = heap.indexOf(0, offset);
      if (end < 0 || end - offset > 30000) continue;
      const text = new TextDecoder().decode(heap.subarray(offset, end));
      if (text.includes('\nRunning on ') && text.includes('Installed add-ons')) return text;
    }
    return '';
  });
  assert.ok(report, 'The engine-generated status report was unavailable');
  let fallback;
  if (verifyClipboard) {
    assert.ok(clipboard, 'The stock report button did not populate the browser clipboard');
    // Isolate a denied permission in this page, then restore the native prototype method.
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', {configurable: true, value: async () => {
        throw new DOMException('Test permission denied', 'NotAllowedError');
      }});
    });
    await copyReport();
    const sheet = page.getByRole('dialog', {name: 'Copy game text'});
    await sheet.waitFor({timeout: 10000});
    const field = sheet.getByRole('textbox', {name: 'Copy game text'});
    assert.equal(await field.inputValue(), report);
    await sheet.getByRole('button', {name: 'Copy', exact: true}).click();
    assert.match(await sheet.getByRole('status').textContent(), /Text selected/);
    assert.deepEqual(await field.evaluate(el => [el.selectionStart, el.selectionEnd]), [0, report.length]);
    await page.screenshot({path: stem + '-fallback.png'});
    await page.evaluate(() => {
      delete navigator.clipboard.writeText;
    });
    await sheet.getByRole('button', {name: 'Copy', exact: true}).click();
    await sheet.waitFor({state: 'detached', timeout: 10000});
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), report);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {configurable: true, value: undefined}));
    await copyReport();
    await sheet.waitFor({timeout: 10000});
    await sheet.getByRole('button', {name: 'Close', exact: true}).click();
    assert.ok(await canvas.evaluate(el => el === document.activeElement), 'Dialog did not return focus to the game');
    fallback = {denied: 'report displayed and selected', retry: 'byte-exact copy', unavailable: 'manual copy and Close', restoresFocus: true};
  }
  await writeFile(stem + '-report.txt', report);
  const manifest = await (await context.request.get(origin + '/build-manifest.json')).json();
  const result = {
    browser: browser.version(), viewport, sourceCommit: manifest.source_commit,
    version, system, source: 'Apple Vision OCR of rendered SDL canvas',
    reportSource: clipboard ? 'browser clipboard' : 'dialog report in Wasm memory',
    browserClipboardReport: Boolean(clipboard),
    fallback,
  };
  await writeFile(stem + '.json', JSON.stringify(result, null, 2) + '\n');
  console.log(result);
  assert.equal(version, versionLabel);
  assert.equal(system, systemLabel);
  const header = report.split(/\r?\n/).slice(0, 2);
  assert.deepEqual(header, ['The Battle for Wesnoth version 1.18.8 wasm32', systemLabel]);
} finally {
  await browser.close();
}
