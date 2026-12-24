#!/usr/bin/env python3
"""Real GT cover regression. Overwrites the small platform at (16,100,8) in THIS
checkout's disposable test world and clears dropped items there between resets.
RCON arranges fixtures, all interactions run as a player. Example: --fixture-world World-fb4 --out /tmp/covered-machine.json
"""
import argparse
import json
from pathlib import Path
import time

from bridge import Bridge
from livetest import TOKEN_FILE, Body, server_settings, test_port

BOT = 'CoverQA'
AT = {'x': 16, 'y': 100, 'z': 8}
POS = '16 100 8'
FILTER = 32271  # GT filtered conveyor (import)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--fixture-world', required=True)
    ap.add_argument('--out', type=Path, required=True)
    args = ap.parse_args()
    props, cfg = server_settings()
    rcon_port, bridge_port = int(props['rcon.port']), cfg['bridgePort']
    if (props.get('level-name') != args.fixture_world or props.get('server-ip') != '127.0.0.1'
            or rcon_port != test_port('RCON')
            or bridge_port != test_port('BRIDGE')
            or rcon_port in (25575, 25576) or bridge_port in (25590, 25591)):
        raise SystemExit('Expected an explicitly selected isolated loopback test world')
    b = Bridge(port=bridge_port, token_file=TOKEN_FILE)
    bot = Body(BOT, b, rcon_port)
    rc, call = bot.rc, bot.call
    report = {'body': b.hello.get('modVersion')}
    spawned = False

    def transfer(spec):
        task_id = call('task.start', task=spec)['task']['id']
        result = b.wait_task(BOT, seconds=95, poll=.15)
        assert result and result['id'] == task_id, result
        return result

    def state():
        block = call('world.block', **AT, detail=True)
        saved = block.get('saved', {})
        return {'covers': saved.get('gt.covers', []), 'input': saved.get('Inventory', []),
                'observed': block.get('covers', []), 'carrying': sum(
                    i['count'] for i in call('bot.status')['inventory'] if i['id'] == 'minecraft:cobblestone')}

    def at_south():
        rc('tp ' + BOT + ' 16.5 100 11.5')

    def withdraw():
        return transfer({'type': 'withdraw', 'container': AT, 'fromInputs': True,
                         'items': [{'id': 'minecraft:cobblestone', 'count': 4}]})

    def washer(cover_id=None, output=False):
        # Install 12 items in the real recipe input and a nonempty redstone filter on the south face.
        product = ',{IntSlot:6,id:265s,Count:1b,Damage:0s}' if output else ''
        extra = '' if cover_id is None else (
            ',Inventory:[{IntSlot:5,id:4s,Count:12b,Damage:0s}' + product + ']'
            ',gt.covers:[{s:3b,id:%d,d:{mWhitelist:0b,filter:{Size:1,Items:[{Slot:0,id:331s,Count:1b,Damage:0s}]}}}]' % cover_id)
        rc('setblock ' + POS + ' air')
        rc('setblock ' + POS + ' gregtech:gt.blockmachines 1 replace {nbtVersion:509054265,mID:393s,mFacing:1s,mMainFacing:4' + extra + '}')
        at_south()
        time.sleep(.4)
        # Replacing the last washer can drop its old input as an entity. A 12-item pickup while walking to
        # the machine is not a 12-item withdrawal. Capture the fixture debris, then remove it before measuring.
        nearby = call('world.entities', **AT, radius=5)['entities']
        drops = [e['item'] for e in nearby if e.get('item')]
        report.setdefault('fixtureDrops', []).append(drops)
        rc('cofh killall item')
        rc('clear ' + BOT)
        assert not any(e.get('item') for e in call('world.entities', **AT, radius=5)['entities'])
        if cover_id is not None:
            before = state()
            assert before['carrying'] == 0, before
            assert len(before['observed']) == 1 and before['observed'][0]['id'] == 'gregtech:gt.metaitem.01', before
            assert before['observed'][0]['meta'] == FILTER and before['covers'][0]['d']['filter']['Items'], before
            assert any(s['IntSlot'] == 5 and s['count'] == 12 for s in before['input']), before
            if output:
                assert any(s['IntSlot'] == 6 and s['item'] == 'minecraft:iron_ingot' for s in before['input']), before
            return before

    try:
        # Refuses an already-online name; do not take over a player or cancel anything.
        call('bot.spawn', name=BOT, x=16.5, y=100, z=11.5)
        spawned = True
        for x in range(13, 20):
            for z in range(6, 13):
                rc(f'setblock {x} 99 {z} minecraft:stone')
        walls = ('15 100 8', '17 100 8', '16 100 7')
        for p in walls:
            rc('setblock ' + p + ' air')
        rc('setblock 16 101 8 minecraft:iron_block')

        # Forge numeric IDs vary between worlds. Resolve the ID by actually installing the cover once.
        washer()
        rc(f'give {BOT} gregtech:gt.metaitem.01 1 {FILTER}')
        placed = transfer({'type': 'use', 'item': {'id': 'gregtech:gt.metaitem.01', 'meta': FILTER},
                           'on': AT, 'side': 'south', 'sneak': True, 'approach': 'current'})
        covers = state()['covers']
        assert placed['state'] == 'done' and len(covers) == 1, (placed, covers)
        cover_id = covers[0]['id']

        # The roof blocks the top: walk from the covered south face to another face without probing by clicks.
        before = washer(cover_id)
        task = withdraw()
        after = state()
        report['alternate'] = {'before': before, 'task': task, 'after': after, 'end': call('bot.status')['block']}
        assert task['state'] == 'done' and task['result']['moved'] == 4, task
        assert before['covers'] == after['covers'] and after['carrying'] == 4 and after['input'][0]['count'] == 8, after

        # An automatically selected face is still a machine transfer, not an explicit cover inventory.
        # Its sole recipe input is occupied: do not park a different item in SPECIAL or BATTERY.
        at_south()
        rc('give ' + BOT + ' minecraft:redstone 3')
        blocked = transfer({'type': 'deposit', 'container': AT, 'items': [{'id': 'minecraft:redstone', 'count': 2}]})
        bag = call('bot.status')['inventory']
        report['occupiedInput'] = {'task': blocked, 'after': state()}
        assert blocked['result']['moved'] == 0 and state() == after, report['occupiedInput']
        assert sum(i['count'] for i in bag if i['id'] == 'minecraft:redstone') == 3

        # Only the filter is exposed; walls/floor are not natural diggable terrain. Do not click through them.
        before = washer(cover_id)
        for p in (*walls, '16 99 8'):
            rc('setblock ' + p + ' minecraft:iron_block')
        task = withdraw()
        after = state()
        report['covered'] = {'task': task, 'after': after}
        assert task['state'] == 'failed' and before == after, 'blocked transfer must leave inventory and filter unchanged'

        # Intentionally operating the cover is still possible: its native empty-hand click clears the filter.
        at_south()
        time.sleep(.35)
        used = transfer({'type': 'use', 'on': AT, 'side': 'south', 'approach': 'current'})
        cleared = state()
        report['explicitCover'] = {'task': used, 'after': cleared}
        assert used['state'] == 'done' and used['result']['clicks'] == 1, used
        assert cleared['covers'][0]['d']['filter']['Items'] == [] and cleared['input'] == before['input'], cleared

        # This explicit click is allowed to reach the cover but opens NO window. The machine output is
        # accessible from above via automation, not through the clicked cover. No transfer may fall back to it.
        before = washer(cover_id, output=True)
        task = transfer({'type': 'withdraw', 'container': {**AT, 'side': 'south'},
                         'items': [{'id': 'minecraft:iron_ingot', 'count': 1}]})
        after = state()
        report['explicitNoWindow'] = {'task': task, 'after': after}
        assert task['state'] == 'failed' and after['input'] == before['input'], task
        assert all(i['id'] != 'minecraft:iron_ingot' for i in call('bot.status')['inventory'])
    finally:
        try:
            if spawned:
                call('bot.despawn')
        finally:
            b.sock.close()
            args.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()
