"""Build one independently downloadable set of GNU message catalogs per game locale."""
import base64
import gzip
import json
from pathlib import Path
import subprocess
import sys

source, output = map(Path, sys.argv[1:])
output.mkdir(parents=True, exist_ok=True)
domains = sorted(p for p in (source / 'po').glob('wesnoth*')
                 if p.name not in {'wesnoth-manpages', 'wesnoth-manual'} and p.is_dir())
for definition in sorted((source / 'data/languages').glob('*.cfg')):
    locale = definition.stem
    if locale == 'en_US':
        continue
    language, modifier, variant = locale.partition('@')
    short = language.split('_')[0] + modifier + variant
    catalogs = {}
    for code in sorted({locale, short}):
        for domain in domains:
            po = domain / (code + '.po')
            if po.is_file():
                mo = subprocess.check_output(['msgfmt', '-o', '-', str(po)])
                catalogs[f'{code}/LC_MESSAGES/{domain.name}.mo'] = base64.b64encode(mo).decode('ascii')
    if not catalogs:
        raise ValueError(f'No catalogs for {locale}')
    data = json.dumps(catalogs, separators=(',', ':')).encode()
    (output / (locale + '.pack')).write_bytes(gzip.compress(data, compresslevel=6, mtime=0))
