/* Installed only on the local replay acceptance page. */
function installWesnothReplayTest(config) {
  const state = {status: 'loading', turn: 0, action: 0, total: 0, detail: ''};
  window.wesnothReplayResult = state;
  let fs;
  let timeout;
  let playTimer;
  let resultPending = false;
  const saveFile = '/userdata/saves/compat-replayed-state.gz';
  const canUpdate = () => state.status !== 'passed' && state.status !== 'failed';

  function finish(status, detail) {
    if (!canUpdate()) return;
    clearTimeout(timeout);
    clearInterval(playTimer);
    Object.assign(state, {status, detail});
    console.info('WESNOTH_REPLAY_RESULT', JSON.stringify({status, detail, turn: state.turn, action: state.action, total: state.total}));
    let output = document.getElementById('wesnoth-replay-result');
    if (!output) {
      output = document.createElement('output');
      output.id = 'wesnoth-replay-result';
      output.setAttribute('role', 'status');
      Object.assign(output.style, {position: 'fixed', bottom: '8px', left: '8px', zIndex: 10000,
        background: '#111', color: 'white', padding: '8px'});
      document.body.append(output);
    }
    output.textContent = `Replay ${status}. ${detail}`;
  }

  function startPlayback() {
    const canvas = window.Module.canvas;
    canvas.focus();
    const key = {key: 'F8', code: 'F8', keyCode: 119, which: 119, bubbles: true, cancelable: true};
    canvas.dispatchEvent(new KeyboardEvent('keydown', key));
    canvas.dispatchEvent(new KeyboardEvent('keyup', key));
  }

  async function compare() {
    const bytes = fs.readFile(saveFile);
    const raw = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const candidate = projectReplayState(await new Response(raw).text(), config.fields);
    if (!candidate.sides.length || stableJSON(candidate) !== stableJSON(config.expected)) {
      state.candidate = candidate;
      throw new Error('Checkpoint differs from the native reference. Inspect wesnothReplayResult.candidate.');
    }
    finish('passed', `Matched ${state.total} replay actions and native turn ${candidate.turn_at}.`);
  }

  window.wesnothAcceptanceLog = line => {
    if (!canUpdate()) return;
    if (/\berror replay:|out of sync|\bOOS detected|^Aborted\(/i.test(line)) {
      finish('failed', line);
      return;
    }
    const action = /up to replay action (\d+)\/(\d+)/.exec(line);
    if (action) {
      state.action = Number(action[1]);
      state.total = Number(action[2]);
      if (state.action > 3) clearInterval(playTimer);
    }
    const turn = /WESNOTH_COMPAT_TURN (\d+)/.exec(line);
    if (turn) {
      state.turn = Number(turn[1]);
      state.status = 'playing';
      if (state.turn === 1 && !playTimer) {
        playTimer = setInterval(startPlayback, 1000);
      }
    }
    if (/WESNOTH_COMPAT_SAVED/.test(line) && !resultPending) {
      resultPending = true;
      if (state.turn !== Number(config.expected.turn_at) || state.total !== config.total || state.action !== config.total) {
        finish('failed', 'Engine did not report the final native command and turn.');
      } else {
        compare().catch(error => finish('failed', error.message));
      }
    }
  };

  window.wesnothPrepareAcceptance = ({FS, arguments: args}) => {
    fs = FS;
    try {
      // Use fresh configuration on MEMFS and leave the user's ordinary preferences alone.
      FS.mkdirTree('/compat-test/config');
      FS.mkdirTree('/userdata/saves');
      FS.writeFile('/compat-test/config/preferences', config.preferences);
      FS.writeFile('/compat-test/observe.lua', config.observer);
      FS.writeFile('/userdata/saves/compat-isar-turn18.gz', Uint8Array.from(atob(config.replay), c => c.charCodeAt(0)));
      if (FS.analyzePath(saveFile).exists) FS.unlink(saveFile);
      const configIndex = args.findIndex(arg => arg.startsWith('--userconfig-dir='));
      if (configIndex !== -1) args.splice(configIndex, 1);
      args.push('--userconfig-dir=/compat-test/config', '--load=compat-isar-turn18.gz', '--with-replay',
        '--plugin=/compat-test/observe.lua', '--log-info=replay', '--nosound', '--nomusic', '--noaddons', '--nodelay');
    } catch (err) {
      finish('failed', String(err));
      throw err;
    }
  };
  timeout = setTimeout(() => finish('failed', `Timed out at action ${state.action}/${state.total}, turn ${state.turn}.`), config.timeoutMs);
}

function stableJSON(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJSON(value[key])}`).join(',')}}`;
  }
  if (Array.isArray(value)) return `[${value.map(stableJSON).join(',')}]`;
  return JSON.stringify(value);
}

