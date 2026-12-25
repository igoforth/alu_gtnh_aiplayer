#!/usr/bin/env python3
"""Real body against real storage mods, on THIS checkout's isolated testserver only: are items counted once?

An ME network (A) with storage buses on five blocks that hold items themselves or belong to another network: a
GregTech super chest, a JABBA barrel, an ender chest (its twin of the same colours stands 30 blocks away), a
Storage Drawers controller (with a drawer and a controller slave) and the ME interface of a second network (B).
world.stock and world.containers must count every item once: in the block that holds it, and in the network only
what its own storage cells hold. Then a narrow query whose range leaves some of those blocks out, with and without
`areas`, the way the brain asks when it puts several answers together.

The arena is written into the test world's save before the server starts (tools/make-storage-world.py: the blocks,
the parts on the cables, the drives' cells, and what the super chest, the barrel and the drawer hold). Here the bot
only does what a player does: deposits into the two networks through their terminals and into the far ender chest.
A second bot stands in the Nether so that the far end of the quantum bridge stays loaded.

  python tools/make-storage-world.py --replace
  bash tools/testserver start
  python tools/live-storage-counts.py --out storage-counts.json
"""
import argparse
import json
import sys
import time

from bridge import Bridge
from livetest import TOKEN_FILE, Body, Report, at, pos, server_settings, summary, test_port

ap = argparse.ArgumentParser()
ap.add_argument("--out", required=True)
a = ap.parse_args()

BOT = "StoreQA"
Y = 201
CABLES = [(x, Y, 60) for x in range(62, 68)]   # A's cables; its terminal on the first one's south face
TERM_A = CABLES[0]
# What each bus (on the north face of a cable) faces.
GT_CHEST = (63, Y, 59)
BARREL = (64, Y, 59)
ENDER_1 = (65, Y, 59)
CONTROLLER = (66, Y, 59)
IFACE_B = (67, Y, 59)
DRAWER = (66, Y, 58)
SLAVE = (65, Y, 58)
ENDER_2 = (95, Y, 60)                          # the twin, outside the first queries' range
# Network B: a cable with its terminal on the south face.
TERM_B = (69, Y, 58)
# What B's buses face, north of its cables at x=70..72: half of a double chest (the other half beyond it), a sky stone
# chest, and the interface of network C (no terminal), whose own bus faces CHEST_C.
CHEST_1, CHEST_2, SKY_CHEST, IFACE_C, CHEST_C = (70, Y, 57), (70, Y, 56), (71, Y, 57), (72, Y, 57), (73, Y, 55)
COAL, EMERALD, GLOWSTONE = "minecraft:coal", "minecraft:emerald", "minecraft:glowstone_dust"
WANTED_2 = (COAL, EMERALD, GLOWSTONE)
# East of x=100 (tools/make-storage-world.py): one arena per way a bus reaches items.
ME_CHEST, QUARTZ_CHEST, TERM_D, TERM_M = (103, Y, 60), (105, Y, 60), (104, Y, 63), (103, Y, 59)
GT_BUS, TERM_G = (111, Y, 59), (111, Y, 60)
TERM_P, TERM_R = (117, Y, 60), (124, Y, 60)
TERM_LA = (129, Y, 60)
TERM_F, TERM_H, ENDER_F, ENDER_H = (136, Y, 66), (138, Y, 66), (136, Y, 70), (138, Y, 70)
TERM_MA, TERM_MB = (105, Y, 66), (109, Y, 66)
QUARTZ, FLINT, BLAZE, PEARL, SLIME = "minecraft:quartz", "minecraft:flint", "minecraft:blaze_rod", "minecraft:ender_pearl", "minecraft:slime_ball"
BRICK, CLAY = "minecraft:brick", "minecraft:clay_ball"
WANTED_3 = (QUARTZ, FLINT, BLAZE, PEARL, SLIME, BRICK, CLAY)
# Buses that read nothing, an interface without a channel, and a network reaching the Nether through a quantum bridge.
TERM_W = (121, Y, 61)                          # W's insert-only bus faces R's interface
TERM_FB, FB_BUS = (114, Y, 66), (115, Y, 66)   # FB's fluid storage bus faces a GregTech bus of 20 sugar
TERM_X, TERM_Z = (102, Y, 73), (107, Y, 72)    # Z's bus faces X's interface, which has no channel
TERM_Z2 = (105, Y, 71)                         # Z2's bus faces an interface part of X, also without a channel
TERM_X2, ENDER_Q = (119, Y, 71), (121, Y, 73)  # X2's buses face this ender chest's twins in the Nether
NETHER_BOT = "StoreQB"
TERM_K, IFACE_K, TERM_V = (128, Y, 66), (129, Y, 66), (130, Y, 66)  # V's bus faces K's interface, set to keep lapis
WHEAT, LAPIS = "minecraft:wheat", "minecraft:dye"
SUGAR, BONE, FEATHER, STRING = "minecraft:sugar", "minecraft:bone", "minecraft:feather", "minecraft:string"
WANTED_4 = (BLAZE, SUGAR, BONE, FEATHER, STRING)

