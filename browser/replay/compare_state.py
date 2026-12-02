#!/usr/bin/env python3
"""Compare the browser/native checkpoint using the upstream Wesnoth WML parser."""

import argparse
import gzip
import hashlib
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
SNAPSHOT = ('id', 'turn_at', 'turns', 'current_time', 'playing_team', 'next_player_number',
            'next_underlying_unit_id', 'random_calls', 'random_seed', 'experience_modifier')
SIDE = ('side', 'gold', 'team_name', 'faction', 'income', 'village_gold', 'village_support')
UNIT = ('id', 'underlying_id', 'side', 'type', 'x', 'y', 'hitpoints', 'experience', 'moves',
        'attacks_left', 'canrecruit', 'level', 'advances_to', 'max_hitpoints', 'max_moves',
        'max_experience', 'alignment', 'gender', 'variation')
ATTACK = ('name', 'type', 'range', 'damage', 'number', 'accuracy', 'parry', 'movement_used', 'attacks_used')


def state(path, parser):
    with gzip.open(path, 'rb') as f:
        root = parser().parse_binary(f.read())
    snapshot, = root.get_all(tag='snapshot')

    def fields(tag, names):
        return {key: tag.get_text_val(key) for key in names if tag.get_text_val(key) is not None}

    result = {'version': root.get_text_val('version'), **fields(snapshot, SNAPSHOT), 'sides': []}
    result['advancements'] = []
    for stats in root.get_all(tag='statistics'):
        for scenario in stats.get_all(tag='scenario'):
            by_side = []
            for team in scenario.get_all(tag='team'):
                by_side.append({a.get_name(): a.get_text() for advances in team.get_all(tag='advances')
                                for a in advances.get_all(att='')})
            result['advancements'].append(by_side)
    for side in sorted(snapshot.get_all(tag='side'), key=lambda side: int(side.get_text_val('side'))):
        units = []
        for unit in sorted(side.get_all(tag='unit'), key=lambda unit: int(unit.get_text_val('underlying_id'))):
            statuses = {attr.get_name(): attr.get_text() for tag in unit.get_all(tag='status')
                        for attr in tag.get_all(att='')}
            traits = sorted(trait.get_text_val('id') for mods in unit.get_all(tag='modifications')
                            for trait in mods.get_all(tag='trait'))
            attacks = [fields(attack, ATTACK) for attack in unit.get_all(tag='attack')]
            units.append({**fields(unit, UNIT), 'status': statuses, 'traits': traits, 'attacks': attacks})
        villages = sorted((int(tag.get_text_val('x')), int(tag.get_text_val('y')))
                          for tag in side.get_all(tag='village'))
        result['sides'].append({**fields(side, SIDE), 'villages': villages, 'units': units})
    return result


def fingerprint(value):
    text = json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True)
    return hashlib.sha256(text.encode()).hexdigest()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('candidate', type=Path)
    parser.add_argument('--reference', type=Path, default=HERE/'fixtures/isar-replayed-linux.gz')
    parser.add_argument('--tools', type=Path, default=HERE.parents[1]/'data/tools', help='Upstream data/tools directory')
    args = parser.parse_args()
    sys.path.insert(0, str(args.tools))
    from wesnoth.wmlparser3 import Parser
    reference = state(args.reference, Parser)
    candidate = state(args.candidate, Parser)
    if reference != candidate:
        print('State differs', file=sys.stderr)
        import difflib
        for line in difflib.unified_diff(json.dumps(reference, indent=2).splitlines(), json.dumps(candidate, indent=2).splitlines(), fromfile='native', tofile='candidate', lineterm=''):
            print(line, file=sys.stderr)
        sys.exit(1)
    print(f'PASS state {fingerprint(candidate)} at turn {candidate["turn_at"]}')
