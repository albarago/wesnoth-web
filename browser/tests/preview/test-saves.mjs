import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../relay/node_modules/playwright-core/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = path.join(root, '../replay/fixtures/isar-replayed-linux.gz');
const temporary = await mkdtemp(path.join(tmpdir(), 'wesnoth-save-roundtrip-'));
const imported = path.join(temporary, 'import.zip');
const exported = path.join(temporary, 'export.zip');
const name = 'saves/browser-roundtrip.gz';
await mkdir(new URL('../compat/evidence/', import.meta.url), {recursive:true});
const browser = await chromium.launch();
try {
  execFileSync('python3', ['-c', 'import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w") as z: z.write(sys.argv[2],sys.argv[3])', imported, fixture, name]);
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.wesnothPrepareAcceptance = ({FS, arguments: args}) => {
      window.saveTestFS = FS;
      const saved = '/userdata/saves/browser-roundtrip.gz';
      if (FS.analyzePath(saved).exists) {
        FS.writeFile('/save-test.lua', `return function()
          while true do
            local _, context, info = coroutine.yield()
            if info.name == "Game" and info.turn then std_print("SAVE_TEST_TURN " .. info.turn().turn) end
          end
        end`);
        args.push('--load=browser-roundtrip.gz', '--plugin=/save-test.lua', '--nosound', '--nomusic');
      }
    };
  });
  await page.goto('http://127.0.0.1:8040');
  await page.waitForFunction(() => Boolean(window.saveTestFS));
  const picker = page.waitForEvent('filechooser');
  const message = page.waitForEvent('dialog');
  await page.evaluate(() => wesnothImportSaves());
  await (await picker).setFiles(imported);
  const confirmation = await message;
  assert.match(confirmation.message(), /Saves imported \(1 files\)/);
  await confirmation.accept();
  const turn = page.waitForEvent('console', {predicate: line => /SAVE_TEST_TURN 18\b/.test(line.text()), timeout: 45000});
  await page.reload();
  await turn;
  const download = page.waitForEvent('download');
  await page.evaluate(() => wesnothExportSaves());
  await (await download).saveAs(exported);
  const roundTrip = execFileSync('python3', ['-c', 'import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z: sys.stdout.buffer.write(z.read(sys.argv[2]))', exported, name]);
  assert.deepEqual(roundTrip, await readFile(fixture));
  const record = {browser: browser.version(), restoredTurn: 18, saveBytes: roundTrip.length, byteExact: true, status: 'passed'};
  await writeFile(path.join(root, 'compat/evidence/browser-save-roundtrip.json'), JSON.stringify(record, null, 2) + '\n');
  console.log(JSON.stringify(record));
} finally {
  await browser.close();
  await rm(temporary, {recursive: true, force: true});
}