STONE, IRON, GOLD, REDSTONE, DIAMOND = "minecraft:cobblestone", "minecraft:iron_ingot", "minecraft:gold_ingot", "minecraft:redstone", "minecraft:diamond"
WANTED = (STONE, IRON, GOLD, REDSTONE, DIAMOND)

# Always the test instance's bridge and token, whatever AIPLAYER_BRIDGE_PORT or AIPLAYER_BRIDGE_TOKEN_FILE say; and
# only the port the test instance itself was given, so that a wrong setting cannot reach another server.
bridge_port = test_port("BRIDGE", 25591)
if server_settings()[1].get("bridgePort") != bridge_port:
    sys.exit(f"bridge port {bridge_port} is not the test instance's (testserver/config/aiplayer/aiplayer.json)")
b = Bridge(port=bridge_port, token_file=TOKEN_FILE)
body = Body(BOT, b, test_port("RCON", 25576), tries=4)
report = Report(a.out, detail_chars=900)
rc, ask, check, keep = body.rc, body.ask, report.check, report.keep


def step(name, spec):
    """A task that has to work for the arena to be what the checks assume."""
    t = summary(body.task(spec, 90))
    report.data.setdefault("setup", []).append({"name": name, "task": t})
    if not t or t.get("state") != "done":
        print(f"SETUP {name}: {json.dumps(t, ensure_ascii=False)}", flush=True)


def deposit(target, *items):
    return {"type": "deposit", "container": pos(target), "items": [{"id": k, "meta": 0, "count": n} for k, n in items]}


def give(*gives):
    rc("clear " + BOT)
    for item, count, *tag in gives:
        rc(" ".join([f"give {BOT} {item} {count} 0", *tag]))
    time.sleep(0.4)


def stand(x, z, seconds=2.0):
    rc(f"tp {BOT} {x} {Y} {z}")
    time.sleep(seconds)


def fill(*rows):
    """Puts single items where they belong: (name, where the bot stands, the container, item, count)."""
    for name, place, target, item, count in rows:
        stand(*place, seconds=1.5)
        step(name, deposit(target, (item, count)))


def stock(center, radius, wanted=WANTED, **more):
    """{item: its total and the places it is counted at}."""
    items = [{"id": k, "meta": 4 if k == LAPIS else 0} for k in wanted]
    return {it["id"]: it for it in ask("world.stock", **pos(center), radius=radius, items=items, **more)["items"]}


def places(item, kind=None):
    return [p for p in item.get("places", []) if kind is None or p.get("kind") == kind]


def in_networks(item):
    return places(item, "me_terminal")


def counts(found):
    return [p["count"] for p in found]


def once(item, total, p=None, **fields):
    """Whether all of it is counted at one single place: at p, with these fields."""
    found = places(item)
    return (item["total"] == total and len(found) == 1 and (p is None or at(found, p) is not None)
            and all(found[0].get(k) == v for k, v in fields.items()))


def nowhere(item):
    return item["total"] == 0 and not places(item)


