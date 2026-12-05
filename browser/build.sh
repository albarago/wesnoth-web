#!/usr/bin/env bash
# Build from this checkout. Keep dependency and compiler caches on a Linux filesystem.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
out="$root/.web-build/site"
image=wesnoth-web-builder:emsdk-5.0.7
cache=${WESNOTH_WEB_VOLUME:-wesnoth-web-1-18-cache}
for module in src/modules/lua/lua.h src/modules/mariadbpp/CMakeLists.txt src/modules/mariadbpp/external/cmake-modules/.git; do
    if [[ ! -e "$root/$module" ]]; then
        echo 'Initialize dependencies with git submodule update --init --recursive --depth 1.' >&2
        exit 1
    fi
done
mkdir -p "$out"
docker build -t "$image" "$root/utils/dockerbuilds/emscripten"
docker run --rm --cpus=6 --memory=4g --memory-swap=5g \
    -v "$root:/wesnoth:ro" -v "$out:/output" -v "$cache:/work" \
    -e WESNOTH_BUILD_DIR=/work/ninja -e WESNOTH_OUTPUT_DIR=/output \
    -e WESNOTH_VCPKG_ROOT=/work/vcpkg -e WESNOTH_VCPKG_INSTALL_ROOT=/work/installed \
    -e WESNOTH_VCPKG_BINARY_CACHE=/work/package-cache -e CCACHE_DIR=/work/ccache \
    -e WESNOTH_STRIP_PTHREAD_PKG_CONFIG=1 -e VCPKG_FORCE_SYSTEM_BINARIES=1 \
    -e WESNOTH_CMAKE_BUILD_TYPE=Release -e WESNOTH_OPUS_MUSIC=1 \
    -e WESNOTH_PARALLEL_JOBS=2 -e CMAKE_BUILD_PARALLEL_LEVEL=2 -e VCPKG_MAX_CONCURRENCY=2 \
    -e MAKEFLAGS=-j2 -e BINARYEN_CORES=2 -e EMCC_CORES=2 -e CARGO_BUILD_JOBS=2 \
    "$image"
python3 - "$out" "$(git -C "$root" rev-parse HEAD)" <<'PYTHON'
import hashlib
import json
from pathlib import Path
import sys

site = Path(sys.argv[1])
(site / 'build-manifest.json').write_text(json.dumps({'source_commit': sys.argv[2]}) + '\n')
names = ('index.html', 'wesnoth.js', 'wesnoth.wasm')
with (site / 'SHA256SUMS').open('w') as checksums:
    for name in names:
        with (site / name).open('rb') as asset:
            checksums.write(f"{hashlib.file_digest(asset, 'sha256').hexdigest()}  {name}\n")
PYTHON
printf 'Built %s\n' "$out"
