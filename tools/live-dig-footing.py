#!/usr/bin/env python3
"""Exercise the real dig task over an eight-block shaft, on a disposable loopback testserver.

python3 tools/live-dig-footing.py --world World-fb4-support --out /tmp/footing.json
Requires this checkout's tools/local.env with explicit test ports. Rebuilds the fixture at
(1920,192..202,83) in the named test world. RCON only prepares the world/player; excavation
and movement use the body, and the verdict comes from world.block, bot.status and task.list.
"""
import argparse
import base64
import gzip
import json
from pathlib import Path
import time

import nbt
from bridge import Bridge
from livetest import SERVER, TOKEN_FILE, Body, server_settings, test_port, wait_for


BOT = 'FootingQA'
X, Y, Z = 1920, 200, 83
TARGET = {'x': X, 'y': Y, 'z': Z}
AIR, DIRT, STONE = ['minecraft:' + b for b in ('air', 'dirt', 'stone')]
STAY = {'dig': False, 'climb': False}


def sandbox(world):
    props, cfg = server_settings()
    if (props.get('server-ip') != '127.0.0.1' or props.get('level-name') != world
            or world not in ('World-fb4', 'World-fb4-support')
            or (SERVER / world).resolve().parent != SERVER.resolve() or not (SERVER / world).is_dir()
            or int(props['server-port']) != test_port('GAME') or int(props['rcon.port']) != test_port('RCON')
            or cfg.get('bridgeHost') != '127.0.0.1' or cfg['bridgePort'] != test_port('BRIDGE')):
        raise SystemExit('Refusing: checkout does not describe the requested private fb4 test world / loopback ports')
    return Body(BOT, Bridge(test_port('BRIDGE'), TOKEN_FILE), test_port('RCON'))


def glass_schematic():
    """One vanilla glass cell for the real blueprint clear-then-place task (Schematica NBT)."""
    root = {**{axis: nbt.Short(1) for axis in ('Width', 'Height', 'Length')},
            'Blocks': nbt.ByteArray([20]), 'Data': nbt.ByteArray(1),
            'SchematicaMapping': {'minecraft:glass': nbt.Short(20)}}
    return base64.b64encode(gzip.compress(nbt.dumps(root, 'Schematic'))).decode()