def split(item, at_places, networks=(), **fields):
    """Whether it is counted at these places ({position: count}, with these fields) and in networks, and adds up to that."""
    return (item["total"] == sum(at_places.values()) + sum(networks) and counts(in_networks(item)) == list(networks)
            and all(any(p["count"] == n and at([p], where) and all(p.get(k) == v for k, v in fields.items()) for p in places(item))
                    for where, n in at_places.items()))


def shared(item):
    """The key of the inventory (an ender chest's) its first place stands for."""
    return places(item)[0].get("shared")


def check_items(answer, *rows):
    """One check for each (item, what the check is called, what must hold for the answer's part about it)."""
    for item, name, holds in rows:
        check(name, holds(answer[item]), answer[item])


def whole(total, p):
    """All of it is counted at one place."""
    return lambda item: once(item, total, p)


def box(c, r):
    return {"x1": c[0] - r, "y1": c[1] - r, "z1": c[2] - r, "x2": c[0] + r, "y2": c[1] + r, "z2": c[2] + r}


def containers(center, radius=8):
    return body.containers(center, radius, limit=100)


def terminal(p):
    """The terminal at p, asked about alone."""
    return at(containers(p, 0), p)


def entries(c, item):
    return [i for i in (c or {}).get("items", []) if i["id"] == item]


def shown(c, item):
    return sum(i["count"] for i in entries(c, item))


def own(c, item):
    """What of it the network's own storage holds, not what its buses see."""
    return sum(i.get("own", i["count"]) for i in entries(c, item))


def lit(c):
    return c and c.get("online") is True


def network(c):
    return (c or {}).get("network")


