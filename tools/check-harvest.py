#!/usr/bin/env python3
"""Live regression for f33, on tools/local.env's TEST server only.

Usage: python3 tools/check-harvest.py --site -700 230 174
Requires an empty 5x5 platform site. Makes and removes its own bot/fixture; never uses a real model.
Checks a live probe's shearing capability and normal left-click shearing, without asking getDrops to
predict or reroll anything. A source rule (BOP foliage/3's ordinary getDrops) is documented separately;
this test does not infer probabilities by repeating a random drop.
"""
import argparse
import json
import time

from bridge import Bridge
from livetest import Body, Builder, test_port, wait_for


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--site', type=int, nargs=3, required=True, metavar=('X', 'Y', 'Z'))
    args = parser.parse_args()
    x, y, z = args.site
    assert 2 <= y <= 252
    bot = 'HarvestProbe'
    s, rcon = Body(bot, Bridge(), test_port('RCON', 25576)), Builder()

    def carried(block, meta=None):
        return any(i['id'] == block and meta in (None, i.get('meta', 0)) for i in s.call('bot.status')['inventory'])

    def stand(dx):
        rcon.cmd(f'tp {bot} {x + dx} {y} {z + .5}')

    created = False
    changed = []
    try:
        assert not any(b['name'] == bot for b in s.ask('bot.list')['bots']), 'test bot already exists'
        s.ask('bot.spawn', name=bot, dim=0, x=x + .5, y=y, z=z + .5)
        created = True
        s.call('bot.configure', settings={'invulnerable': True, 'hunger': False})
        box = s.ask('world.blocks', dim=0, x1=x - 2, y1=y - 1, z1=z - 2, x2=x + 2, y2=y + 2, z2=z + 2)
        assert not box.get('unloaded') and all(p['id'] == 'minecraft:air' for p in box['palette']), 'site not empty'
        for dx in range(-2, 3):
            for dz in range(-2, 3):
                changed.append((x + dx, y - 1, z + dz))
                rcon.put(x + dx, y - 1, z + dz, 'minecraft:grass')
        stand(.5)
        rcon.cmd(f'clear {bot}')
        rcon.cmd(f'give {bot} minecraft:shears 1')
        assert wait_for(lambda: carried('minecraft:shears'), 8), 'shears not picked up'

        def run(task):
            ended = s.run(task, 30, poll=.1)
            assert ended['state'] == 'done', ended
            return ended

        for block, meta in [('BiomesOPlenty:foliage', 3), ('minecraft:leaves', 0)]:
            at = {'x': x + 1, 'y': y, 'z': z}
            changed.append((x + 1, y, z))
            rcon.put(x + 1, y, z, block, meta)
            before = s.call('bot.status')['inventory']
            probe = s.call('bot.probe', **at)
            assert probe.get('shearing') == {'item': 'minecraft:shears', 'shearable': True}, probe
            after = s.ask('world.block', dim=0, **at)
            assert (after['id'], after['meta']) == (block, meta), 'probe changed block'
            assert s.call('bot.status')['inventory'] == before, 'probe changed inventory'
            if block == 'BiomesOPlenty:foliage':
                ordinary = run({'type': 'dig', 'blocks': [at]})
                assert ordinary['result']['removed'] == 1, ordinary
                stand(1.5)
                time.sleep(2)
                assert not carried(block, meta), 'digging gave the plant back'
                print('Ordinary flax digging broke it but did not return the flax plant (random seeds are not asserted).')
                stand(.5)
                rcon.put(x + 1, y, z, block, meta)
            result = run({'type': 'use', 'on': at, 'left': True, 'item': {'id': 'minecraft:shears'}})
            assert s.ask('world.block', dim=0, **at)['id'] == 'minecraft:air', result
            stand(1.5)
            assert wait_for(lambda: carried(block, meta), 5), f"no sheared {block}/{meta} in inventory: {s.call('bot.status')['inventory']}"
            print(json.dumps({'block': block, 'meta': meta, 'probe': probe['shearing'],
                              'afterClick': result['result'], 'pickedUp': True}, ensure_ascii=False))
            stand(.5)
        print('PASS: probe is read-only; flax and leaves can be sheared through normal use(left)')
    finally:
        if created:
            for method in ('task.cancel', 'bot.despawn', 'bot.remove'):
                s.call(method)
        for xx, yy, zz in reversed(changed):
            rcon.put(xx, yy, zz, 'minecraft:air')
        rcon.close()


if __name__ == '__main__':
    main()
