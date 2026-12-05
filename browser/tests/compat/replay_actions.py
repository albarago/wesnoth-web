#!/usr/bin/env python3
"""Compare stock game rules, synchronized replay actions and independent checkups."""
import argparse
from collections import Counter
from dataclasses import dataclass
import gzip
import hashlib
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent

SYNCHRONIZED = {'start', 'init_side', 'end_turn', 'move', 'attack', 'recruit', 'recall', 'disband',
                'choose', 'random_seed', 'fire_event', 'lua_ai', 'custom_command', 'auto_shroud', 'update_shroud'}
PRESENTATION = {'speak', 'label', 'clear_labels'}
RULES = ('experience_modifier', 'mp_era', 'mp_scenario', 'mp_num_turns', 'mp_use_map_settings',
         'mp_village_gold', 'mp_village_support', 'mp_fog', 'mp_shroud', 'mp_random_start_time', 'shuffle_sides')
START = ('id', 'map_data', 'turns', 'experience_modifier', 'random_seed', 'random_calls', 'current_time')


def fields(node, keys):
    return {key: node.get_text_val(key) for key in keys if node.get_text_val(key) is not None}


def canonical(tag):
    attrs = sorted((a.get_name(), a.get_text()) for a in tag.get_all(att=''))
    return [tag.get_name(), attrs, [canonical(c) for c in tag.get_all(tag='')]]


@dataclass
class Recording:
    rules: dict
    actions: list
    command_metadata: list
    checkups: list
    counts: Counter


def recording(path, parser, scenario_id='multiplayer_Isars_Cross'):
    with gzip.open(path, 'rb') as stream:
        root = parser().parse_binary(stream.read())
    scenario, = root.get_all(tag='multiplayer')
    if (root.get_text_val('version'), scenario.get_text_val('mp_scenario'), root.get_text_val('era_id')) != (
            '1.18.8', scenario_id, 'era_default'):
        raise ValueError(f'Expected stock 1.18.8 replay on default-era {scenario_id}')
    replay_start, = root.get_all(tag='replay_start')
    rules = {'multiplayer': fields(scenario, RULES), 'start': fields(replay_start, START)}
    result = Recording(rules, [], [], [], Counter())
    replay, = root.get_all(tag='replay')
    for cmd in replay.get_all(tag='command'):
        children = cmd.get_all(tag='')
        names = [child.get_name() for child in children]
        action_names = [name for name in names if name in SYNCHRONIZED]
        metadata = fields(cmd, ('from_side', 'dependent', 'undo'))
        if action_names:
            result.counts.update(action_names)
            result.actions.append([canonical(child) for child in children])
            result.command_metadata.append(metadata)
        elif names == ['mp_checkup']:
            result.checkups.append((len(result.actions), metadata, canonical(children[0])))
        elif set(names) - PRESENTATION:
            raise ValueError(f'Unclassified replay command {names}')
    if any(result.counts[k] == 0 for k in ('move', 'attack', 'recruit', 'end_turn')):
        raise ValueError('Incomplete replay')
    return result


def compare(stock, peer):
    for name in ('rules', 'actions', 'command_metadata'):
        if getattr(stock, name) != getattr(peer, name):
            raise ValueError(f'Recordings differ in {name}')
    common = min(len(stock.checkups), len(peer.checkups))
    if stock.checkups[:common] != peer.checkups[:common]:
        raise ValueError('A standalone multiplayer checkup differs within the shared sequence')
    tail = (stock.checkups if len(stock.checkups) > common else peer.checkups)[common:]
    # The explicit game-ended callbacks may save on either side of a final counter packet.
    # Report it separately. Never drop an interior, combat-result or nonterminal checkup.
    if tail:
        pos, _, payload = tail[0]
        if (len(tail) != 1 or pos != len(stock.actions) or payload[2] or
                {key for key, _ in payload[1]} != {'next_unit_id', 'random_calls'}):
            raise ValueError('Different standalone checkup counts outside the final counter packet')
    digest = hashlib.sha256(json.dumps(stock.actions, ensure_ascii=True, separators=(',', ':')).encode()).hexdigest()
    return dict(commands=len(stock.actions), attacks=stock.counts['attack'], moves=stock.counts['move'],
                recruits=stock.counts['recruit'], sha256=digest, matchedStandaloneCheckups=common,
                standaloneCheckupsIdentical=not tail,
                unmatchedFinalCounter={'recording': 'first' if len(stock.checkups) > common else 'second',
                                       'values': dict(tail[0][2][1])} if tail else None)


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('host', type=Path)
    cli.add_argument('peer', type=Path)
    cli.add_argument('--scenario', default='multiplayer_Isars_Cross', help='Expected stock scenario ID for both recordings')
    cli.add_argument('--tools', type=Path, default=HERE.parents[2] / 'data/tools')
    args = cli.parse_args()
    sys.path.insert(0, str(args.tools))
    from wesnoth.wmlparser3 import Parser
    try:
        print(json.dumps(compare(recording(args.host, Parser, args.scenario), recording(args.peer, Parser, args.scenario))))
    except ValueError as error:
        sys.exit(str(error))
