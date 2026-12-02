#!/usr/bin/env python3
"""Make a local acceptance entry point alongside a staged Emscripten game."""
import argparse
import base64
import gzip
import hashlib
import json
from pathlib import Path
import sys

from compare_state import HERE, SNAPSHOT, SIDE, UNIT, ATTACK, state


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('index', type=Path, help='The built index.html (left unchanged)')
    parser.add_argument('--timeout', type=int, default=300, help='Maximum seconds from navigation to result')
    parser.add_argument('--tools', type=Path, default=HERE.parents[1]/'data/tools', help='Upstream data/tools directory')
    args = parser.parse_args()
    if args.timeout < 1:
        parser.error('Timeout must be positive')
    sys.path.insert(0, str(args.tools))
    from wesnoth.wmlparser3 import Parser
    fixtures = HERE/'fixtures'
    checksums = {}
    for line in (fixtures/'SHA256SUMS').read_text().splitlines():
        digest, filename = line.split(maxsplit=1)
        checksums[filename] = digest
    for filename in ('isar-turn-18.gz', 'isar-replayed-linux.gz'):
        if hashlib.sha256((fixtures/filename).read_bytes()).hexdigest() != checksums[filename]:
            raise RuntimeError(f'Unexpected fixture checksum for {filename}')
    replay = (fixtures/'isar-turn-18.gz').read_bytes()
    recording, = Parser().parse_binary(gzip.decompress(replay)).get_all(tag='replay')
    expected = state(HERE/'fixtures/isar-replayed-linux.gz', Parser)
    config = dict(replay=base64.b64encode(replay).decode('ascii'), total=len(recording.get_all(tag='command')),
                  fields=dict(snapshot=SNAPSHOT, side=SIDE, unit=UNIT, attack=ATTACK), expected=expected,
                  observer=(HERE/'observe-replay.lua').read_text(), preferences=(HERE/'fixture-preferences').read_text(),
                  timeoutMs=args.timeout * 1000)
    shell = args.index.read_text()
    if 'window.wesnothPrepareAcceptance' not in shell or 'window.wesnothAcceptanceLog' not in shell:
        raise RuntimeError('The game shell must include the acceptance FS and log callbacks')
    marker = '</head>'
    if shell.count(marker) != 1:
        raise RuntimeError('Cannot locate the game page head')
    payload = json.dumps(config, ensure_ascii=True).replace('<', '\\u003c')
    script = (HERE/'browser-replay.js').read_text()
    destination = args.index.with_name('replay-acceptance.html')
    if args.index.resolve() == destination.resolve():
        raise ValueError('Supply the game index.html as input')
    destination.write_text(shell.replace(marker, f'<script>\n{script}\ninstallWesnothReplayTest({payload});\n</script>\n{marker}'))
    print(destination)


if __name__ == '__main__':
    main()
