#!/usr/bin/env python3
"""Prepare and activate a verified development browser release separately from stable."""
import argparse
import fcntl
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
spec = spec_from_file_location('stable_update', HERE / 'stable-update.py')
updater = module_from_spec(spec)
spec.loader.exec_module(updater)


def prepare(root, archive, digest):
    match = re.fullmatch(r'wesnoth-web-(1\.19\.\d+)-([0-9a-f]{12})\.tar\.gz', archive.name)
    if not match or not re.fullmatch(r'[0-9a-f]{64}', digest):
        raise ValueError('Expected a 1.19 release archive and its trusted SHA-256')
    version, revision = match.groups()
    for folder in ('releases', 'entries', 'builds'):
        (root / folder).mkdir(parents=True, exist_ok=True)
    item = {'archive': archive.name, 'sha256': digest}
    release = updater.stage(item, releases=root / 'releases', archive=archive, variant='development')
    site = release / 'site'
    updater.prepare_compressed_assets(release)
    prefix = 'development-build-' + revision
    assets = root / 'builds' / prefix
    if not assets.is_symlink():
        assets.symlink_to(site, target_is_directory=True)
    if assets.resolve() != site:
        raise ValueError('Pinned development assets already point to another release')
    entry = root / 'entries' / release.name
    if not entry.exists():
        with tempfile.TemporaryDirectory(dir=entry.parent) as temporary:
            staging = Path(temporary)
            shell = (site / 'index.html').read_bytes()
            head = b'<head>'
            if shell.count(head) != 1 or b'<base ' in shell:
                raise ValueError('Expected an unmodified browser shell')
            base = head + f'<base href="/{prefix}/">'.encode()
            (staging / 'index.html').write_bytes(shell.replace(head, base, 1))
            (staging / 'release.json').write_text(json.dumps({'gameVersion': version}) + '\n')
            subprocess.run(['tar', '-cf', staging / 'source-and-licenses.tar',
                            '-C', release, 'source', 'licenses', 'build'], check=True)
            staging.chmod(0o755)
            staging.rename(entry)
    return entry


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    parser.add_argument('sha256')
    parser.add_argument('--root', type=Path, default=Path('/opt/wesnoth/development'))
    parser.add_argument('--activate', action='store_true')
    args = parser.parse_args()
    root = args.root.resolve()
    root.mkdir(parents=True, exist_ok=True)
    with (root / '.publish.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        entry = prepare(root, args.archive.resolve(strict=True), args.sha256)
        if args.activate:
            with tempfile.TemporaryDirectory(dir=root) as temporary:
                target = Path(temporary) / 'current'
                target.symlink_to(entry, target_is_directory=True)
                os.replace(target, root / 'current')
    print(entry)


if __name__ == '__main__':
    main()
