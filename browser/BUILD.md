# Building Wesnoth for a browser

The game source for the hosted 1.18.8 build is tagged `web-1.18.8-ffc9c24c8830`. The `browser-1.18.8` branch adds the build wrapper, local relay and replay test to that source. Start from the branch to get all three.

## Build and open the game

You’ll need Git, Docker with Linux containers, and Python 3. Allow Docker at least 4 GiB of memory and around 20 GiB of free disk for the SDK, dependencies and build cache. The release builder uses Linux ARM64. The first build downloads and compiles the third-party libraries. The wrapper keeps those libraries in a named Docker volume for later builds.

```sh
git clone --depth 1 --branch browser-1.18.8 --recurse-submodules --shallow-submodules https://github.com/albarago/wesnoth-web.git
cd wesnoth-web
./browser/build.sh
python3 browser/serve.py --site .web-build/site
```

Open `http://127.0.0.1:8040/` and choose **Campaigns**. The build produces `index.html`, the Wasm module, its JavaScript and data files, and the `music/` and `languages/` directories. The preview serves them with the browser isolation headers. Single-player runs without the relay.

The Dockerfile pins the Emscripten SDK used for this release. The game’s build script pins the vcpkg checkout and reads the browser dependency manifest. FFmpeg encodes the original soundtrack as Opus, and GNU gettext compiles the translation catalogs. [Game build script](../utils/dockerbuilds/emscripten/build-web.sh) · [Browser dependencies](../utils/dockerbuilds/emscripten/vcpkg.json)

## Replay a desktop game

This checks more than the title screen. Chromium plays a saved Isar’s Cross match, reaches turn 18, and compares the resulting units, sides and map state with a stock desktop save. You’ll need Node 22 or newer and Python 3. Use a writable local copy of the built site. The runner places a separate test page beside `index.html`.

```sh
npm --prefix browser/relay ci --ignore-scripts
node browser/relay/node_modules/playwright-core/cli.js install chromium
node browser/replay/run.mjs .web-build/site chromium
```

A passing run prints `623` actions, turn `18`, and an empty `errors` list. You can also pass `firefox` or `webkit` to both the install command and the runner. On Linux, use `install --with-deps chromium` if this is the first Playwright installation. To check a downloaded release, pass its extracted `site/` directory in place of `.web-build/site`.

## Play a private match locally

With the game preview on port 8040, start the stock server and the relay in separate terminals. The relay uses Node 22 or newer. Both listen on loopback for this example.

```sh
docker build -t wesnothd-local:1.18.8 browser/server
docker run --rm -p 127.0.0.1:15000:15000 wesnothd-local:1.18.8 --port 15000
```

```sh
npm --prefix browser/relay ci --ignore-scripts
npm --prefix browser/relay start
```

In the browser, choose **Multiplayer → Connect to Server** and enter `127.0.0.1`. A desktop copy of Wesnoth 1.18.8 on the same machine can join that server too. The example relay accepts the preview origin on port 8040 and forwards to the stock server on port 15000. [Relay configuration](relay/example.json)

To run the relay and TLS checks, use `npm --prefix browser/relay test`. They require a C++17 compiler, OpenSSL headers and the `openssl` command. On macOS the transport test looks up OpenSSL with Homebrew. Two additional integration cases run when their stock test servers are configured.

## Verify the self-host archive

Download the `.tar.gz` and its `.sha256` file into the same directory. The verifier checks the contents against the manifest and reconstructs the Git trees, including the three embedded submodule revisions. It needs Python 3.11 or newer and temporary space for the compressed source.

```sh
python3 browser/verify-archive.py /path/to/wesnoth-web-1.18.8-ffc9c24c8830.tar.gz
```