// Extract the selected attributes from the engine's serialized save. Skip multiline WML text
// (including scenarios, maps and descriptions), and only interpret direct children by full path.
function projectReplayState(text, fields) {
  const result = {sides: [], advancements: []};
  const stack = [];
  let quoted = false;
  let side;
  let unit;
  let attack;
  let village;
  let advancements;
  let teamAdvancements;
  const withFields = (obj, names, key, value) => { if (names.includes(key)) obj[key] = value; };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!quoted && (line.startsWith('#') || !line)) continue;
    const openQuote = quoted;
    if (((raw.match(/"/g) || []).length % 2) === 1) quoted = !quoted;
    if (openQuote || quoted) continue;
    const tag = /^\[(\/?)([\w-]+)\]$/.exec(line);
    if (tag) {
      if (tag[1]) {
        if (stack.pop() !== tag[2]) throw new Error(`Unbalanced WML tag ${tag[2]}`);
      } else {
        stack.push(tag[2]);
        switch (stack.join('/')) {
          case 'statistics/scenario': advancements = []; result.advancements.push(advancements); break;
          case 'statistics/scenario/team': teamAdvancements = {}; advancements.push(teamAdvancements); break;
          case 'snapshot/side': side = {villages: [], units: []}; result.sides.push(side); break;
          case 'snapshot/side/unit': unit = {status: {}, traits: [], attacks: []}; side.units.push(unit); break;
          case 'snapshot/side/unit/attack': attack = {}; unit.attacks.push(attack); break;
          case 'snapshot/side/village': village = []; side.villages.push(village); break;
        }
      }
      continue;
    }
    const assign = /^([\w.-]+)=(.*)$/.exec(line);
    if (!assign) continue;
    const key = assign[1];
    let value = assign[2];
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replaceAll('""', '"');
    switch (stack.join('/')) {
      case '': if (key === 'version') result.version = value; break;
      case 'statistics/scenario/team/advances': teamAdvancements[key] = value; break;
      case 'snapshot': withFields(result, fields.snapshot, key, value); break;
      case 'snapshot/side': withFields(side, fields.side, key, value); break;
      case 'snapshot/side/unit': withFields(unit, fields.unit, key, value); break;
      case 'snapshot/side/unit/attack': withFields(attack, fields.attack, key, value); break;
      case 'snapshot/side/unit/status': unit.status[key] = value; break;
      case 'snapshot/side/unit/modifications/trait': if (key === 'id') unit.traits.push(value); break;
      case 'snapshot/side/village': if (key === 'x' || key === 'y') village[key === 'x' ? 0 : 1] = Number(value); break;
    }
  }
  if (quoted || stack.length) throw new Error('Truncated state file');
  result.sides.sort((a, b) => Number(a.side) - Number(b.side));
  for (const s of result.sides) {
    s.units.sort((a, b) => Number(a.underlying_id) - Number(b.underlying_id));
    s.villages.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    s.units.forEach(u => u.traits.sort());
  }
  return result;
}