try:
    # ---- the arena is in the save (tools/make-storage-world.py); what a player puts in is put in here --------------
    body.ensure_online(x=62.5, y=Y, z=62.5)
    body.call("task.cancel")
    stand(62.5, 62.5)
    keep("blocks", {k: ask("world.block", **pos(p)).get("id") for k, p in (
        ("cable_a", TERM_A), ("gt_chest", GT_CHEST), ("barrel", BARREL), ("ender_1", ENDER_1), ("ender_2", ENDER_2),
        ("drawer", DRAWER), ("controller", CONTROLLER), ("slave", SLAVE), ("interface_b", IFACE_B), ("cable_b", TERM_B),
        ("chest_1", CHEST_1), ("chest_2", CHEST_2), ("sky_chest", SKY_CHEST), ("interface_c", IFACE_C), ("chest_c", CHEST_C))})
    a_seen = keep("terminal_a_at_start", at(containers(TERM_A), TERM_A))
    check("the arena loaded: A's terminal is lit", a_seen and a_seen.get("kind") == "me_terminal" and lit(a_seen), a_seen)

    # The buses have priority -1: what goes into a network goes to its own cell first.
    give((STONE, 10), (IRON, 20, '{display:{Name:"Marked"}}'), (DIAMOND, 30), (GOLD, 40))
    step("10 cobblestone and 20 named iron into A", deposit(TERM_A, (STONE, 10), (IRON, 20)))
    step("30 diamonds into B", deposit(TERM_B, (DIAMOND, 30)))
    fill(("40 gold into the far twin of the ender chest", (95.5, 62.5), ENDER_2, GOLD, 40))
    stand(62.5, 62.5)
    give((QUARTZ, 20), (BLAZE, 25), (PEARL, 16), (SLIME, 40), (BRICK, 12), (CLAY, 7))
    fill(
        ("20 quartz into D (they go to the ME chest's cell)", (106.5, 63.5), TERM_D, QUARTZ, 20),
        ("25 blaze rods into R", (124.5, 62.5), TERM_R, BLAZE, 25),
        ("16 ender pearls into LA (they go round to LC's drive)", (129.5, 62.5), TERM_LA, PEARL, 16),
        ("40 slime balls into the orange ender chest", (136.5, 72.5), ENDER_F, SLIME, 40),
        # Each network's bus has priority -1, so what goes in stays in that network's own drive.
        ("12 bricks into MA", (105.5, 64.5), TERM_MA, BRICK, 12),
        ("7 clay balls into MB", (109.5, 64.5), TERM_MB, CLAY, 7),
    )
    # The Nether end of the quantum bridge is only loaded while someone stands there.
    Body(NETHER_BOT, b, body.rcon_port).ensure_online(x=2.5, y=100, z=3.5, dim=-1)
    time.sleep(3.0)
    give((BONE, 9), (FEATHER, 40), (WHEAT, 11))
    fill(
        ("9 bones into X", (100.5, 73.5), TERM_X, BONE, 9),
        ("11 wheat into K", (128.5, 64.5), TERM_K, WHEAT, 11),
        ("40 feathers into the ender chest whose twins X2 reads in the Nether", (121.5, 71.5), ENDER_Q, FEATHER, 40),
    )
    stand(62.5, 62.5)
    keep("inventory_left", body.call("bot.status").get("inventory", []))

    # ---- everything in range: each item counted once ----------------------------------------------------------------
    check_items(
        keep("stock_wide", stock(CABLES[2], 16)),
        (STONE, "cobblestone: 310 in all, 300 at the super chest (bulk storage), 10 in A's network",
         lambda s: split(s, {GT_CHEST: 300}, [10], kind="deep_storage")),
        (IRON, "iron: 120 in all, 100 in the barrel, the 20 named ones in A's network (what the bus sees is taken off once, not from each NBT variant)",
         lambda s: split(s, {BARREL: 100}, [20])),
        (GOLD, "gold: 40, counted at the ender chest the bus faces; not again in the network",
         lambda s: once(s, 40, ENDER_1) and (shared(s) or "").startswith("ender:")),
        (REDSTONE, "redstone: 50, counted at the drawer; not at the controller or its slave, not in the network", whole(50, DRAWER)),
        (DIAMOND, "diamonds: 30, counted in network B only (A sees them through B's interface)", whole(30, TERM_B)),
    )

    found = keep("containers", containers(CABLES[2]))
    gt, barrel, slave, term = (at(found, p) for p in (GT_CHEST, BARREL, SLAVE, TERM_A))
    check("the super chest is listed as bulk storage holding its real 300", gt and gt.get("kind") == "deep_storage" and shown(gt, STONE) == 300, gt)
    check("the barrel is listed as bulk storage holding 100", barrel and barrel.get("kind") == "deep_storage" and shown(barrel, IRON) == 100, barrel)
    check("the controller slave is listed as a drawer controller holding nothing of its own", slave and slave.get("kind") == "drawer_controller" and not slave.get("items") and slave.get("slaveOf") == pos(CONTROLLER), slave)
    seen = keep("terminal_a", {"count": {k: shown(term, k) for k in WANTED}, "own": {k: own(term, k) for k in WANTED}})
    check("A's terminal: its own is exactly what A's own cell holds (10 cobblestone, 20 iron, nothing else)",
          seen["own"] == {STONE: 10, IRON: 20, GOLD: 0, REDSTONE: 0, DIAMOND: 0}, seen)
    a_id = network(term)
    marked = {name: (at(found, p) or {}).get("readBy") for name, p in (("gt_chest", GT_CHEST), ("barrel", BARREL), ("drawer", DRAWER))}
    check("the blocks A's buses reach are marked read by A (the super chest, the barrel, the drawer behind the controller)",
          all(m == [a_id] for m in marked.values()), marked)
    only_a = keep("containers_radius_0", containers(TERM_A, 0))
    check("radius 0 at A's terminal lists that terminal alone, not what its buses reach", len(only_a) == 1 and at(only_a, TERM_A), only_a)
    check("A's buses show it everything in those blocks",
          seen["count"] == {STONE: 310, IRON: 120, GOLD: 40, REDSTONE: 50, DIAMOND: 30}, seen["count"])

    # ---- a narrow range that leaves the ender chest, the drawer and network B out --------------------------------------
    near = (62, Y, 61)
    narrow = keep("stock_narrow", stock(near, 2))
    shared_key = shared(narrow[GOLD]) if places(narrow[GOLD]) else None
    check_items(
        narrow,
        (GOLD, "narrow: the ender chest is out of range, but A's bus reaches it: its 40 gold are listed at it, by its key, read by A",
         lambda s: once(s, 40, readBy=[a_id]) and shared_key),
        (REDSTONE, "narrow: the drawer is out of range: its 50 redstone are listed at the drawer, read by A",
         lambda s: once(s, 50, DRAWER, readBy=[a_id])),
        (DIAMOND, "narrow: network B's terminal is out of range: its 30 diamonds are listed as B's, through A's terminal",
         lambda s: split(s, {}, [30]) and at(in_networks(s), TERM_A) and in_networks(s)[0].get("through") == a_id
         and in_networks(s)[0].get("network") not in (None, a_id)),
        (STONE, "narrow: the super chest is in range: 300 there, 10 in the network",
         lambda s: s["total"] == 310 and counts(in_networks(s)) == [10]),
    )
    check_items(
        keep("stock_narrow_areas", stock(near, 2, areas=[box(near, 2), box(DRAWER, 0)])),
        (REDSTONE, "narrow with the drawer in areas: the network no longer counts the redstone (another answer counts it at the drawer)",
         lambda s: split(s, {})),
        (GOLD, "narrow with areas that leave both ender chests out: the gold is still listed at the ender chest A reads",
         lambda s: once(s, 40, shared=shared_key)),
    )
    check_items(
        keep("stock_far_twin", stock(ENDER_2, 4)),
        (GOLD, "the far twin, asked on its own: 40 gold, under the same shared key the network marked",
         lambda s: once(s, 40, ENDER_2, shared=shared_key)),
    )

    # ---- a double chest, an AE block that is only a chest, a network with no terminal --------------------------------
    check_items(
        keep("stock_wide_2", stock(CABLES[2], 16, WANTED_2)),
        (COAL, "coal: 100, at the two halves of the double chest (64 and 36); not in a network",
         lambda s: s["total"] == 100 and sorted(counts(places(s))) == [36, 64] and not in_networks(s)),
        (EMERALD, "emeralds: 25, at the sky stone chest (an AE block that only keeps items); not in a network", whole(25, SKY_CHEST)),
        (GLOWSTONE, "glowstone: 15, at the chest network C's bus faces; not in B, which sees it through C's interface, nor in A", whole(15, CHEST_C)),
    )
    check_items(
        keep("stock_half_chest", stock(TERM_B, 1, WANTED_2)),
        (COAL, "a range with one half of the double chest: 64 there, the other 36 listed at the other half, read by B",
         lambda s: split(s, {CHEST_1: 64, CHEST_2: 36}) and any(at([p], CHEST_2) and p["count"] == 36 and p.get("readBy") for p in places(s))),
        (GLOWSTONE, "a range without C's chest: the 15 glowstone listed at that chest, read by C (which B reads through C's interface)",
         lambda s: once(s, 15, CHEST_C) and len(places(s)[0].get("readBy") or []) == 1),
    )

    # ---- east of x=100 ---------------------------------------------------------------------------------------------
    stand(120.5, 64.5)
    wide3 = keep("stock_wide_3", stock((120, Y, 64), 24, WANTED_3))
    found = containers(TERM_G, 2)
    g, gbus = keep("terminal_g", at(found, TERM_G)), keep("gt_bus", at(found, GT_BUS))
    check("G's terminal shows the 30 flint its bus sees, none of it its own; the GT bus is listed, read by G",
          shown(g, FLINT) == 30 and own(g, FLINT) == 0 and gbus and gbus.get("readBy") == [network(g)], {"terminal": g, "bus": gbus})
    alone = keep("gt_bus_alone", {"containers": at(containers((111, Y, 58), 1), GT_BUS), "stock": stock((111, Y, 58), 1, WANTED_3)[FLINT]})
    check("the GT bus asked about with G's terminal out of range: still marked read by G, in both queries",
          all(len(found) == 1 and found[0].get("readBy") == [network(g)]
              for found in ([c for c in [alone["containers"]] if c], places(alone["stock"]))), alone)
    check_items(
        wide3,
        (QUARTZ, "quartz: 70, 50 at the chest D's bus faces and 20 in D (in its ME chest); not again in M, whose bus reads the ME chest",
         lambda s: split(s, {QUARTZ_CHEST: 50}, [20]) and at(in_networks(s), TERM_D)),
        (FLINT, "flint: 30, at the GregTech output bus; not again in G, whose bus faces it", whole(30, GT_BUS)),
        (BLAZE, "blaze rods: 25, in R only (P sees them through Q and Q through R)", whole(25, TERM_R)),
        (PEARL, "ender pearls: 16, counted once in a loop of three networks (LA reads LB, LB reads LC, LC reads LA)",
         lambda s: split(s, {}, [16])),
        (SLIME, "slime balls: 40, at one of the orange ender chests; not in F or H", lambda s: once(s, 40) and shared(s)),
        # Two networks that read each other.
        (BRICK, "bricks: 12, counted once, in MA (MB reads them through MA's interface)", whole(12, TERM_MA)),
        (CLAY, "clay balls: 7, counted once, in MB (MA reads them through MB's interface)", whole(7, TERM_MB)),
    )

    s = keep("stock_without_d", stock((104, Y, 60), 1, WANTED_3)[QUARTZ])
    mp = in_networks(s)
    check("without D's terminal: 50 at the chest (read by D), and D's 20 as D's network through M's terminal",
          counts(mp) == [20] and at(mp, TERM_M) and mp[0].get("through") and split(s, {QUARTZ_CHEST: 50}, [20], readBy=[mp[0]["network"]]), s)

    only_p, only_r = (keep(key, stock(p, 1, WANTED_3)[BLAZE]) for key, p in (("stock_only_p", TERM_P), ("stock_only_r", TERM_R)))
    pp, rp = in_networks(only_p), in_networks(only_r)
    check("P alone: R's 25 blaze rods listed as R's network, through P's terminal (P reads Q, Q reads R)",
          counts(pp) == [25] and at(pp, TERM_P) and pp[0].get("through") and len(rp) == 1
          and pp[0].get("network") == rp[0]["network"], {"p": only_p, "r": only_r})

    both = keep("stock_f_and_h", stock((137, Y, 66), 1, WANTED_3)[SLIME])
    check("F and H without their ender chests: the 40 slime balls listed once, at an orange ender chest, read by both",
          once(both, 40) and shared(both) and len(places(both)[0].get("readBy") or []) == 2, both)

    # ---- two networks that read each other -----------------------------------------------------------------------------
    mutual = keep("containers_mutual", containers((107, Y, 66), 3))
    seen = keep("terminals_mutual", {
        name: {k: (shown(at(mutual, p), k), own(at(mutual, p), k)) for k in (BRICK, CLAY)} for name, p in (("ma", TERM_MA), ("mb", TERM_MB))})
    check("both terminals list both items; each has only its own as own",
          seen == {"ma": {BRICK: (12, 12), CLAY: (7, 0)}, "mb": {BRICK: (12, 0), CLAY: (7, 7)}}, seen)
    only_ma = keep("stock_only_ma", stock(TERM_MA, 1, WANTED_3))
    mp, bp = in_networks(only_ma[CLAY]), in_networks(only_ma[BRICK])
    check("MA alone: its 12 bricks as its own, and MB's 7 clay balls as MB's network through MA's terminal",
          only_ma[BRICK]["total"] == 12 and only_ma[CLAY]["total"] == 7 and len(mp) == 1 and at(mp, TERM_MA)
          and mp[0].get("through") and len(bp) == 1 and not bp[0].get("through") and mp[0]["network"] != bp[0]["network"], only_ma)

    # ---- buses that read nothing -----------------------------------------------------------------------------------
    w, only_w = terminal(TERM_W), stock(TERM_W, 0, WANTED_4)[BLAZE]
    check("W, whose only bus is insert-only and faces R's interface: its terminal is lit and lists nothing, and no blaze rods are counted through it",
          lit(w) and not entries(w, BLAZE) and nowhere(only_w), keep("insert_only", {"terminal": w, "stock": only_w}))
    found = containers(TERM_FB, 2)
    fb, fb_bus, sugar = at(found, TERM_FB), at(found, FB_BUS), stock(FB_BUS, 0, WANTED_4)[SUGAR]
    check("the GregTech bus faced only by FB's fluid storage bus: 20 sugar there, read by no network, in both queries",
          lit(fb) and fb_bus and not fb_bus.get("readBy") and once(sugar, 20, FB_BUS) and not places(sugar)[0].get("readBy"),
          keep("fluid_bus", {"terminal": fb, "gt_bus": fb_bus, "stock": sugar}))

    # ---- an interface without a channel ----------------------------------------------------------------------------
    x, z, only_z = terminal(TERM_X), terminal(TERM_Z), stock(TERM_Z, 0, WANTED_4)[BONE]
    check("X's terminal lists its 9 bones (X works)", shown(x, BONE) == 9, x)
    check("Z's terminal, whose bus faces X's interface that has no channel, lists no bones; none counted through Z",
          lit(z) and not entries(z, BONE) and nowhere(only_z), keep("no_channel", {"x": x, "z": z, "stock_z": only_z}))
    z2, only_z2 = terminal(TERM_Z2), stock(TERM_Z2, 0, WANTED_4)[BONE]
    check("Z2's terminal, whose bus faces an interface part of X without a channel (on a cable that has power), lists no bones; none counted through Z2",
          lit(z2) and not entries(z2, BONE) and nowhere(only_z2), keep("no_channel_part", {"z2": z2, "stock_z2": only_z2}))

    # ---- ender chests in the Nether, reached through a quantum bridge ------------------------------------------------
    x2 = terminal(TERM_X2)
    read_by_x2 = [network(x2)]
    near, far, alone = (stock(p, radius, WANTED_4)[FEATHER] for p, radius in ((TERM_X2, 2), (TERM_X2, 1), (ENDER_Q, 0)))
    keep("quantum_bridge", {"terminal": x2, "near": near, "far": far, "alone": alone})
    # AE2 itself shows 80: each of the two buses reports the same 40.
    check("X2's terminal shows the feathers its two buses see in the Nether (the bridge is up: AE2 shows 80), none of them its own",
          shown(x2, FEATHER) == 80 and own(x2, FEATHER) == 0, x2)
    check("X2 and the overworld twin in range: 40 feathers, once, at the ender chest, read by X2; not again for the two Nether twins",
          once(near, 40, readBy=read_by_x2) and shared(near), near)
    check("X2 with the overworld twin out of range: the 40 feathers once, at the Nether twins' shared inventory, read by X2",
          once(far, 40, readBy=read_by_x2, dim=-1, count=40) and shared(far), far)
    check("the overworld twin asked about alone has the same shared key, so the brain merges the two answers into one place",
          len(places(far)) == 1 and once(alone, 40, shared=shared(far)), {"alone": alone, "far": far})
    string = keep("quantum_bridge_chest", stock(TERM_X2, 1, WANTED_4)[STRING])
    check("an ordinary chest X2 reads in the Nether: its 15 string as that chest, in dimension -1, read by X2; not in X2's own storage",
          once(string, 15, (4, 100, -1), dim=-1, readBy=read_by_x2) and not in_networks(string), string)

    # ---- an interface set to keep something: a bus on it sees its buffer, not its network ------------------------
    v, near_v = terminal(TERM_V), stock(TERM_V, 1, (WHEAT, LAPIS))
    keep("configured_interface", {"v": v, "stock": near_v})
    check("V's terminal, whose bus faces K's interface set to keep 16 lapis: AE2 shows the 16 lapis, not K's wheat",
          shown(v, LAPIS) == 16 and not entries(v, WHEAT), v)
    check("near V: no wheat counted through V; the 16 lapis once, at K's interface, read by V",
          near_v[WHEAT]["total"] == 0 and once(near_v[LAPIS], 16, IFACE_K, readBy=[network(v)]), near_v)
finally:
    report.write()

sys.exit(1 if report.failures else 0)
