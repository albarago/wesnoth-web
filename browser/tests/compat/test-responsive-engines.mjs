// Run against the game on loopback. Capture actual touchscreen and mouse interaction inside SDL.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {firefox, webkit} from '../../relay/node_modules/playwright-core/index.mjs';
const {PNG} = createRequire(import.meta.url)('../../relay/node_modules/playwright-core/lib/utilsBundle.js');

const origin = 'http://127.0.0.1:8040';
const [engineName, mode] = process.argv.slice(2);
assert.ok(['firefox', 'webkit'].includes(engineName) && ['phone', 'desktop', 'phone-text', 'desktop-text'].includes(mode),
  'Usage: node compat/test-responsive-engines.mjs firefox|webkit desktop|phone|phone-text|desktop-text');
const engine = {firefox, webkit}[engineName];
const phone = mode.startsWith('phone');
const ocr = fileURLToPath(new URL('./recognize-ui.swift', import.meta.url));
const initial = phone ? {width: 390, height: 844} : {width: 1220, height: 750};
const manifest = await (await fetch(origin + '/build-manifest.json')).json();
const out = fileURLToPath(new URL(`./evidence/resolution/${manifest.source_commit.slice(0, 12)}/${engineName}-${mode}/`, import.meta.url));
const steps = [];
const errors = [];
await mkdir(out, {recursive: true});
const browser = await engine.launch();
const result = {source: manifest.source_commit, engine: engineName, browser: browser.version(), mode, steps, errors, passed: false};

