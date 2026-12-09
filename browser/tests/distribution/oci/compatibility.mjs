// The public protocol only increments daily counters. Reports are read locally on the VPS.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const browsers = new Set(['safari', 'edge', 'firefox', 'chrome', 'other']);
const systems = new Set(['macos', 'ios', 'windows', 'android', 'linux', 'chromeos', 'other']);
const events = new Set(['opt_in', 'menu_ready', 'clean_quit', 'unsupported_jspi', 'startup_failure', 'runtime_abort', 'wasm_trap', 'runtime_failure', 'save_failure']);
export const isRelease = value => /^wesnoth-web-\d+\.\d+\.\d+-[a-f0-9]{12}$/.test(value);

export function makeRecorder(file) {
  let db, increment, lastDay, minute = -1, remaining = 0;
  return {
    tab(headers, release) {
      const ua = headers['user-agent'];
      if (!ua || headers.dnt === '1' || headers['sec-gpc'] === '1' || /Headless|bot\b|crawler|spider|curl\/|Playwright/i.test(ua)) return;
      const family = /(?:Edg|EdgiOS|EdgA)\//.test(ua) ? 'edge' : /Firefox\/|FxiOS\//.test(ua) ? 'firefox'
        : /OPR\/|SamsungBrowser\//.test(ua) ? 'other' : /Chrome\/|CriOS\//.test(ua) ? 'chrome'
        : /Version\/.+Safari\//.test(ua) ? 'safari' : 'other';
      const system = /iPad|iPhone|iPod/.test(ua) ? 'ios' : /Android/.test(ua) ? 'android'
        : /CrOS/.test(ua) ? 'chromeos' : /Windows NT/.test(ua) ? 'windows'
        : /Macintosh/.test(ua) ? 'macos_or_ipados' : /Linux/.test(ua) ? 'linux' : 'other';
      return this.increment(release, family, 'unknown', system, 'unknown', 'tab_connection');
    },
    record(headers, release) {
      const browser = headers['x-wesnoth-browser'], system = headers['x-wesnoth-system'];
      const major = headers['x-wesnoth-major'], chip = headers['x-wesnoth-chip'];
      const event = headers['x-wesnoth-event'];
      if (!isRelease(release) || headers['x-wesnoth-build'] !== release) return 409;
      if (!browsers.has(browser) || !systems.has(system) || !events.has(event) || !/^(?:unknown|[1-9]\d{0,2})$/.test(major)
          || !(chip === 'unknown' || (system === 'macos' && chip === 'apple-silicon-self-reported'))) return 400;
      return this.increment(release, browser, major, system, chip, event);
    },
    increment(release, browser, major, system, chip, event) {
      if (!isRelease(release)) return 409;
      const time = new Date();
      const bucket = Math.floor(time.getTime() / 60000);
      if (minute !== bucket) { minute = bucket; remaining = 600; }
      if (remaining === 0) return 429;
      remaining--;
      const day = time.toISOString().slice(0, 10);
      try {
        if (!db) {
          const { DatabaseSync } = require('node:sqlite');
          db = new DatabaseSync(file);
          db.exec(`CREATE TABLE IF NOT EXISTS counts (day TEXT, build TEXT, browser TEXT, major TEXT, system TEXT, chip TEXT, event TEXT,
            n INTEGER NOT NULL, PRIMARY KEY(day,build,browser,major,system,chip,event)) WITHOUT ROWID`);
          increment = db.prepare('INSERT INTO counts VALUES (?,?,?,?,?,?,?,1) ON CONFLICT DO UPDATE SET n=n+1');
        }
        if (day !== lastDay) {
          db.prepare('DELETE FROM counts WHERE day < ?').run(new Date(time.getTime() - 89 * 86400000).toISOString().slice(0, 10));
          lastDay = day;
        }
        increment.run(day, release, browser, major, system, chip, event);
        return 204;
      } catch {
        db?.close(); db = undefined;
        return 503;
      }
    },
    close() { db?.close(); },
  };
}
