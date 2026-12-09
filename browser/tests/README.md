# Browser test suite

Start with the [recorded results](../verification/README.md) for the build, browser, fixture and outcome of each run. The original desktop replay and relay tests are in [the build guide](../BUILD.md).

## Setup

From the repository root, install Node 22 or later, Python 3.11 or later and the browser test dependencies. Tests that identify the drawn SDL controls by OCR also need macOS and the Swift command-line tools for Apple Vision. Playwright engines emulate devices and viewport changes on the host.

```sh
npm --prefix browser/relay ci --ignore-scripts
node browser/relay/node_modules/playwright-core/cli.js install chromium firefox webkit
```

The default site is `.web-build/site` after `./browser/build.sh`. To use an extracted release, copy its `build/build-manifest.json` into its `site/` directory and set `WESNOTH_QA_SITE` to that directory. Use a writable test copy. The advanced preference tests additionally need three site-file hashes and an expected commit. For an extracted archive, generate those hashes from within `site/` with `shasum -a 256 index.html wesnoth.js wesnoth.wasm > SHA256SUMS`, after verifying the archive.

## Startup, display and recovery

```sh
node browser/tests/compat/test-loader-recovery.mjs --pinned
node browser/tests/compat/test-loader-recovery.mjs --webkit
node browser/tests/compat/test-resolution.mjs --retina
node browser/tests/compat/test-resolution.mjs --phone --retina
node browser/tests/compat/test-resolution.mjs --fullscreen-denied
node browser/tests/compat/test-touch-editor.mjs
node browser/tests/compat/test-touch-editor.mjs --chromium
node browser/tests/compat/test-lobby-rebuild.mjs "$WESNOTH_QA_SITE" /tmp/wesnoth-lobby-test
node browser/tests/compat/test-crash-recovery.mjs
node browser/tests/preview/test-title-loader.mjs --profile=desktop
```

The lobby fixture simulates a stock protocol game deletion locally. Use `--baseline` with the original `ca293f75` build to assert the old crash. The loader fixture simulates a temporarily hidden tab, truncated data and an HTTP 503. Use `--pinned` for the Brotli-to-identity resume case and omit it for the identity-to-identity case. Both run in Chromium by default and accept `--webkit`.

## Gameplay, saves, Preferences and rendering engines

Run the preview separately for scripts that connect to port 8040. Use `.web-build/site` if `WESNOTH_QA_SITE` is unset.

```sh
python3 browser/serve.py --site "${WESNOTH_QA_SITE:-.web-build/site}"
```

```sh
node browser/tests/preview/test-campaign.mjs
node browser/tests/preview/test-saves.mjs
node browser/tests/compat/test-browser-storage.mjs /tmp/wesnoth-storage.json
node browser/tests/compat/test-version-dialog.mjs --clipboard
node browser/tests/compat/test-responsive-engines.mjs webkit phone
node browser/tests/compat/test-responsive-engines.mjs firefox desktop
node browser/tests/compat/preferences-qa/widget-actions.mjs desktop
node browser/tests/compat/preferences-qa/widget-actions.mjs phone-landscape
node browser/tests/compat/preferences-qa/widget-actions.mjs phone-portrait
node browser/tests/compat/preferences-qa/final-capabilities.mjs phone-landscape
node browser/tests/compat/preferences-qa/final-nested.mjs desktop
node browser/tests/compat/preferences-qa/font-roundtrip.mjs
node browser/tests/compat/preferences-qa/hotkeys-focused.mjs phone-landscape
node browser/tests/compat/preferences-qa/friends-edge.mjs phone-portrait
node browser/tests/compat/preferences-qa/tutorial-touch.mjs phone-landscape
node browser/tests/compat/preferences-qa/live-game-preferences.mjs desktop
QA_EXPECT_COMMIT=2100d6ba node browser/tests/compat/preferences-qa/advanced-logging.mjs desktop
QA_EXPECT_COMMIT=2100d6ba node browser/tests/compat/preferences-qa/advanced-orbs.mjs phone-landscape
```

The storage upgrade control reads its legacy shell from Git history. Fetch commit `6c6e901c001e` if working from a shallow clone. The Preferences runners accept the device names shown above, with `desktop` and `phone-landscape` covering both of the advanced dialogs.

To check online saves, start a disposable stock Wesnoth 1.18.8 server on loopback and pass its port to the WebKit test. It creates a two-player match, rejects one save write, then retries, closes the tabs and rehosts the persisted save. Run with `--baseline` against `2100d6baddbe` to reproduce the false success message.

```sh
WESNOTH_TEST_STOCK_PORT=15000 node browser/tests/compat/test-multiplayer-saves.mjs
```

## Archive, replay and performance

```sh
python3 browser/tests/compat/test-parity-mutations.py
node browser/replay/run.mjs "$WESNOTH_QA_SITE" chromium
node browser/tests/distribution/test-site.mjs /path/to/wesnoth-web-1.18.8-2100d6baddbe.tar.gz
node browser/tests/preview/bench-load.mjs --smoke
node browser/tests/preview/bench-load.mjs
node browser/tests/preview/bench-return.mjs
python3 browser/tests/preview/bench-summary.py
```

Run `bench-return.mjs` after at least one full pair from `bench-load.mjs`. The paired runs use Chromium CDP at 25 Mbps and 50 ms latency. For the optional music replay, prepare the replay page with `python3 browser/replay/prepare_browser_replay.py "$WESNOTH_QA_SITE/index.html"`, then run `node browser/tests/preview/bench-music-replay.mjs "$WESNOTH_QA_SITE"` on the original lazy-music test bundle. Generated screenshots, logs and local results stay in ignored test directories. The suite uses temporary or disposable browser profiles.

## Add-on and multiplayer routing controls

These tests exercise version negotiation, TLS routing, WML validation, add-on HTTP framing and cache behavior using local fixtures.

```sh
node --test browser/tests/distribution/oci/acceptance/{series-routes,addon-download}.test.mjs
```

The Secret Wars gameplay fixture requires the official `Secret_Wars` 1.18 add-on installed in a local directory and a desktop Wesnoth 1.18 executable. The fixture runs in a disposable user-data directory.

```sh
WESNOTH=/path/to/wesnoth sh browser/tests/secret-wars/test-gameplay.sh /path/to/Secret_Wars
```

## Version chooser and development saves

Run the local tests against extracted, matching editions. The multi-player test needs an isolated stock server for the selected edition. The final command exercises both downloads against the specified hosted site.

```sh
node browser/tests/distribution/test-launcher.mjs
node browser/tests/distribution/test-edition-storage.mjs /path/to/stable/site /path/to/development/site
node browser/tests/compat/test-development-save-backup.mjs /path/to/development/site
WESNOTH_QA_SITE=/path/to/development/site WESNOTH_TEST_STOCK_PORT=15019 node browser/tests/compat/test-multiplayer-saves.mjs --development
WESNOTH_QA_SITE=/path/to/stable/site node --test browser/tests/distribution/oci/acceptance/*.test.mjs
python3 -m unittest discover -s browser/tests/distribution/oci/acceptance -p 'test_*.py'
python3 -m unittest discover -s browser/tests/distribution/oci/upstream-producer -p 'test_*.py'
node browser/tests/distribution/test-live-editions.mjs https://wesnoth.monterrosa-audio.com
```

The optional hosted protocol checks are `official-route.mjs` and `players.mjs - 2 --pairs` under `browser/tests/distribution/oci/acceptance`. Both accept `--development`. The pair test creates and closes a password-protected room under temporary guest names.
