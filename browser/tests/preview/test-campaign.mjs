import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { chromium } from '../../relay/node_modules/playwright-core/index.mjs';

await mkdir(new URL('../compat/evidence/', import.meta.url), {recursive:true});
const browser = await chromium.launch({args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
try {
  const page = await browser.newPage({viewport: {width: 1280, height: 720}});
  await page.addInitScript(() => {
    window.wesnothPrepareAcceptance = ({FS, arguments: args}) => {
      window.campaignFS = FS;
      FS.writeFile('/test-campaign.lua', `return function()
        local requested = false
        local previous = ""
        while true do
          local _, context, info = coroutine.yield()
          if info.name ~= previous then
            std_print("Campaign context " .. info.name)
            previous = info.name
          end
          if not requested and info.name == "Game" and info.turn and info.turn().turn == 1 and context.save_game then
            requested = true
            std_print("Campaign turn one")
            context.save_game({filename = "first-campaign-turn"})
          end
        end
      end`);
      args.push('--plugin=/test-campaign.lua');
    };
  });
  page.on('console', msg => { if (/error|exception|campaign/i.test(msg.text())) console.log(msg.text().slice(0, 280)); });
  const titleScreen = page.waitForEvent('console', {predicate: line => line.text().includes('Campaign context titlescreen')});
  await page.goto('http://127.0.0.1:8040/');
  await titleScreen;
  const settle = ms => page.waitForTimeout(ms);
  // Fixed 1280×720 viewport, matching the coordinates of the stock SDL widgets.
  await settle(1200);
  await page.mouse.click(1105, 180); // Campaigns
  await settle(1200);
  await page.mouse.click(280, 300); // The South Guard
  await settle(300);
  await page.mouse.click(935, 683); // Play
  await settle(1800);
  await page.mouse.click(1200, 690); // Skip introductory story
  const saved = '/userdata/saves/first-campaign-turn.gz';
  const deadline = Date.now() + 90000;
  let found = false;
  while (Date.now() < deadline) {
    found = await page.evaluate(path => window.campaignFS?.analyzePath(path).exists ?? false, saved);
    if (found) break;
    await page.keyboard.press('Enter');
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (!found) {
    await page.screenshot({path: fileURLToPath(new URL('./campaign-last.png', import.meta.url))});
    console.log('Browser saves', await page.evaluate(() => window.campaignFS?.readdir('/userdata/saves')));
  }
  assert.ok(found, 'The stock campaign did not produce its first playable turn save');
  const bytes = await page.evaluate(path => Array.from(campaignFS.readFile(path)), saved);
  const wml = gunzipSync(Buffer.from(bytes)).toString('utf8');
  for (const token of ['The_South_Guard', '01_Born_to_the_Banner', '[snapshot]', '[unit]']) assert.ok(wml.includes(token), token);
  const report = {browser: browser.version(), campaign: 'The_South_Guard', scenario: '01_Born_to_the_Banner', turn: 1, saveBytes: bytes.length};
  await writeFile(new URL('../compat/evidence/browser-campaign.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
  await page.screenshot({path: fileURLToPath(new URL('../compat/evidence/browser-campaign.png', import.meta.url))});
  console.log(JSON.stringify(report));
} finally {
  await browser.close();
}
