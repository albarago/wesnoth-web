import {defaultSite} from '../paths.mjs';
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, webkit} from '../../relay/node_modules/playwright-core/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const site = resolve(process.env.WESNOTH_QA_SITE || defaultSite);
const manifest = JSON.parse(await readFile(join(site, 'build-manifest.json')));
const engine = process.argv.includes('--chromium') ? chromium : webkit;
const output = join(root, 'compat/evidence/touch-editor', manifest.source_commit.slice(0, 12), engine.name());
await mkdir(output, {recursive: true});
const server = spawn('python3', [join(root, '../serve.py'), '--site', site, '--port', '0']);
const stopped = once(server, 'exit');
let browser;

try {
  const [ready] = await once(server.stdout, 'data');
  const origin = ready.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  browser = await engine.launch(engine === chromium
    ? {args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']} : {});
  const viewport = {width: 1180, height: 820};
  const page = await browser.newPage({viewport, screen: viewport, hasTouch: true, isMobile: true,
    deviceScaleFactor: 2, locale: 'en-US'});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === origin || url.protocol === 'blob:' ? route.continue() : route.abort();
  });
  await page.addInitScript(() => {
    window.wesnothPrepareAcceptance = ({FS, arguments: args}) => {
      FS.writeFile('/touch-editor-observe.lua', `return function()
        while true do
          local _, _, info = coroutine.yield()
          if info.name == "Multiplayer Create" then
            std_print("TOUCH_EDITOR_CREATE_READY")
            return
          end
        end
      end`);
      args.push('--noaddons', '--nosound', '--nomusic', '--plugin=/touch-editor-observe.lua');
    };
    window.wesnothAcceptanceLog = text => {
      if (text.includes('TOUCH_EDITOR_CREATE_READY')) window.createReady = true;
    };

    // A desktop browser runner has no software keyboard. Change only the
    // visible rectangle, as iPadOS does when its docked keyboard opens.
    window.fakeKeyboard = null;
    const viewport = window.visualViewport;
    for (const name of ['height', 'width', 'offsetTop', 'offsetLeft']) {
      const getter = Object.getOwnPropertyDescriptor(VisualViewport.prototype, name).get;
      Object.defineProperty(viewport, name, {get: () => window.fakeKeyboard?.[name] ?? getter.call(viewport)});
    }
    window.setKeyboard = (rectangle) => {
      window.fakeKeyboard = rectangle;
      viewport.dispatchEvent(new Event('resize'));
      viewport.dispatchEvent(new Event('scroll'));
    };
  });
  await page.goto(origin);
  await page.locator('#loading-overlay').waitFor({state: 'hidden', timeout: 90000});

  async function tapCanvasLabel(pattern, name) {
    const frame = await page.evaluate(() => {
      const canvas = document.querySelector('canvas');
      const {x, y, width, height} = canvas.getBoundingClientRect();
      return {image: canvas.toDataURL('image/png').split(',')[1], x, y, width, height};
    });
    const file = join(output, `${name}.png`);
    await writeFile(file, Buffer.from(frame.image, 'base64'));
    const rows = JSON.parse(execFileSync('swift', [join(root, 'compat/recognize-ui.swift'), file], {encoding: 'utf8'}));
    const row = rows.find(row => pattern.test(row.text));
    assert.ok(row, `Missing ${pattern}. Visible text was ${rows.map(row => row.text).join(' | ')}`);
    await page.touchscreen.tap(frame.x + row.x * frame.width, frame.y + row.y * frame.height);
  }

  await tapCanvasLabel(/^Multiplayer$/i, 'title');
  await page.waitForTimeout(400);
  await tapCanvasLabel(/^Local Game$/i, 'multiplayer');
  await page.waitForTimeout(300);
  await tapCanvasLabel(/^OK$/i, 'local-game');
  await page.waitForFunction(() => window.createReady);
  await page.waitForTimeout(400);
  // The focused search field has no placeholder. Tap its center in the
  // stock Create Game layout at the fixed tablet size above.
  async function tapGameSearch() {
    const bounds = await page.locator('#canvas').boundingBox();
    await page.touchscreen.tap(bounds.x + bounds.width * 0.38, bounds.y + bounds.height * 0.075);
  }
  await tapGameSearch();

  const dialog = page.locator('#touch-text-editor');
  const field = page.locator('#touch-text-field');
  await dialog.waitFor({state: 'visible'});
  assert.equal(await field.evaluate(input => document.activeElement === input), true);
  const states = [];
  for (const [name, rectangle] of [
    ['floating', null],
    ['docked', {width: 1180, height: 285, offsetLeft: 0, offsetTop: 0}],
    ['docked-panned', {width: 1000, height: 220, offsetLeft: 75, offsetTop: 85}],
    ['narrow', {width: 320, height: 230, offsetLeft: 0, offsetTop: 0}],
  ]) {
    await page.evaluate(shape => window.setKeyboard(shape), rectangle);
    const state = await dialog.evaluate(element => {
      const {offsetLeft: x, offsetTop: y, width, height} = window.visualViewport;
      const controls = Array.from(element.children, child => {
        const rect = child.getBoundingClientRect();
        return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height};
      });
      return {x, y, width, height, controls, background: getComputedStyle(element).backgroundColor};
    });
    assert.equal(state.background, 'rgb(24, 31, 39)');
    for (const control of state.controls) {
      assert.ok(control.height >= 44);
      assert.ok(control.left >= state.x && control.right <= state.x + state.width);
      assert.ok(control.top >= state.y && control.bottom <= state.y + state.height, name);
    }
    states.push({name, ...state});
  }
  await page.evaluate(() => window.setKeyboard(null));
  await page.screenshot({path: join(output, 'editor.png')});
  await field.fill('Sulla');
  await dialog.getByRole('button', {name: 'Done'}).tap();
  await dialog.waitFor({state: 'hidden'});
  await page.waitForTimeout(350);
  await tapGameSearch();
  await dialog.waitFor({state: 'visible'});
  assert.equal(await field.inputValue(), 'Sulla');
  await field.fill('discard');
  await dialog.getByRole('button', {name: 'Cancel'}).tap();
  await dialog.waitFor({state: 'hidden'});
  await tapGameSearch();
  assert.equal(await field.inputValue(), 'Sulla');
  assert.deepEqual(errors, []);
  const result = {source: manifest.source_commit, engine: engine.name(), states, passed: true};
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({source: result.source, engine: result.engine, states: states.map(state => state.name), passed: true}));
} finally {
  await browser?.close();
  server.kill();
  await stopped;
}
