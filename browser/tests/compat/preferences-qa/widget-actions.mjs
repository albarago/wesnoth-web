// Use the stock GUI2 draw log to locate the real rendered widgets, including on a scaled phone canvas.
// Each pointer or touch event goes through the browser. Verify saved changes via the game's own preferences file.
import { chromium } from '../../../relay/node_modules/playwright-core/index.mjs';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { manifest, ocr, parsePrefs, startServer } from './lib.mjs';
const device = process.argv[2] || 'desktop';
const phone = device.startsWith('phone');
const portrait = device === 'phone-portrait';
const viewport = phone
  ? (portrait ? { width: 390, height: 844 } : { width: 844, height: 390 })
  : { width: 1440, height: 900 };
const out = new URL(`../evidence/preferences/${manifest.source_commit.slice(0, 12)}/`, import.meta.url);
await mkdir(out, { recursive: true });
const server = await startServer(), browser = await chromium.launch();
const results = [], errors = [];
try {
  const ctx = await browser.newContext({
    viewport,
    screen: viewport,
    hasTouch: phone,
    isMobile: phone,
    deviceScaleFactor: phone ? 2 : 1,
  });
  await ctx.route(
    '**/*',
    (r) => new URL(r.request().url()).origin === server.origin ? r.continue() : r.abort(),
  );
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    window.widgets = new Map();
    window.drawTick = 0;
    window.fatal = [];
    window.wesnothPrepareAcceptance = ({ FS, arguments: args }) => {
      window.testFS = FS;
      args.push('--log-debug=gui/draw', '--noaddons');
      window.console.log = window.console.warn = () => {};
      window.wesnothAcceptanceLog = (t) => {
        if (/WML exception|Failed to size window|Aborted\(/.test(t)) window.fatal.push(t);
        const m = t.match(
          /styled_widget\(([^)]+)\) \[([^\]]*)\] impl_draw_background: label '(.*)' size \[(-?\d+),(-?\d+)\|(\d+),(\d+)\]/,
        );
        if (m) {
          const [x, y, w, h] = m.slice(4).map(Number);
          const r = { type: m[1], id: m[2], name: m[3], x, y, w, h, tick: ++window.drawTick };
          window.widgets.set([r.type, r.id, x, y].join(), r);
        }
      };
    };
  });
  await page.goto(server.origin);
  await page.waitForFunction(
    () => Array.from(window.widgets.values()).some((v) => v.id === 'preferences'),
    undefined,
    { timeout: 120000 },
  );
  let activeClose = null;
  const rows = () => page.evaluate(() => Array.from(window.widgets.values()).sort((a, b) => b.tick - a.tick));
  const mark = () => page.evaluate(() => window.drawTick);
  const waitForDraw = (id, since, name) => page.waitForFunction(
    ({ id, since, name }) => Array.from(window.widgets.values()).some((r) =>
      r.tick > since && r.id === id && (name === undefined || r.name === name)
    ),
    { id, since, name },
    { timeout: 15000 },
  );
  const get = async (id, name) => {
    if (id === 'ok' && activeClose) return activeClose;
    const r = (await rows()).find((r) => r.id === id && (name === undefined || r.name === name));
    if (!r) throw Error(`Missing widget ${id}/${name ?? ''}`);
    return r;
  };
  const coord = async (r, f = .5) =>
    page.evaluate(({ r, f }) => {
      const c = document.querySelector('canvas'), b = c.getBoundingClientRect();
      return [b.x + (r.x + r.w * f) * b.width / c.width, b.y + (r.y + r.h / 2) * b.height / c.height];
    }, { r, f });
  const tap = async (r, f = .5) => {
    const [x, y] = await coord(r, f);
    if (phone) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y, { delay: 50 });
    await page.waitForTimeout(135);
  };
  const hit = async (id, name) => tap(await get(id, name));
  const cat = async (n) => {
    await hit('label', n);
    await page.waitForTimeout(200);
  };
  const fresh = async () =>
    parsePrefs(
      await page.evaluate(() => {
        try {
          return window.testFS.readFile('/userdata/preferences', { encoding: 'utf8' });
        } catch {
          return '';
        }
      }),
    );
  const prefs = async () => {
    activeClose = null;
    const since = await mark();
    await hit('preferences');
    await waitForDraw('ok', since, 'Close');
    activeClose = await get('ok', 'Close');
  };
  const close = async () => {
    const since = await mark();
    await tap(activeClose);
    activeClose = null;
    await waitForDraw('preferences', since);
    await page.waitForTimeout(360);
  };
  const drag = async (r, high) => {
    const [x, y] = await coord(r, high ? .99 : .01);
    if (phone) {
      const cdp = await ctx.newCDPSession(page);
      const [x0, y0] = await coord(r);
      const pt = (x, y) => [{ x, y, radiusX: 1, radiusY: 1, force: 1, id: 1 }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(x0, y0) });
      for (let i = 1; i <= 7; i++) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: pt(x0 + (x - x0) * i / 7, y),
        });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp.detach();
    } else await page.mouse.click(x, y, { delay: 45 });
    await page.waitForTimeout(115);
  };
  // The stock min/max slider jumps by a page when clicked. A value change proves its event reached the game.
  const panels = {
    General: {
      toggles: {
        skip_ai_moves: 'skip_ai_moves',
        turbo_toggle: 'turbo',
        disable_auto_moves: 'disable_auto_moves',
        show_turn_dialog: 'turn_dialog',
        whiteboard_on_start: 'enable_planning_mode_on_start',
        whiteboard_hide_allies: 'hide_whiteboard',
        interrupt_move_when_ally_sighted: 'ally_sighted_interrupts',
        save_replays: 'save_replays',
        delete_saves: 'delete_saves',
      },
      sliders: { scroll_speed: 'scroll', turbo_slider: 'turbo_speed', max_saves_slider: 'auto_save_max' },
    },
    Display: {
      toggles: {
        show_grid: 'grid',
        show_ellipses: 'show_side_colors',
        show_floating_labels: 'floating_labels',
        animate_water: 'animate_water',
        animate_terrains: 'animate_map',
        animate_units_standing: 'unit_standing_animations',
        animate_units_idle: 'idle_anim',
        fps_limiter: 'draw_delay',
        vsync: 'vsync',
      },
      sliders: { idle_anim_frequency: 'idle_anim_rate' },
    },
    Sound: {
      toggles: {
        sound_toggle_stop_music_in_background: 'stop_music_in_background',
        sound_toggle_sfx: 'sound',
        sound_toggle_music: 'music',
        sound_toggle_bell: 'turn_bell',
        sound_toggle_uisfx: 'UI_sound',
      },
      sliders: {
        sound_volume_sfx: 'sound_volume',
        sound_volume_music: 'music_volume',
        sound_volume_bell: 'bell_volume',
        sound_volume_uisfx: 'UI_volume',
      },
    },
    Multiplayer: {
      toggles: {
        chat_timestamps: 'chat_timestamp',
        lobby_whisper_friends_only: 'lobby_whisper_friends_only',
        remember_password: 'remember_password',
        lobby_joins_all: 'lobby_joins',
      },
      sliders: { chat_lines: 'chat_lines' },
    },
  };
  await prefs();
  await close();
  let old = await fresh();
  for (const [panel, { toggles, sliders }] of Object.entries(panels)) {
    await prefs();
    await cat(panel);
    if (panel === 'Display' && old.idle_anim === 'no') await hit('animate_units_idle');
    if (panel === 'Sound' && old.turn_bell === 'no') await hit('sound_toggle_bell');
    for (const id of Object.keys(sliders)) await drag(await get(id), Number(old[sliders[id]] ?? 100) < 50);
    for (const id of Object.keys(toggles)) await hit(id);
    await close();
    const next = await fresh();
    for (const [id, key] of Object.entries({ ...toggles, ...sliders })) {
      let a = old[key], b = next[key];
      results.push({ panel, id, key, before: a, after: b, changed: a !== b });
    }
    old = next;
    if (panel === 'Sound') {
      await prefs();
      await cat(panel);
      for (const id of Object.keys(sliders)) await hit(id.replace('volume', 'toggle'));
      await close();
      old = await fresh();
      await prefs();
      await cat(panel);
      for (const id of Object.keys(sliders)) await drag(await get(id), false);
      await close();
      const changed = await fresh();
      for (const [id, key] of Object.entries(sliders)) {
        results.push({
          panel,
          id,
          key,
          before: old[key],
          after: changed[key],
          changed: old[key] !== changed[key],
          channelsEnabled: true,
        });
      }
      old = changed;
    }
    if (panel === 'Display') {
      await prefs();
      await cat(panel);
      await hit('animate_terrains');
      await hit('animate_units_idle');
      await close();
      old = await fresh();
      await prefs();
      await cat(panel);
      await hit('animate_water');
      await drag(await get('idle_anim_frequency'), true);
      await close();
      const changed = await fresh();
      for (
        const [id, key] of [['animate_water', 'animate_water'], ['idle_anim_frequency', 'idle_anim_rate']]
      ) {
        results.push({
          panel,
          id,
          key,
          before: old[key],
          after: changed[key],
          changed: old[key] !== changed[key],
          parentsEnabled: true,
        });
      }
      old = changed;
    }
  }
  for (const mode of ['none', 'friends']) {
    await prefs();
    await cat('Multiplayer');
    const id = `lobby_joins_${mode}`;
    await hit(id);
    await close();
    const next = await fresh();
    results.push({ panel: 'Multiplayer', id, after: next.lobby_joins, passed: next.lobby_joins === mode });
  }
  // Prove every independently stored multiplayer-alert checkbox either changes or is browser-disabled.
  await prefs();
  await cat('Multiplayer');
  await hit('mp_alerts');
  await page.waitForTimeout(400);
  const outer = activeClose;
  activeClose = null;
  const alertClose = await get('ok', 'Close');
  activeClose = outer;
  const alerts = (await rows()).filter((r) =>
    r.type === 'toggle_button' && /_(notif|lobby|sound)$/.test(r.id)
  );
  await tap(alertClose);
  await close();
  old = await fresh();
  await prefs();
  await cat('Multiplayer');
  await hit('mp_alerts');
  await page.waitForTimeout(250);
  for (const r of alerts) await tap(r);
  await tap(alertClose);
  await close();
  const after = await fresh();
  for (const r of alerts) {
    const before = old[r.id], v = after[r.id];
    results.push({
      panel: 'Alerts',
      id: r.id,
      before,
      after: v,
      changed: before !== v,
      expectedDisabled: r.id.endsWith('_notif'),
    });
  }
  await prefs();
  await cat('Multiplayer');
  await hit('mp_alerts');
  await hit('revert_to_defaults');
  await tap(alertClose);
  await close();
  const defaults = await fresh();
  results.push({
    panel: 'Alerts',
    id: 'revert_to_defaults',
    matched: alerts.every((r) => defaults[r.id] === old[r.id]),
  });
  await prefs();
  await cat('Display');
  const base = await fresh();
  await hit('auto_pixel_scale');
  await drag(await get('pixel_scale_slider'), true);
  await close();
  const same = await fresh();
  results.push({
    panel: 'Display',
    id: 'auto_pixel_scale+pixel_scale_slider',
    unchanged: base.pixel_scale === same.pixel_scale && base.auto_pixel_scale === same.auto_pixel_scale,
  });
  // Even when the browser refuses fullscreen without a resize, the stock resolution picker must still open.
  await prefs();
  await cat('Display');
  await page.evaluate(() => {
    window.rejectedRequests = 0;
    Element.prototype.requestFullscreen = () => {
      window.rejectedRequests++;
      return Promise.reject(new DOMException('Fullscreen disabled in fixture', 'NotAllowedError'));
    };
  });
  await hit('fullscreen');
  await page.waitForTimeout(430);
  const cutoff = await page.evaluate(() => window.drawTick);
  await hit('resolution_set');
  const menu = (await rows()).filter((r) =>
    r.tick > cutoff && r.id === 'label' && /[0-9]×[0-9]/.test(r.name)
  );
  const rejected = await page.evaluate(() => window.rejectedRequests);
  results.push({
    panel: 'Display',
    id: 'resolution_after_fullscreen_denial',
    rejected,
    choices: menu.map((r) => r.name),
    passed: rejected === 1 && menu.length > 0,
  });
  if (menu.length) await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  // The title can redraw behind a dialog. Locate Close on the current visible
  // canvas: fullscreen transitions can reposition it since Preferences opened.
  const dismissScreen = new URL(`widget-${device}-after-picker.png`, out);
  const snapshot = await page.evaluate(() => document.querySelector('canvas').toDataURL('image/png'));
  await writeFile(dismissScreen, Buffer.from(snapshot.split(',')[1], 'base64'));
  const labels = ocr(decodeURIComponent(dismissScreen.pathname));
  const closeLabel = labels.find((r) => /^Close$/i.test(r.text.trim()));
  if (closeLabel) {
    const c = await page.locator('canvas').boundingBox();
    const x = c.x + closeLabel.x * c.width, y = c.y + closeLabel.y * c.height;
    const since = await mark();
    if (phone) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
    await waitForDraw('campaign', since);
  } else {
    assert.ok(labels.some((r) => /^Campaigns$/i.test(r.text.trim())), 'Expected the title after dismissing the picker');
  }
  const path = new URL(`widget-${device}.json`, out);
  const write = async (extra = {}) =>
    writeFile(
      path,
      JSON.stringify(
        {
          source: manifest.source_commit,
          device,
          viewport,
          results,
          fatal: await page.evaluate(() => window.fatal),
          errors,
          ...extra,
        },
        null,
        2,
      ),
    );
  await write();
  const beforeCampaign = await page.evaluate(() => window.drawTick);
  await hit('campaign');
  await page.waitForFunction(
    (since) => Array.from(window.widgets.values()).some((w) =>
      w.tick > since && (w.name === 'Play' || w.id === 'campaign_list' || w.id === 'campaign_tree')
    ),
    beforeCampaign,
    { timeout: 30000 },
  ).catch(() => {});
  const last = (await rows()).filter((w) => w.tick > beforeCampaign);
  const campaignChooser = last.some((r) =>
    r.name === 'Play' || r.id === 'campaign_list' || r.id === 'campaign_tree'
  );
  await write({
    campaignChooser,
    screen: last.filter((r) => r.type === 'button').map((r) => [r.id, r.name]).slice(0, 24),
  });
  // A dependent control is checked again with its parent enabled. Use its final observation.
  const finalById = new Map(results.map((result) => [result.id, result]));
  assert.equal(alerts.length, 26, 'Missing multiplayer alert controls');
  for (const result of finalById.values()) {
    const worked = 'changed' in result
      ? (result.expectedDisabled ? !result.changed : result.changed)
      : (result.matched ?? result.unchanged ?? result.passed);
    assert.equal(worked, true, `Unexpected behavior for ${result.panel} / ${result.id}`);
  }
  assert.equal(campaignChooser, true, 'Could not enter Campaigns after changing preferences');
  assert.deepEqual(errors, [], 'Browser page errors');
  assert.deepEqual(await page.evaluate(() => window.fatal), [], 'Wesnoth UI errors');
  console.log(path.pathname, results.length, campaignChooser);
} finally {
  await browser.close();
  await server.stop();
}
