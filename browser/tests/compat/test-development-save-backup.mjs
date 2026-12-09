import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {webkit} from '../../relay/node_modules/playwright-core/index.mjs';

const site = resolve(process.argv[2]);
const temporary = await mkdtemp(join(tmpdir(), 'wesnoth-save-backup-'));
const server = spawn('python3', [fileURLToPath(new URL('../../serve.py', import.meta.url)), '--site', site, '--port', '0']);
const stopped = once(server, 'exit');
let browser;
try {
  const [ready] = await once(server.stdout, 'data');
  const origin = new URL(ready.toString().trim().split(' ').at(-1)).origin;
  browser = await webkit.launch();
  const page = await browser.newPage();
  await page.addInitScript(() => { window.wesnothPrepareAcceptance = ({FS}) => { window.testFS = FS; }; });
  await page.goto(origin);
  await page.locator('#loading-overlay').waitFor({state:'hidden', timeout:90000});
  await page.evaluate(async () => {
    const fs = window.testFS;
    fs.mkdirTree('/userdata/saves');
    fs.mkdirTree('/userdata/sync/saves');
    fs.writeFile('/userdata/saves/match.gz', 'legacy');
    fs.writeFile('/userdata/sync/saves/match.gz', 'native');
    await Module.persistUserData();
  });
  await page.reload();
  await page.locator('#loading-overlay').waitFor({state:'hidden', timeout:90000});
  const native = '/userdata/sync/saves/';
  const download = page.waitForEvent('download');
  await page.evaluate(() => wesnothExportSaves());
  const zip = join(temporary, 'backup.zip');
  await (await download).saveAs(zip);
  execFileSync('python3', ['-c', 'import zipfile,sys\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.read("saves/match.gz")==b"native" and z.read("saves/Recovered 1 - match.gz")==b"legacy"', zip]);
  await page.evaluate(async native => {
    for (const name of ['match.gz','Recovered 1 - match.gz']) window.testFS.unlink(native + name);
    await Module.persistUserData();
  }, native);
  const chooser = page.waitForEvent('filechooser');
  const confirmation = page.waitForEvent('dialog');
  await page.evaluate(() => wesnothImportSaves());
  await (await chooser).setFiles(zip);
  const message = await confirmation;
  assert.match(message.message(), /Saves imported \(2 files\)/);
  await message.accept();
  await page.reload();
  await page.locator('#loading-overlay').waitFor({state:'hidden', timeout:90000});
  assert.deepEqual(await page.evaluate(native => ['match.gz','Recovered 1 - match.gz'].map(name => window.testFS.readFile(native + name, {encoding:'utf8'})), native), ['native','legacy']);
  assert.equal(await page.evaluate(() => window.testFS.analyzePath('/userdata/saves/match.gz').exists), false);
  console.log('WebKit recovered a legacy import, preserved the conflicting native save, and restored both from the exported ZIP.');
} finally {
  await browser?.close(); server.kill(); await stopped; await rm(temporary, {recursive:true, force:true});
}
