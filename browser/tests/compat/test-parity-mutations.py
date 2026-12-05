#!/usr/bin/env python3
"""Test verifier sensitivity on temporary copies of a finished stock Isar match."""
import gzip
import json
from pathlib import Path
import re
import tempfile

from replay_actions import HERE, compare, recording
import sys

sys.path.insert(0, str(HERE.parents[2] / 'data/tools'))
sys.path.insert(0, str(HERE.parents[1] / 'replay'))
from compare_state import state
from wesnoth.wmlparser3 import Parser

MATCH = HERE / 'fixtures/mixed-final-board'


def change(text, section, pattern, replacement):
    before, after = text.split(f'\n[{section}]', 1)
    updated, count = re.subn(pattern, replacement, after, count=1)
    assert count == 1 and updated != after, pattern
    return before + f'\n[{section}]' + updated


def run():
    board = state(MATCH/'native-state.gz', Parser)
    assert board == state(MATCH/'browser-state.gz', Parser)
    source = gzip.decompress((MATCH/'browser-state.gz').read_bytes()).decode()
    original = recording(MATCH/'browser-replay.gz', Parser)
    replay = gzip.decompress((MATCH/'browser-replay.gz').read_bytes()).decode()
    results = {}
    with tempfile.TemporaryDirectory() as directory:
        candidate = Path(directory)/'mutated.gz'
        board_tests = {
            'unit maximum HP': (r'(?m)^\t\t\tmax_hitpoints=\d+', '\t\t\tmax_hitpoints=999'),
            'extra per-unit attack': (r'(?m)^\t\t\[/unit\]', '\t\t\t[attack]\n\t\t\t\tdamage=99\n\t\t\t\tnumber=9\n\t\t\t[/attack]\n\t\t[/unit]'),
        }
        for name, (pattern, replacement) in board_tests.items():
            candidate.write_bytes(gzip.compress(change(source, 'snapshot', pattern, replacement).encode()))
            assert board != state(candidate, Parser), f'Missed mutation in {name}'
            results[name] = 'detected in independently exported final state'
        replay_tests = {
            'multiplayer experience setting': ('multiplayer', r'(?m)^\texperience_modifier=\d+', '\texperience_modifier=999'),
            'player side on a movement command': ('replay', r'from_side=1(\n\s*sent=yes\n\s*\[move\])', r'from_side=4\1'),
            'independent movement checkup': ('replay', r'(?m)^\t\t\tfinal_hex_x=\d+', '\t\t\tfinal_hex_x=999'),
            'missing interior checkup': ('replay', r'(?m)^\t\[command\]\n(?:\t\t[^\[\n]+\n)*\t\t\[mp_checkup\]\n(?:\t\t\t[^\n]+\n)+\t\t\[/mp_checkup\]\n\t\[/command\]\n', ''),
        }
        for name, (section, pattern, replacement) in replay_tests.items():
            candidate.write_bytes(gzip.compress(change(replay, section, pattern, replacement).encode()))
            try:
                compare(original, recording(candidate, Parser))
            except ValueError as exc:
                results[name] = str(exc)
            else:
                raise AssertionError(f'Missed mutation in {name}')
    print(json.dumps({'mutationsDetected': len(results), 'tests': results}, indent=2))


if __name__ == '__main__':
    run()
