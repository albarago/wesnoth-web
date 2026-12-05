// Focused QA: Preferences > Advanced > Logging (stock gui2::dialogs::log_settings).
// - Filter: text typed into filter_box (phone: native #touch-text-editor + Done) must narrow the
//   domain list to the matching domain.
// - All five severities (debug, info, warn, err, none) are selected through the UI for the
//   `filesystem` domain. Evidence per selection:
//     state: reopening the dialog renders exactly that radio as selected (pre_show reads the live
//            lg::get_log_domain_severity), compared as the odd one out among the five radio crops;
//     live:  closing Preferences writes /userdata/preferences, which logs
//            "info filesystem: streaming ... for writing" only when the domain is at info or debug.
//   `filesystem` is quiet (a handful of lines per Close), unlike gui/layout which floods.
// - Cancel must preserve the previously accepted severity in both the live log and the dialog.
// - Severities are session state (not written to preferences); the test ends back on warn.
// Usage: WESNOTH_QA_SITE=/path/to/site node browser/tests/compat/preferences-qa/advanced-logging.mjs desktop|phone-landscape
import {start} from './advanced-core.mjs';

const DOMAIN = 'filesystem', SEVS = ['debug', 'info', 'warn', 'err', 'none'];
const q = await start('logging', {logDomains: [DOMAIN]});
const {page, settle, tick, rows, get, waitFor, tap, rec} = q;
const counts = () => page.evaluate(() => ({...window.domainCount}));
const delta = (a, b) => Object.fromEntries(['debug', 'info', 'warning', 'error'].map(s => [s, (b[`${s} ${DOMAIN}`] || 0) - (a[`${s} ${DOMAIN}`] || 0)]));
const seq = () => page.evaluate(() => window.domainSeq || 0);
const sample = async after => page.evaluate(a => window.domainLog.filter(e => e.seq > a).slice(0, 4).map(e => e.t.trim()), after);
const liveExpect = sev => ({debug: 'info>=1, debug>=1', info: 'info>=1, debug=0', warn: 'info=0, debug=0', err: 'info=0, debug=0', none: 'info=0, debug=0'})[sev];
const liveOk = (sev, d) => (sev === 'debug' ? d.info >= 1 && d.debug >= 1 : sev === 'info' ? d.info >= 1 && d.debug === 0 : d.info === 0 && d.debug === 0);

