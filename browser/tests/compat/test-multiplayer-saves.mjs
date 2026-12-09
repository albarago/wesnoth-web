import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {chromium, webkit} from '../../relay/node_modules/playwright-core/index.mjs';
import WebSocket from '../../relay/node_modules/ws/wrapper.mjs';
import {createRelay} from '../../relay/relay.mjs';
import {defaultSite} from '../paths.mjs';

const site = resolve(process.env.WESNOTH_QA_SITE || defaultSite);
const {source_commit: sourceCommit} = JSON.parse(await readFile(join(site, 'build-manifest.json')));
const stockPort = Number(process.env.WESNOTH_TEST_STOCK_PORT);
assert.ok(Number.isInteger(stockPort) && stockPort > 0, 'Set WESNOTH_TEST_STOCK_PORT to a private local wesnothd port');
const development = process.argv.includes('--development');
const gamePort = development ? 15019 : 15000;
const relayPath = development ? '/development-relay' : '/relay';
const engine = process.argv.includes('--chromium') ? chromium : webkit;
const baseline = process.argv.includes('--baseline');
const temporary = await mkdtemp(join(tmpdir(), 'wesnoth-multiplayer-save-'));
const server = spawn('python3', [fileURLToPath(new URL('../../serve.py', import.meta.url)), '--site', site, '--port', '0']);
const stopped = once(server, 'exit');
let browser, relay;

