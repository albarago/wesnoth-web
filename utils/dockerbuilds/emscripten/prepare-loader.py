#!/usr/bin/env python3
"""Start the stock preload cache and package reader before WebAssembly initialization."""
import json
from pathlib import Path
import sys


def prepare_loader(source):
    def replace_once(old, new):
        nonlocal source
        if source.count(old) != 1:
            raise ValueError('Unsupported Emscripten file packager output: ' + old[:80])
        source = source.replace(old, new, 1)

    # Keep the SDK's own cache key, metadata schema, chunking and FS mount. Move
    # only the cache/transfer work out of preRun, where it otherwise waits for Wasm.
    fs_start = source.index('    async function runWithFS(Module) {')
    cache_start = source.index('        var PACKAGE_UUID', fs_start)
    process_start = source.index('      async function processPackageData(', cache_start)
    fs_setup = source[fs_start:cache_start]
    cache_helpers = source[cache_start:process_start]
    replace_once(fs_setup + cache_helpers, cache_helpers + '''
      async function acquirePackage() {
        let db;
        try {
          db = await openDatabase();
          const metadata = await checkCachedPackage(db, PACKAGE_PATH + PACKAGE_NAME);
          if (metadata) {
            Module['wesnothPackageCache']?.(true);
            const data = await fetchCachedPackage(db, PACKAGE_PATH + PACKAGE_NAME, metadata);
            if (data.byteLength !== REMOTE_PACKAGE_SIZE) throw new Error('Incomplete cached game data');
            Module['preloadResults'][PACKAGE_NAME] = {fromCache: true};
            Module['wesnothPackageProgress']?.(data.byteLength, REMOTE_PACKAGE_SIZE);
            db.close();
            return data;
          }
        } catch (error) {
          console.warn('Game data cache unavailable:', error);
        }
        Module['wesnothPackageCache']?.(false);
        Module['preloadResults'][PACKAGE_NAME] = {fromCache: false};
        try {
          const data = await fetchRemotePackage(REMOTE_PACKAGE_NAME, REMOTE_PACKAGE_SIZE);
          if (db) {
            try { await cacheRemotePackage(db, PACKAGE_PATH + PACKAGE_NAME, data, {uuid: PACKAGE_UUID}); }
            catch (error) { console.warn('Could not cache game data:', error); }
          }
          return data;
        } finally { db?.close(); }
      }
      Module['preloadResults'] ??= {};
      const acquiring = acquirePackage();
      acquiring.catch(error => Module['wesnothLoadError']?.(error));
''' + fs_setup)
    replace_once('await fetch(packageName);', "await fetch(packageName, {signal: Module['wesnothPackageSignal']});")
    # Stock file_packager buffers every incoming chunk, then copies another full
    # archive into a contiguous array. Size is known even for compressed HTTP.
    a = source.index('        const chunks = [];')
    b = source.index('        return packageData.buffer;', a)
    replace_once(source[a:b], '''        Module['wesnothPackageEncoding']?.(response.headers.get('Content-Encoding'));
        const packageData = new Uint8Array(packageSize);
        const reader = response.body.getReader();
        let loaded = 0;
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          if (value.length > packageSize - loaded) throw new Error('Unexpected game data size');
          packageData.set(value, loaded);
          loaded += value.length;
          Module['wesnothPackageProgress']?.(loaded, packageSize);
        }
        if (loaded !== packageSize) throw new Error('Game data download was interrupted');
''')
    # Handle broken/incomplete cache chunks by falling back to the network once.
    replace_once('              var getRequest = packages.get(', '              const index = chunkId;\n              var getRequest = packages.get(')
    replace_once('                  chunks.push(event.target.result);', '                  chunks[index] = event.target.result;')
    a = source.index("      if (!Module['preloadResults'])", source.index('      async function processPackageData('))
    b = source.index("    if (Module['calledRun'])", a)
    replace_once(source[a:b], '''      try { await processPackageData(await acquiring); }
      catch (error) { Module['wesnothLoadError']?.(error); }
    }
''')
    return source


if __name__ == '__main__':
    out, template = map(Path, sys.argv[1:])
    loader = out / 'wesnoth.data.js'
    loader.write_text(prepare_loader(loader.read_text()))
    keys = ('wesnoth.data.js', 'wesnoth.js', 'wesnoth.wasm', 'wesnoth.data')
    sizes = {name: (out / name).stat().st_size for name in keys}
    token = '/* build:asset-sizes */ null'
    shell = template.read_text()
    if shell.count(token) != 1:
        raise ValueError('Missing asset-size substitution in browser shell')
    (out / 'index.html').write_text(shell.replace(token, json.dumps(sizes, separators=(',', ':'))))
