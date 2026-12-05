// Focused QA: Preferences > Advanced > Customize orb colors (stock gui2::dialogs::select_orb_colors).
// Covers every offered colour on every row (5 rows x 10 colours = 50 choices) without a cartesian
// product: OK-session k (0..9) picks colour (k+1+2r) mod 10 on row r, so each session changes all
// five rows to five distinct colours and, over ten sessions, each row takes every colour once.
// The seven switches (five "show" + two two-colour) flip in sessions 0, 1 and 9 (both directions).
// Then: Cancel discards picks + switch flips; Defaults then Cancel discards; Defaults then OK
// restores stock defaults. Every assertion reads the engine-written /userdata/preferences.
// Orbs only render in a running game, so no live map effect is checked here.
// Usage: WESNOTH_QA_SITE=/path/to/site node browser/tests/compat/preferences-qa/advanced-orbs.mjs desktop|phone-landscape
import {start} from './advanced-core.mjs';

const COLORS = ['brightgreen', 'brightorange', 'red', 'lightblue', 'black', 'blue', 'white', 'gold', 'darkred', 'lightred'];
const ROWS = ['unmoved', 'partial', 'moved', 'ally', 'enemy'];
const COLOR_KEY = r => `${r}_orb_color`;
const DEFAULT_COLOR = {unmoved: 'brightgreen', partial: 'brightorange', moved: 'red', ally: 'lightblue', enemy: 'black'};
const SWITCHES = [['orb_unmoved_show', 'show_unmoved_orb', 'yes'], ['orb_partial_show', 'show_partial_orb', 'yes'], ['orb_partial_two_color', 'show_disengaged_orb', 'yes'],
  ['orb_moved_show', 'show_moved_orb', 'yes'], ['orb_ally_show', 'show_ally_orb', 'yes'], ['orb_ally_two_color', 'show_status_on_ally_orb', 'yes'], ['orb_enemy_show', 'show_enemy_orb', 'no']];
const ALL_KEYS = [...ROWS.map(COLOR_KEY), ...SWITCHES.map(s => s[1])];
const pick = (k, r) => COLORS[(k + 1 + 2 * ROWS.indexOf(r)) % 10];
const flip = v => (v === 'yes' ? 'no' : 'yes');

const q = await start('orbs');
const {page, settle, tick, rows, get, tap, rec} = q;
const snapshot = async () => { const p = await q.prefs(); return Object.fromEntries(ALL_KEYS.map(k => [k, p[k]])); };
// effective value: an absent key means the stock default
const effective = s => Object.fromEntries(ALL_KEYS.map(k => [k, s[k] ?? (k.endsWith('_color') ? DEFAULT_COLOR[k.replace('_orb_color', '')] : SWITCHES.find(x => x[1] === k)[2])]));
const diff = (a, b) => Object.fromEntries(ALL_KEYS.filter(k => a[k] !== b[k]).map(k => [k, [a[k], b[k]]]));

// One dialog session. actions: {colors: {row: colour}, switches: bool, defaults: bool}, leave: 'ok'|'cancel'
const session = async (label, {colors = {}, switches = false, defaults = false}, leave = 'ok') => {
  const ev = {label, leave};
  await q.openPrefs(); await q.enterAdvanced();
  const m = await q.openCustom('Customize orb colors', 'orb_defaults');
  const latest = async id => { const r = (await rows(m)).find(w => w.id === id); if (!r) throw Error(`orb widget ${id} not drawn`); return r; };
  const offered = [...new Set((await rows(m)).map(r => r.id).filter(id => /^orb_[a-z]+_[a-z]+$/.test(id) && !/_(show|selection|defaults)$/.test(id)))];
  ev.offered = Object.fromEntries(ROWS.map(r => [r, COLORS.filter(c => offered.includes(`orb_${r}_${c}`))]));
  ev.unexpectedOffered = offered.filter(id => !ROWS.some(r => COLORS.some(c => id === `orb_${r}_${c}`)) && !/two_color$/.test(id));
  for (const [r, c] of Object.entries(colors)) await tap(await latest(`orb_${r}_${c}`));
  if (switches) for (const [id] of SWITCHES) await tap(await latest(id));
  if (Object.keys(colors).length || switches) ev.shotChanged = await q.shot(`${label}-changed`);
  if (defaults) { await tap(await get('orb_defaults', undefined, m)); await settle(300); ev.shotDefaults = await q.shot(`${label}-after-defaults`); }
  await q.park();
  await tap(leave === 'ok' ? await get('ok', 'OK', m) : await get('cancel', 'Cancel', m)); await settle(500);
  await q.closePrefs();
  return ev;
};