try {
  const [ready] = await once(server.stdout, 'data');
  const origin = new URL(ready.toString().trim().split(' ').at(-1)).origin;
  relay = createRelay({origin, routes:[{name:'127.0.0.1', port:gamePort, connectPort:stockPort}]});
  const listener = relay.listen(0);
  await once(listener, 'listening');
  const relayUrl = `ws://127.0.0.1:${listener.address().port}/127.0.0.1/${gamePort}`;
  const ocr = join(temporary, 'recognize-ui');
  execFileSync('swiftc', ['-O', '-o', ocr, fileURLToPath(new URL('./recognize-ui.swift', import.meta.url))]);
  const room = 'SaveTest' + process.pid;
  const viewport = {width:1180, height:820};
  browser = await engine.launch(engine === chromium ? {args:['--enable-unsafe-swiftshader']} : {});
  const host = await browser.newContext({viewport, hasTouch:true, isMobile:true, deviceScaleFactor:2, locale:'en-US'});
  const guest = await browser.newContext({viewport, locale:'en-US'});
  const errors = [];

  async function open(context, role, load = false) {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (/SAVE_QA[:_]|error replay:|\[IDBFS\]/.test(message.text())) console.error(role, message.text());
    });
    await page.routeWebSocket('**/*', route => {
      assert.equal(new URL(route.url()).pathname, `${relayPath}/127.0.0.1/${gamePort}`);
      const socket = new WebSocket(relayUrl, {origin});
      page.once('close', () => socket.close());
      socket.on('message', bytes => route.send(bytes));
      socket.on('error', error => errors.push(error.message));
      socket.on('close', () => route.close());
      route.onMessage(bytes => {
        if (socket.readyState === WebSocket.OPEN) socket.send(bytes);
        else socket.once('open', () => socket.send(bytes));
      });
      route.onClose(() => socket.close());
    });
    await page.addInitScript(({role, room, load, suffix, gamePort, development}) => {
      window.qaContext = '';
      window.qaTurn = 0;
      window.wesnothAcceptanceLog = line => {
        if (line.startsWith('SAVE_QA:')) {
          const message = line.slice(8);
          window.qaContext = message;
          const turn = /^Game (\d+)$/.exec(message);
          if (turn) window.qaTurn = Number(turn[1]);
        }
      };
      window.wesnothPrepareAcceptance = ({FS, arguments:args}) => {
        const directory = development ? '/userdata/sync/saves' : '/userdata/saves';
        window.qaSaves = () => {
          return FS.analyzePath(directory).exists ? FS.readdir(directory).filter(name => name.startsWith('Browser save QA')) : [];
        };
        window.qaRead = name => [...FS.readFile(directory + '/' + name)];
        window.qaFailWrite = () => {
          const sync = FS.syncfs;
          FS.syncfs = function(populate, callback) {
            if (populate || !window.qaSaves().length) return sync.call(this, populate, callback);
            FS.syncfs = sync;
            window.qaWriteRejected = true;
            queueMicrotask(() => callback(new DOMException('QA quota failure', 'QuotaExceededError')));
          };
        };
        FS.writeFile('/save-qa.lua', `return function()
          local state, last, entered_game = 'start', nil, false
          while true do
            local events, context, info = coroutine.yield()
            local name = info.name
            if name == 'Game' then entered_game = true end
            if name == 'Dialog' and info.id then
              local id = info.id().id
              std_print('SAVE_QA_DIALOG:'..id)
              if ${development} and ((state == 'ready' and id == 'faction_select') or
                  (state == 'play' and not entered_game and id == 'transient_message')) then context.skip_dialog({}) end
            end
            local label = name == 'Game' and info.turn and name..' '..info.turn().turn or name
            if label ~= last then std_print('SAVE_QA:'..label); last = label end
            if name == 'titlescreen' and state == 'start' then
              state = 'lobby'; context.play_multiplayer({})
            elseif name == 'Multiplayer Lobby' and state == 'lobby' then
              if '${role}' == 'host' then state = 'configure'; context.create({})
              else
                local list = wml.get_child(info.game_list(), 'gamelist')
                for _, node in ipairs(list or {}) do
                  if node[1] == 'game' and (node[2].scenario == '${room}' or node[2].name == '${room}') then
                    state = 'join'; context.select_game({id=node[2].id}); break
                  end
                end
              end
            elseif name == 'Multiplayer Lobby' and state == 'join' then
              state = 'ready'; context.join({})
            elseif name == 'Multiplayer Create' and state == 'configure' then
              if ${load} then
                state = 'staging'
              else
                context.select_type({type='scenario'})
                context.select_level({index=info.find_level({id='multiplayer_Hamlets'}).index})
                context.set_name({name='${room}'})
                context.update_settings({shuffle_sides=false, strict_sync=true})
                state = 'create'
              end
            elseif name == 'Multiplayer Create' and state == 'create' then
              state = 'staging'; context.create({})
            elseif name == 'Multiplayer Join' and state == 'ready' then
              context.chat({message='SAVE_QA_READY'}); state='joined'
            elseif name == 'Multiplayer Staging' and state == 'staging' then
              for _, event in ipairs(events) do
                if event[1] == 'chat' and event[2].message == 'SAVE_QA_READY' then
                  context.launch({}); state='play'; break
                end
              end
            end
          end
        end`);
        args.push('--noaddons', '--nosound', '--nomusic', '--plugin=/save-qa.lua', '--server=127.0.0.1:' + gamePort,
          '--username=' + (role === 'host' ? 'SaveH' : 'SaveG') + suffix);
      };
    }, {role, room, load, suffix:process.pid, gamePort, development});
    await page.goto(origin, {waitUntil:'domcontentloaded'});
    return page;
  }

  async function label(page, pattern, input, timeout = 15000) {
    const frame = join(temporary, page === hostPage ? 'host.png' : 'guest.png');
    const limit = Date.now() + timeout;
    let rows;
    do {
      const canvas = await page.evaluate(() => {
        const element = document.querySelector('canvas');
        const bounds = element.getBoundingClientRect();
        return {pixels:element.toDataURL().split(',')[1], x:bounds.x, y:bounds.y, width:bounds.width, height:bounds.height};
      });
      await writeFile(frame, Buffer.from(canvas.pixels, 'base64'));
      rows = JSON.parse(execFileSync(ocr, [frame], {encoding:'utf8'}));
      const row = rows.find(candidate => pattern.test(candidate.text));
      if (row) {
        const x = canvas.x + row.x * canvas.width;
        const y = canvas.y + row.y * canvas.height;
        if (input === true) await page.touchscreen.tap(x, y);
        if (input === 'mouse') await page.mouse.click(x, y);
        return row.text;
      }
      await page.waitForTimeout(150);
    } while (Date.now() < limit);
    throw Error(`Missing ${pattern}. Canvas shows ${rows.map(row => row.text).join(' | ')}`);
  }

  const inGame = page => page.waitForFunction(() => window.qaTurn > 0, undefined, {timeout:30000});
  let hostPage = await open(host, 'host');
  await hostPage.waitForFunction(() => window.qaContext === 'Multiplayer Staging', undefined, {timeout:45000});
  let guestPage = await open(guest, 'guest');
  await guestPage.locator('#loading-overlay').waitFor({state:'hidden', timeout:45000});
  if (!development) await label(guestPage, /^OK$/i, 'mouse', 20000);
  await inGame(guestPage);
  if (!development) {
    await hostPage.touchscreen.tap(viewport.width / 2, viewport.height / 2);
    await hostPage.keyboard.press('Enter');
  }
  await Promise.all([inGame(hostPage), inGame(guestPage)]);
  async function save(retry) {
    await label(hostPage, /^Menu$/i, true);
    await label(hostPage, /^Save Game$/i, true);
    await label(hostPage, /^Save Game$/i);
    // Use the existing filename widget, then commit its touch editor.
    const canvas = await hostPage.locator('#canvas').boundingBox();
    await hostPage.touchscreen.tap(canvas.x + canvas.width / 2, canvas.y + canvas.height * 0.49);
    const editor = hostPage.locator('#touch-text-editor');
    await editor.waitFor({state:'visible', timeout:5000});
    await editor.locator('input').fill('Browser save QA');
    await editor.getByRole('button', {name:'Done'}).tap();
    await label(hostPage, /^OK$|^Save$/i, true);
    if (retry) await label(hostPage, /^Yes$/i, true);
  }

  await hostPage.evaluate(() => window.qaFailWrite());
  await save(false);
  if (baseline) {
    await label(hostPage, /The game has been saved|^Saved$/i);
    assert.equal(await hostPage.evaluate(() => Boolean(window.qaWriteRejected)), false);
    await hostPage.touchscreen.tap(viewport.width / 2, viewport.height / 2);
    await hostPage.waitForFunction(() => window.qaWriteRejected);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({sourceCommit, engine:engine.name(), browser:browser.version(), baseline, confirmedDespiteFailure:true}));
  } else {
    await hostPage.waitForFunction(() => window.qaWriteRejected);
    await label(hostPage, /Could not save to browser storage/i);
    await label(hostPage, /^OK$/i, true);
    await save(true);
    await label(hostPage, /The game has been saved|^Saved$/i);
    const filename = await hostPage.evaluate(() => window.qaSaves()[0]);
    const contents = Buffer.from(await hostPage.evaluate(name => window.qaRead(name), filename));
    assert.match(gunzipSync(contents).toString(), /\[snapshot\]/);
    const savedTurn = await hostPage.evaluate(() => window.qaTurn);
    await hostPage.close();
    await guestPage.close();

    hostPage = await open(host, 'host', true);
    await hostPage.waitForFunction(() => window.qaContext === 'Multiplayer Create', undefined, {timeout:120000});
    const restored = Buffer.from(await hostPage.evaluate(name => window.qaRead(name), filename));
    assert.deepEqual(restored, contents);
    await label(hostPage, /^Load Game$/i, true);
    await label(hostPage, /^Browser save QA/i, true);
    await label(hostPage, /^OK$|^Load$/i, true);
    await hostPage.waitForFunction(() => window.qaContext === 'Multiplayer Staging');
    // The stock multiplayer loader retains the original room name from the save.
    guestPage = await open(guest, 'guest');
    await Promise.all([inGame(hostPage), inGame(guestPage)]);
    assert.equal(await hostPage.evaluate(() => window.qaTurn), savedTurn);
    assert.equal(await guestPage.evaluate(() => window.qaTurn), savedTurn);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({sourceCommit, engine:engine.name(), browser:browser.version(), writeErrorShown:true,
      byteExact:true, rehosted:true, savedTurn, bytes:contents.length}));
  }
} finally {
  await browser?.close();
  await relay?.close();
  server.kill();
  await stopped;
  await rm(temporary, {recursive:true, force:true});
}