def names(cell, example):
    return all(example.get(k) == v for k, v in cell.items())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--world', required=True)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    bot = sandbox(args.world)
    report = {}
    rc, call = bot.rc, bot.call
    def put(x, y, block):
        rc(f'setblock {x} {y} {Z} {block} 0 replace')
    def body():
        s = call('bot.status')
        return {key: s[key] for key in ('pos', 'onGround', 'inWater')}
    def block(x, y):
        return call('world.block', x=x, y=y, z=Z)['id']
    def settled(x, feet):
        b = body()
        return b if b['onGround'] and b['pos'] == dict(x=x, y=feet, z=Z+0.5) else None
    def teleport(x, feet):
        rc(f'tp {BOT} {x} {feet:.1f} {Z + 0.5}')
        if there := wait_for(lambda: settled(x, feet), 8, poll=0):
            return there
        raise AssertionError(f'fixture teleport did not settle at {(x, feet)}: {body()}')
    def dig(limit, *cells):
        return {'type': 'dig', 'blocks': list(cells or [TARGET]), **STAY, 'maxDrop': limit}
    def landed(spec, seconds=45, settle=.9, poll=.5):
        """Runs a task to its end; a finished dig can have put the body in mid-air, so what follows is read once it is down."""
        task = bot.run(spec, seconds, poll)
        time.sleep(settle)
        return task, task['result'], body()
    def skipped_for(result, limit):
        return any('maxDrop=' + str(limit) in s['reason'] and names(TARGET, s) for s in result.get('skippedExamples', []))
    def record(name, ok, shown, **facts):
        report[name] = dict(facts, ok=ok)
        print(f'{name}:', *shown, f'ok={ok}', flush=True)

    bot.ensure_online(x=X+.5, y=Y+1, z=Z+.5)
    call('task.cancel')
    rc('clear ' + BOT)
    try:
        # The seven air cells above the stone floor and the cap itself span an eight-block drop.
        put(X, Y-8, STONE)
        put(X-1, Y, AIR)
        put(X+1, Y, AIR)
        for y in range(Y-7, Y+1):
            put(X, y, AIR)
        # Do not mistake pre-existing terrain in a reused world for an isolated shaft or another usable ledge.
        empty = call('world.blocks', x1=X-4, x2=X+4, y1=Y-7, y2=Y+3, z1=Z-4, z2=Z+4)
        assert empty['unloaded'] == 0 and empty['runs'] == [0, 9 * 11 * 9], empty
        #             standing x, available side, block at Y-1, cap, initial feet Y, limit, expected
        cases = [
            ('isolated',       X+.5, False, AIR,   DIRT, Y+1, 3, 'keep'),
            ('walk_aside',     X+.5, True,  AIR,   DIRT, Y+1, 3, 'beside'),
            # Centre in air, but the trailing edge of the body still rests on the target. Walk back across
            # it to the +x ledge; the rounded -x air cell isn't an already-reached stance.
            ('overhanging',    X-.1, True,  AIR,   DIRT, Y+1, 3, 'beside'),
            ('already_beside', X+1.5, True, AIR,   DIRT, Y+1, 0, 'beside'),
            ('edge_supported', X+.9, True,  AIR,   DIRT, Y+1, 0, 'edge'),
            # Only the far half of this stair reaches the cap's height. Start in the stair's cell but with
            # the real body still supported solely by dirt; move onto its upper tread before digging.
            ('stair_edge',     X+1.05, 'minecraft:oak_stairs', AIR, DIRT, Y+1, 0, 'beside'),
            ('shallow',        X+.5, False, STONE, DIRT, Y+1, 1, 'down_one'),
            ('no_drop',        X+.5, False, STONE, DIRT, Y+1, 0, 'keep'),
            ('explicit_eight', X+.5, False, AIR,   DIRT, Y+1, 8, 'down_eight'),
            ('slab_cap',       X+.5, False, AIR, 'minecraft:wooden_slab', Y+.5, 3, 'keep'),
        ]
        for name, x, side, below, cap, feet, limit, expected in cases:
            ledge = side if isinstance(side, str) else STONE if side else AIR
            put(X+1, Y, ledge)
            put(X, Y-1, below)
            put(X, Y, cap)
            before = teleport(x, feet)
            column = {y: block(X, y) for y in range(Y-8, Y+1)}
            assert column == {y: STONE if y == Y-8 else below if y == Y-1 else cap if y == Y else AIR
                              for y in range(Y-8, Y+1)}, column
            side_before = block(X+1, Y)
            assert side_before == ledge, side_before
            task, r, after = landed(dig(limit), poll=.15)
            cap_after = block(X, Y)
            actual_y = after['pos']['y']
            ok = (task['state'] == 'done' and after['onGround']
                  and cap_after == (cap if expected == 'keep' else AIR)
                  and r['removed'] == (0 if expected == 'keep' else 1))
            if expected == 'keep':
                ok &= actual_y == feet and skipped_for(r, limit)
            elif expected == 'beside':
                ok &= actual_y == feet and int(after['pos']['x']) == X+1
            elif expected == 'edge':
                ok &= after['pos'] == before['pos']
            else:
                ok &= actual_y == feet - (1 if expected == 'down_one' else 8)
            record(name, ok, [f'{before["pos"]} -> {after["pos"]}, cap={cap_after}, {r},'],
                   before=before, column=column, side=side_before, task=task, after=after, capAfter=cap_after)
            if name == 'isolated':
                report[name]['arenaBeforeCaps'] = empty
        # The first instant break is legal (one block to land). Shears start on the second named
        # leaf before the body lands; it must not take away the only remaining floor mid-fall.
        put(X+1, Y, AIR)
        for level in [Y, Y-1]:
            rc(f'setblock {X} {level} {Z} minecraft:leaves 4 replace')
        rc(f'give {BOT} minecraft:shears')
        before = teleport(X+.5, Y+1)
        lower = {**TARGET, 'y': Y-1}
        task, r, after = landed(dig(3, TARGET, lower))
        caps = [block(X, y) for y in (Y, Y-1)]
        ok = (task['state'] == 'done' and r['removed'] == 1 and caps == [AIR, 'minecraft:leaves']
              and any(names(lower, s) for s in r.get('skippedExamples', []))
              and after['pos']['y'] == Y and after['onGround'])
        record('instant_two_layers', ok, [r, after, caps], before=before, after=after, task=task, caps=caps)
        # World changed during a long swing: the old side disappears and a push puts the player back
        # on the target. The final click must check the new footing, not trust the earlier walk result.
        put(X, Y-1, AIR)
        put(X+1, Y, STONE)
        put(X, Y, 'minecraft:log')
        before = teleport(X+.5, Y+1)
        call('task.start', task=dig(3))
        def on_ledge():
            b = body()
            return b if b['onGround'] and int(b['pos']['x']) == X+1 else None
        beside = wait_for(on_ledge, 8, poll=0)
        if beside:
            time.sleep(.6)  # no axe: a log takes several seconds by hand
            rc(f'tp {BOT} {X+.5} {Y+1:.1f} {Z+.5}')
            put(X+1, Y, AIR)
        task = bot.bridge.wait_task(BOT, 45)
        time.sleep(.9)
        after, cap_after, r = body(), block(X, Y), task['result']
        ok = bool(beside and task['state'] == 'done' and r['removed'] == 0
                  and r.get('skippedExamples') and cap_after == 'minecraft:log'
                  and after['pos']['y'] == Y+1 and after['onGround'])
        record('displaced_while_digging', ok, [r, after], before=before, beside=beside, task=task, after=after, capAfter=cap_after)

        # One target must still mean one cell after relocation, including a replacement at that exact cell.
        blueprint = 'footing-qa-glass'
        call('blueprint.put', name=blueprint, data=glass_schematic())
        rc(f'give {BOT} minecraft:glass 2')
        for side in (False, True):
            put(X+1, Y, STONE if side else AIR)
            put(X, Y, DIRT)
            before = teleport(X+.5, Y+1)
            task, r, after = landed({'type': 'blueprint', 'name': blueprint, **TARGET, 'clear': [DIRT], **STAY, 'maxDrop': 3}, 120)
            cap_after = block(X, Y)
            ok = (task['state'] == 'done' and after['pos']['y'] == Y+1 and after['onGround']
                  and r['removed'] == int(side) and r['placed'] == int(side)
                  and cap_after == ('minecraft:glass' if side else DIRT)
                  and (side or bool(r.get('skippedExamples'))))
            record('replace_with_side' if side else 'replace_without_side', ok, [r, after, cap_after],
                   before=before, task=task, after=after, capAfter=cap_after)

        # Removing the dirt pedestal releases only the consecutive gravity blocks in its column.
        # Ordinary stone above gravel stays in place; a player one column over doesn't lose their floor.
        gravel, sand = 'minecraft:gravel', 'minecraft:sand'
        for name, stack, ledge, shallow, limit, keep in [
            ('gravel_floor',     [gravel],       '',       False, 3, True),
            ('loose_stack',      [sand, gravel], '',       False, 3, True),
            ('anvil_floor',      ['minecraft:anvil'], '',  False, 3, True),
            ('gravel_walk_off',  [gravel],       'walk',   False, 3, False),
            ('gravel_beside',    [gravel],       'beside', False, 0, False),
            ('stone_over_loose', [gravel, STONE], '',      False, 0, False),
            ('shallow_gravel',   [gravel],       '',       True,  2, False),
        ]:
            # Clear fallen blocks starting at the top, without disturbing the permanent stone floor.
            for y in range(Y+2, Y-8, -1):
                put(X, y, AIR)
            put(X+1, Y, AIR)
            put(X+1, Y+1, STONE if ledge else AIR)
            if shallow:
                put(X, Y-1, STONE)
            put(X, Y, DIRT)
            for offset, material in enumerate(stack, 1):
                put(X, Y+offset, material)
            initial_y = Y + len(stack) + 1
            before = teleport(X + (1.5 if ledge == 'beside' else .5), initial_y)
            def shaft():
                return [block(X, y) for y in range(Y-8, Y+len(stack)+1)]
            column = shaft()
            assert column == [STONE] + [AIR] * 6 + [STONE if shallow else AIR, DIRT] + stack, column
            # Longer: native neighbor updates, falling blocks and the player's landing all have to finish.
            task, r, after = landed(dig(limit), settle=1.2)
            actual = shaft()
            ok = (task['state'] == 'done' and after['onGround'] and r['removed'] == int(not keep)
                  and initial_y - limit <= after['pos']['y'] <= initial_y)
            if keep:
                ok &= after['pos'] == before['pos'] and actual == column and skipped_for(r, limit)
            elif shallow:
                ok &= actual[-2:] == [gravel, AIR] and after['pos']['y'] < initial_y
            else:
                ok &= actual[8] == AIR and actual[1] == gravel and after['pos']['y'] == initial_y
                if ledge:
                    ok &= int(after['pos']['x']) == X+1
                else:
                    ok &= actual[-1] == STONE  # even though the gravel below it fell
            record(name, ok, [r, after, actual], before=before, columnFromY=Y-8, column=column, ledge=ledge, task=task,
                   after=after, columnAfter=actual)
    finally:
        call('task.cancel')
        args.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n')
        bot.bridge.sock.close()
    if not all(t['ok'] for t in report.values()):
        raise SystemExit('Failed: ' + ', '.join(k for k, t in report.items() if not t['ok']))


if __name__ == '__main__':
    main()