try {
  const sessions = [], base = await snapshot(); let prev = effective(base);
  rec('baseline', 'info', {fileKeys: base});
  const check = (id, ok, ev, repro) => rec(id, ok ? 'pass' : 'fail', ev, repro);

  // Ten OK sessions over the colour design; switch flips in sessions 0, 1 and 9.
  for (let k = 0; k < 10; k++) {
    const colors = Object.fromEntries(ROWS.map(r => [r, pick(k, r)])), switches = [0, 1, 9].includes(k);
    let ev;
    try { ev = await session(`ok${k}`, {colors, switches}); } catch (e) { rec(`ok${k}:session`, 'fail', {error: e.message}); try { await page.keyboard.press('Escape'); await settle(300); await page.keyboard.press('Escape'); } catch {} break; }
    const now = await snapshot(); ev.file = now; sessions.push(ev);
    if (k === 0) check('offered: 5 rows x 10 colours', ROWS.every(r => ev.offered[r].length === 10) && !ev.unexpectedOffered.length, {offered: ev.offered, unexpected: ev.unexpectedOffered});
    for (const r of ROWS) check(`ok${k}:${COLOR_KEY(r)}=${colors[r]}`, now[COLOR_KEY(r)] === colors[r] && prev[COLOR_KEY(r)] !== colors[r], {before: prev[COLOR_KEY(r)], after: now[COLOR_KEY(r)]},
      `Advanced > Customize orb colors > ${r} row > ${colors[r]} > OK > Close; expect ${COLOR_KEY(r)}="${colors[r]}".`);
    if (switches) for (const [id, key] of SWITCHES) check(`ok${k}:${id} -> ${key}=${flip(prev[key])}`, now[key] === flip(prev[key]), {before: prev[key], after: now[key]},
      `Advanced > Customize orb colors > tap "${id}" > OK > Close; expect ${key} flipped.`);
    else check(`ok${k}:switches untouched`, SWITCHES.every(([, key]) => effective(now)[key] === prev[key]), {changed: diff(prev, effective(now))});
    prev = effective(now); await q.save({sessions});
  }
  const seen = Object.fromEntries(ROWS.map(r => [r, new Set(sessions.map(s => s.file?.[COLOR_KEY(r)]))]));
  check('coverage: every colour saved on every row', ROWS.every(r => COLORS.every(c => seen[r].has(c))), {seen: Object.fromEntries(ROWS.map(r => [r, [...seen[r]]]))});
  const dirs = Object.fromEntries(SWITCHES.map(([id, key]) => [id, [...new Set(sessions.filter((s, i) => [0, 1, 9].includes(i)).map(s => s.file?.[key]))]]));
  check('coverage: every switch saved both ways', SWITCHES.every(([id]) => dirs[id].length === 2), {values: dirs});

  // Cancel discards colour picks and switch flips.
  const before = await snapshot();
  sessions.push(await session('cancel', {colors: Object.fromEntries(ROWS.map(r => [r, pick(10, r)])), switches: true}, 'cancel'));
  let after = await snapshot(); check('cancel discards picks and switches', !Object.keys(diff(before, after)).length, {changed: diff(before, after), state: after},
    'Customize orb colors > change all rows + all switches > Cancel > Close; expect no orb keys changed.');
  // Defaults is only a dialog-state reset: Defaults then Cancel saves nothing.
  sessions.push(await session('defaults-cancel', {defaults: true}, 'cancel'));
  const after2 = await snapshot(); check('defaults then cancel saves nothing', !Object.keys(diff(after, after2)).length, {changed: diff(after, after2), nonDefaultBefore: diff(effective(after), effective({}))});
  // Defaults then OK restores the stock defaults (from a state with non-default colours and switches).
  const nonDefault = diff(effective(after2), effective({}));
  sessions.push(await session('defaults-ok', {defaults: true}, 'ok'));
  const reset = await snapshot(); const wrong = diff(effective(reset), effective({}));
  check('defaults then OK restores stock defaults', Object.keys(nonDefault).length >= 5 && !Object.keys(wrong).length, {restoredFrom: nonDefault, notDefault: wrong, file: reset},
    'Customize orb colors > Defaults > OK > Close; expect all 5 colours and 7 switches at stock defaults.');
  await q.finish({sessions, finalFile: reset});
} catch (e) { await q.abort(e); }