try {
  // Control: default severity (warn) - Preferences Close writes the file without an info line.
  let c0 = await counts(); await q.openPrefs(); await q.closePrefs(); await settle(600);
  const control = delta(c0, await counts());
  rec('control:default-warn-close-is-silent', control.info === 0 && control.debug === 0 ? 'pass' : 'fail', {lines: control});

  // One dialog session: open, filter, read rendered state, optionally select, leave with OK/Cancel.
  const session = async ({choose, leave = 'ok', label}) => {
    const ev = {label, choose: choose || null, leave};
    await q.openPrefs(); await q.enterAdvanced();
    const m = await q.openCustom('Logging', 'filter_box');
    const all = (await rows(m)).filter(r => r.id === 'label' && r.type === 'label');
    ev.domainsDrawnBeforeFilter = new Set(all.map(r => r.name)).size;
    const fb = await get('filter_box', undefined, m);
    ev.text = await q.enterText(fb, DOMAIN); const mt = ev.text.mark;
    const row = await waitFor('label', DOMAIN, mt, 5000); await settle(300);
    const after = (await rows(mt)).filter(r => r.id === 'label' && r.type === 'label');
    ev.domainsDrawnAfterFilter = [...new Set(after.map(r => r.name))];
    ev.filterNarrowed = ev.domainsDrawnAfterFilter.length >= 1 && ev.domainsDrawnAfterFilter.every(n => n.toLowerCase().includes(DOMAIN.slice(0, 15)));
    // the five radios of the filtered row, newest draws only
    const cy = row.y + row.h / 2, radios = [];
    for (const id of SEVS) { const r = (await rows(mt)).filter(w => w.id === id && w.type === 'toggle_button').sort((a, b) => Math.abs(a.y + a.h / 2 - cy) - Math.abs(b.y + b.h / 2 - cy))[0]; if (!r || Math.abs(r.y + r.h / 2 - cy) > row.h) throw Error(`radio ${id} not aligned with ${DOMAIN} row`); radios.push(r); }
    ev.radios = Object.fromEntries(radios.map((r, i) => [SEVS[i], [r.x, r.y, r.w, r.h]]));
    await q.park(); await settle(250);
    const st = q.oddOneOut(await q.crops(radios)); ev.renderedSelected = SEVS[st.index]; ev.renderedScore = st.score; ev.renderedSeparation = st.separation;
    const so = await q.shotOcr(`${label}-filtered`); ev.shotFiltered = so.shot; ev.ocrFiltered = so.ocr;
    if (choose) { await tap(radios[SEVS.indexOf(choose)]); await settle(300); ev.shotChosen = await q.shot(`${label}-chose-${choose}`); }
    const btn = leave === 'ok' ? await get('ok', 'OK', m) : await get('cancel', 'Cancel', m);
    const c1 = await counts(); await tap(btn); await settle(600);
    const c2 = await counts(), s2 = await seq(); ev.linesWhileLeavingDialog = delta(c1, c2); // frames drawn before post_show: previous severity
    await q.closePrefs(); await settle(700);
    ev.liveLinesOnClose = delta(c2, await counts()); ev.liveSample = await sample(s2);
    return ev;
  };

  // Five severities through OK, then Cancel semantics, then restore warn; each session's
  // pre-change render proves the previous session's state.
  const plan = [
    {label: 's1', choose: 'info'}, {label: 's2', choose: 'debug'}, {label: 's3', choose: 'err'},
    {label: 's4', choose: 'none'}, {label: 's5', choose: 'warn'},
    {label: 's6', choose: 'debug', leave: 'cancel'}, {label: 's7', choose: 'warn'}, {label: 's8'}];
  let expected = 'warn'; const sessions = [];
  for (const p of plan) {
    let ev;
    try { ev = await session(p); } catch (e) { rec(`${p.label}:session`, 'fail', {error: e.message}); try { await page.keyboard.press('Escape'); await settle(300); await page.keyboard.press('Escape'); await settle(300); } catch {} break; }
    sessions.push(ev);
    rec(`${p.label}:filter "${DOMAIN}"`, ev.filterNarrowed ? 'pass' : 'fail', {via: ev.text.via, filled: ev.text.filled, before: ev.domainsDrawnBeforeFilter, after: ev.domainsDrawnAfterFilter, ocrDomains: ev.ocrFiltered.filter(t => /^[a-z_]+(\/[a-z_\/]+)?$/.test(t.trim()))},
      'Preferences > Advanced > Logging > tap filter > type "filesystem" (phone: editor + Done); expect only the filesystem row.');
    const stateOk = ev.renderedSelected === expected && ev.renderedSeparation >= 1.5;
    rec(`${p.label}:state shows ${expected}`, stateOk ? 'pass' : 'fail', {rendered: ev.renderedSelected, separation: ev.renderedSeparation, score: ev.renderedScore, shot: ev.shotFiltered},
      `Reopen Logging, filter "${DOMAIN}": the ${expected} radio should be the selected one.`);
    if (p.choose) {
      const applied = p.leave === 'cancel' ? expected : p.choose;
      const live = ev.liveLinesOnClose;
      rec(`${p.label}:${p.leave || 'ok'} ${p.choose} live`, liveOk(applied, live) ? 'pass' : 'fail', {expect: liveExpect(applied), lines: live, linesWhileLeavingDialog: ev.linesWhileLeavingDialog, sample: ev.liveSample},
        `Logging > filesystem > ${p.choose} > ${p.leave === 'cancel' ? 'Cancel' : 'OK'} > Close Preferences; expect ${liveExpect(applied)} filesystem lines.`);
      expected = applied;
    } else rec(`${p.label}:readback-only live`, liveOk(expected, ev.liveLinesOnClose) ? 'pass' : 'fail', {expect: liveExpect(expected), lines: ev.liveLinesOnClose});
    await q.save({sessions});
  }
  const covered = new Set(sessions.filter(s => s.choose && s.leave === 'ok').map(s => s.choose));
  rec('coverage:five severities via OK', SEVS.every(s => covered.has(s)) ? 'pass' : 'fail', {covered: [...covered]});
  rec('note:cancel', 'info', {observed: sessions.find(s => s.label === 's6') ? `Cancel after choosing debug; next render showed ${sessions.find(s => s.label === 's7')?.renderedSelected}` : 'not reached',
    expected: 'Cancel keeps the previously accepted warn severity'});
  rec('note:persistence', 'info', {prefsMentionDomainOrSeverity: /filesystem|severity|log_level/i.test(await q.prefsText()), stock: 'log severities are not saved to preferences; session-only'});
  await q.finish({sessions, domainTotals: await counts()});
} catch (e) { await q.abort(e); }
