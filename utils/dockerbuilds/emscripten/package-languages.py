"""Build one independently downloadable set of GNU message catalogs per game locale."""
import base64
import gettext
import gzip
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile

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
    # Boost selects one catalog per domain. Fill gaps in regional catalogs
    # with translated entries from the parent, preserving regional overrides.
    fallbacks = list(dict.fromkeys((locale, short, language.split('_')[0])))
    for domain in domains:
        sources = [domain / (code + '.po') for code in fallbacks if (domain / (code + '.po')).is_file()]
        if not sources:
            continue
        if len(sources) == 1:
            mo = subprocess.check_output(['msgfmt', '-o', '-', str(sources[0])])
        else:
            with tempfile.TemporaryDirectory() as temp:
                translated = []
                for path in sources:
                    part = Path(temp) / path.name
                    subprocess.run(['msgattrib', '--translated', '--no-fuzzy', '--no-obsolete', '--force-po',
                                    '-o', str(part), str(path)], check=True)
                    translated.append(str(part))
                merged = subprocess.check_output(['msgcat', '--use-first', '--to-code=UTF-8', *translated])
                mo = subprocess.run(['msgfmt', '-o', '-', '-'], input=merged, stdout=subprocess.PIPE, check=True).stdout
        if not mo:  # msgfmt emits no bytes for some entirely untranslated domains.
            continue
        gettext.GNUTranslations(io.BytesIO(mo))  # Validate the header and plural expression.
        catalogs[f'{locale}/LC_MESSAGES/{domain.name}.mo'] = base64.b64encode(mo).decode('ascii')
    if not catalogs:
        raise ValueError(f'No catalogs for {locale}')
    data = json.dumps(catalogs, separators=(',', ':')).encode()
    (output / (locale + '.pack')).write_bytes(gzip.compress(data, compresslevel=6, mtime=0))