try {
  const profile = {viewport: initial, locale: 'en-US', deviceScaleFactor: phone ? 2 : 1, hasTouch: phone};
  if (phone) profile.screen = initial;
  if (phone && engineName === 'webkit') {
    profile.isMobile = true;
    profile.userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
  } else if (phone) {
    // Playwright Firefox supports touch input, but not its isMobile emulation option.
    profile.userAgent = 'Mozilla/5.0 (Android 15; Mobile; rv:159.0) Gecko/159.0 Firefox/159.0';
  }
  const page = await browser.newPage(profile);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.wesnothPrepareAcceptance = ({FS, arguments: args}) => {
      FS.writeFile('/screen-ready.lua', `return function()
        while true do
          local _, _, info = coroutine.yield()
          if info.name == "titlescreen" then std_print("RESPONSIVE_TITLE_READY"); return end
        end
      end`);
      args.push('--plugin=/screen-ready.lua', '--noaddons', '--nosound', '--nomusic');
    };
    window.wesnothAcceptanceLog = line => {
      if (line.includes('RESPONSIVE_TITLE_READY')) window.responsiveTitleReady = true;
    };
  });
  await page.goto(origin, {waitUntil: 'domcontentloaded'});
  await page.waitForFunction(() => window.responsiveTitleReady, undefined, {timeout: 300000});

  async function capture(name) {
    await page.waitForTimeout(750);
    const frame = await page.screenshot({path: path.join(out, name + '.png'), scale: 'css'});
    const img = PNG.sync.read(frame);
    const state = await page.evaluate(() => {
      const canvas = document.querySelector('#canvas');
      const {x, y, width, height} = canvas.getBoundingClientRect();
      return {
        viewport: [innerWidth, innerHeight], screen: [screen.width, screen.height], backing: [canvas.width, canvas.height],
        bounds: {x, y, width, height}, dpr: devicePixelRatio, touch: navigator.maxTouchPoints,
        coarse: matchMedia('(pointer:coarse)').matches, htmlScroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
        rendered: canvas.toDataURL('image/png').split(',')[1],
      };
    });
    const rendered = path.join(out, 'rendered.png');
    const bytes = Buffer.from(state.rendered, 'base64');
    if (bytes.length) await writeFile(rendered, bytes);
    delete state.rendered;
    const lines = bytes.length ? JSON.parse(execFileSync('swift', [ocr, rendered], {encoding: 'utf8'})) : [];
    const {x, y, width, height} = state.bounds;
    const colors = new Set();
    const gutter = [];
    for (let py = 5; py < img.height; py += 13) {
      for (let px = 5; px < img.width; px += 13) {
        const at = (py * img.width + px) * 4;
        const rgb = img.data.readUIntBE(at, 3);
        if (px >= x + 1 && px < x + width - 1 && py >= y + 1 && py < y + height - 1) colors.add(rgb);
        else if (px < x - 1 || px > x + width + 1 || py < y - 1 || py > y + height + 1) gutter.push(rgb);
      }
    }
    const record = {name, ...state, viewportColors: colors.size, nonBlackGutterSamples: gutter.filter(v => v !== 0).length,
      gutterSamples: gutter.length, labels: lines.map(l => l.text)};
    steps.push(record);
    console.log(name, state.viewport, state.backing, state.bounds, `${colors.size} colors`);
    assert.ok(colors.size > 100 && lines.length > 3, `${name}: game was black or could not be read`);
    const [vw, vh] = state.viewport;
    assert.deepEqual([img.width, img.height], state.viewport, 'Viewport screenshot did not capture requested area');
    assert.ok(x >= -1 && y >= -1 && x + width <= vw + 1 && y + height <= vh + 1, `${name}: canvas clipped by viewport`);
    assert.ok(Math.abs(x - (vw - width) / 2) < 1.5 && Math.abs(y - (vh - height) / 2) < 1.5, `${name}: canvas off center`);
    assert.equal(record.nonBlackGutterSamples, 0, `${name}: black gutters were not drawn`);
    assert.ok(Math.abs(width / height - state.backing[0] / state.backing[1]) < 0.015, `${name}: aspect ratio changed`);
    if (phone) {
      assert.ok(state.touch > 0 || state.coarse, `${name}: no touch input in profile`);
      assert.ok(state.backing[0] >= 960 && state.backing[1] >= 540 && Math.abs(width / height - 16 / 9) < 0.012, `${name}: phone was not widescreen`);
      const integerFit = 16 * Math.floor(Math.min(vw / 16, vh / 9));
      assert.ok(width >= integerFit - 1 && width <= Math.min(vw, vh * 16 / 9) + 1, `${name}: game is smaller than an integer 16:9 fit`);
    }
    return {lines, state};
  }

  async function activate(frame, match) {
    const found = frame.lines.find(l => match.test(l.text));
    assert.ok(found, `No visible ${match} in ${frame.lines.map(l => l.text).join(' | ')}`);
    const {x, y, width, height} = frame.state.bounds;
    const cssX = x + width * found.x;
    const cssY = y + height * found.y;
    if (phone) await page.touchscreen.tap(cssX, cssY);
    else await page.mouse.click(cssX, cssY, {delay: 110});
  }
  let frame = await capture('01-title');
  await activate(frame, /^Preferences$/i);
  frame = await capture('02-preferences');
  if (mode.endsWith('text')) {
    const fields = [];
    const editor = page.locator('#touch-text-editor');
    const input = editor.getByRole('textbox');
    async function describeFocus(name) {
      const focus = await page.evaluate(() => {
        const el = document.activeElement;
        const editable = [...document.querySelectorAll('input,textarea,[contenteditable="true"]')].map(input => ({
          tag: input.tagName, type: input.type || '', visible: input.getClientRects().length > 0, focused: el === input,
        }));
        return {active: el?.tagName, id: el?.id, editable, visualViewportHeight: visualViewport?.height, windowHeight: innerHeight};
      });
      fields.push({name, ...focus});
    }
    async function tapRelative(anchor, dx, dy) {
      const {x, y, width, height} = frame.state.bounds;
      const [bw, bh] = frame.state.backing;
      const tx = x + width * (anchor.x + dx / bw), ty = y + height * (anchor.y + dy / bh);
      if (phone) await page.touchscreen.tap(tx, ty);
      else await page.mouse.click(tx, ty, {delay: 110});
      await page.waitForTimeout(300);
    }
    async function checkEditor(name) {
      await describeFocus(name);
      if (phone) {
        await editor.waitFor({timeout: 4000});
        assert.ok(await input.evaluate(el => el === document.activeElement));
      } else {
        assert.equal(await editor.count(), 0, 'A physical mouse click opened the touch editor');
      }
    }
    await activate(frame, /^Hotkeys$/i);
    frame = await capture('03-hotkeys');
    const filter = frame.lines.find(l => /^Filter:?$/i.test(l.text));
    const search = frame.lines.find(l => /^Search$/i.test(l.text));
    assert.ok(filter, 'Missing Hotkeys filter row');
    await tapRelative(search || filter, search ? 0 : 300, 0);
    await checkEditor('Hotkey filter after pointer input');
    await page.keyboard.type('recruit', {delay: 90});
    if (phone) await editor.getByRole('button', {name: 'Done'}).tap();
    frame = await capture('04-filter-input');
    const filterTextAccepted = frame.lines.some(l => /^Repeat Recruit$/i.test(l.text)) && !frame.lines.some(l => /^Add New Area$/i.test(l.text));
    if (phone) {
      await tapRelative(search || filter, search ? 0 : 300, 0);
      await input.waitFor();
      assert.equal(await input.inputValue(), 'recruit');
      await input.fill('cancelled edit');
      await editor.getByRole('button', {name: 'Cancel'}).tap();
      frame = await capture('04b-cancelled');
      await tapRelative(search || filter, search ? 0 : 300, 0);
      assert.equal(await input.inputValue(), 'recruit', 'Cancel changed the stock filter value');
      await editor.getByRole('button', {name: 'Cancel'}).tap();
      await activate(frame, /^Add Hotkey$/i);
      frame = await capture('04c-capture-hotkey');
      assert.equal(await editor.count(), 0);
      assert.ok(frame.lines.some(l => /press.*hotkey|press.*key/i.test(l.text)), 'The physical key capture prompt did not open');
      await page.keyboard.press('Escape');
      frame = await capture('04d-return-hotkeys');
    }
    await activate(frame, /^Multiplayer$/i);
    frame = await capture('05-multiplayer');
    await activate(frame, /^Friends$/i);
    frame = await capture('06-friends');
    const add = frame.lines.find(l => /^Add (as )?Friend$/i.test(l.text));
    assert.ok(add, 'Missing Add Friend button');
    await tapRelative(add, 0, -39);
    await checkEditor('Friends name after pointer input');
    const friendText = phone ? 'café 雪' : 'qauser';
    if (phone) {
      await page.screenshot({path: path.join(out, '06b-native-text-entry.png')});
      await page.keyboard.insertText('café ');
      await page.keyboard.insertText('雪');
      await input.evaluate(el => {
        el.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true, data: '雪'}));
        el.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', code: 'Enter', isComposing: true, bubbles: true, cancelable: true}));
      });
      assert.ok(await editor.isVisible(), 'IME composition confirmation submitted the whole field');
      await input.evaluate(el => el.dispatchEvent(new CompositionEvent('compositionend', {bubbles: true, data: '雪'})));
      await page.keyboard.insertText('x');
      await page.keyboard.press('Backspace');
      assert.equal(await input.inputValue(), friendText);
      await editor.getByRole('button', {name: 'Done'}).tap();
    } else await page.keyboard.type(friendText, {delay: 90});
    frame = await capture('07-friend-input');
    let friendTextAccepted = frame.lines.some(l => /^qauser$/i.test(l.text));
    if (phone) {
      await tapRelative(add, 0, -39);
      assert.equal(await input.inputValue(), friendText, 'Unicode text did not survive the Wasm widget round trip');
      friendTextAccepted = true;
      await input.fill('');
      await editor.getByRole('button', {name: 'Done'}).tap();
      await tapRelative(add, 0, -39);
      assert.equal(await input.inputValue(), '', 'Empty text edit did not clear Wesnoth field');
      await editor.getByRole('button', {name: 'Cancel'}).tap();
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'canvas');
    }
    result.textInput = {fields, filterTextAccepted, friendTextAccepted, unicodeRoundTrip: phone ? friendText : undefined,
      source: phone ? 'Trusted touchscreen tap, browser editable input, composition and game widget round-trip' : 'Desktop mouse and keyboard',
      nativeScreenKeyboard: 'Desktop automation cannot display the native phone keyboard'};
    assert.ok(filterTextAccepted && friendTextAccepted, 'Injected keyboard text did not enter one or both stock SDL fields');
  } else {
  await activate(frame, /^Display$/i);
  frame = await capture('03-display');
  assert.ok(frame.lines.some(l => /window size|resolution|fit to browser|interface theme/i.test(l.text)), 'Display tab did not open');
  // Rotation or resize while the SDL modal dialog is open also exercises the modal repaint path.
  await page.setViewportSize(phone ? {width: 844, height: 390} : {width: 720, height: 610});
  frame = await capture('04-resized-display');
  await activate(frame, /^Sound$/i);
  frame = await capture('05-sound');
  assert.ok(frame.lines.some(l => /sound effects|music volume|turn bell|play music|sound volume/i.test(l.text)), 'Sound tab did not open');
  await activate(frame, /^Close$/i);
  frame = await capture('06-return-to-title');
  assert.ok(frame.lines.some(l => /^Campaigns$/i.test(l.text)), 'Close did not return to the title screen');
  if (phone) {
    await page.setViewportSize(initial);
    frame = await capture('07-portrait-title');
  }
  await activate(frame, /^Campaigns$/i);
  frame = await capture('08-campaigns');
  assert.ok(frame.lines.some(l => /South Guard|Heir to the Throne|Tale of Two Brothers|Burning Suns/i.test(l.text)), 'Campaigns chooser did not open');
  }
  assert.deepEqual(errors, []);
  result.passed = true;
} catch (error) {
  result.failure = error.message;
  process.exitCode = 1;
  console.error(error.message);
} finally {
  await writeFile(path.join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  await browser.close();
}
