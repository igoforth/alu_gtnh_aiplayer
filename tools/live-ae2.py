#!/usr/bin/env python3
"""Real body + real Applied Energistics 2 on THIS checkout's isolated testserver only.

Builds a small ME network on a platform in the test world and runs the ordinary entry points against it:
world.containers / world.stock (what a terminal shows), deposit / withdraw tasks through the terminal (exact
counts), and what happens when the network is dark, full, or asked for more than it has. RCON only arranges the
arena and the bot's inventory; the cables and terminals are placed by the bot with the ordinary `use` task, the
storage cell is put into the drive with an ordinary `deposit`.

  python3 tools/live-ae2.py --out /tmp/ae2.json

Overwrites x=40..54, y=200..205, z=40..50 of the overworld in the test world.
Last run on GTNH 2.9.0 (AE2 rv3-beta-1095): 23 of 23.
"""
import argparse
import sys
import time

from bridge import Bridge
from livetest import Body, Report, at, pos, summary, test_port

ap = argparse.ArgumentParser()
ap.add_argument("--out", required=True)
a = ap.parse_args()

BOT = "MeQA"
Y = 201
CELL_POWER = (44, Y, 44)   # creative energy cell
DRIVE = (45, Y, 44)        # ME drive, touching it
CABLE1 = (46, Y, 44)       # glass cable placed against the drive, terminal on its south face
CABLE2 = (47, Y, 44)       # a second cable and terminal of the same network
CABLE3 = (48, Y, 44)       # a third cable, with a crafting terminal
CHEST = (50, Y, 46)        # an ordinary chest next to it all
PART = "appliedenergistics2:item.ItemMultiPart"
CABLE_META, TERMINAL_META, CRAFTING_TERMINAL_META = 16, 380, 360
STONE = "minecraft:cobblestone"
IRON = "minecraft:iron_ingot"

NEW_CELL = "appliedenergistics2:item.ItemBasicStorageCell.1k"
CABLE_BLOCK = "appliedenergistics2:tile.BlockCableBus"

body = Body(BOT, Bridge(), test_port("RCON", 25576), tries=4)
report = Report(a.out, detail_chars=600)
rc, ask, task, containers, check, keep = body.rc, body.ask, body.task, body.containers, report.check, report.keep


def inventory():
    return body.call("bot.status").get("inventory", [])


def carried(item):
    return sum(s.get("count", 0) for s in inventory() if s.get("id") == item)


def stored(terminal, item):
    return next((it["count"] for it in (terminal or {}).get("items", []) if it["id"] == item), 0)


def terminal():
    """The network as its first terminal shows it."""
    return at(containers(CABLE1), CABLE1)


def stones(count):
    return {"id": STONE, "meta": 0, "count": count}


def move(way, container, *items, seconds=60):
    """Deposits or withdraws these items; none given: everything the bot carries but its tools."""
    return task({"type": way, "container": pos(container), **({"items": list(items)} if items else {})}, seconds)


def use(meta, on, side, **more):
    """Puts a part of the kit against a face, as a player's right click does."""
    return task({"type": "use", "item": {"id": PART, "meta": meta}, "on": pos(on), "side": side, **more})


def done(t):
    return t and t.get("state") == "done"


def failed(t, code=None):
    return t and t.get("state") == "failed" and code in (None, (t.get("error") or {}).get("code"))


def fresh_inventory(*gives):
    rc("clear " + BOT)
    for item, count, meta in gives:
        rc(f"give {BOT} {item} {count} {meta}")
    time.sleep(0.4)


def kinds_of(item):
    return [(item, 1, meta) for meta in range(16)]


def set_power(block):
    rc("setblock %d %d %d %s 0 replace" % (*CELL_POWER, block))


try:
    # ---- the arena ----------------------------------------------------------------------------------------------
    body.ensure_online(x=48.5, y=Y + 6, z=47.5)
    body.call("task.cancel")
    rc(f"tp {BOT} 48.5 {Y + 6} 47.5")
    time.sleep(1.5)
    for x in range(40, 55):
        for z in range(40, 51):
            rc(f"setblock {x} {Y - 1} {z} minecraft:stone 0 replace")
            for y in range(Y, Y + 5):
                rc(f"setblock {x} {y} {z} minecraft:air 0 replace")
    rc("cofh killall item")
    set_power("appliedenergistics2:tile.BlockCreativeEnergyCell")
    rc("setblock %d %d %d appliedenergistics2:tile.BlockDrive 0 replace" % DRIVE)
    rc("setblock %d %d %d minecraft:chest 0 replace" % CHEST)
    rc(f"tp {BOT} 46.5 {Y} 47.5")
    time.sleep(1.0)
    keep("blocks", {k: ask("world.block", **pos(p)).get("id") for k, p in (("power", CELL_POWER), ("drive", DRIVE))})

    # The bot builds the rest as a player would: a storage cell into the drive, cables against it, terminals on them.
    fresh_inventory((PART, 2, CABLE_META), (PART, 2, TERMINAL_META), (NEW_CELL, 1, 0))
    keep("kit", inventory())
    t = move("deposit", DRIVE, {"id": NEW_CELL})
    check("a storage cell goes into the ME drive by an ordinary deposit", done(t), summary(t))
    for name, on, cable, how in (
        # Sneaking, as a player does to put something against a block that would otherwise open its screen.
        ("the bot places a cable against the drive", DRIVE, CABLE1, {"sneak": True}),
        ("and a second cable next to it", CABLE1, CABLE2, {}),
    ):
        t = use(CABLE_META, on, "east", **how)
        block = ask("world.block", **pos(cable))
        check(name, block.get("id") == CABLE_BLOCK, {"task": summary(t), "block": block})
    for name, cable in (("first", CABLE1), ("second", CABLE2)):
        keep(f"terminal_{name}_placed", summary(use(TERMINAL_META, cable, "south")))
    time.sleep(2.0)  # the network boots: channels are handed out a moment after the last block joins

    # ---- what the body says about it ------------------------------------------------------------------------------
    found = containers(CABLE1)
    t1, t2 = keep("containers_empty_network", [at(found, CABLE1), at(found, CABLE2)])
    check(
        "both terminals are listed as ME terminals on their south face, lit, of one network",
        t1 and t2 and t1.get("kind") == "me_terminal" == t2.get("kind") and t1.get("side") == "south" and t1.get("online") is True
        and t2.get("online") is True and t1.get("network") and t1.get("network") == t2.get("network"),
        [t1, t2],
    )
    check(
        "only the nearer one carries the list; the other names it",
        t1 and t2 and "sameNetworkAs" not in t1 and t2.get("sameNetworkAs") == pos(CABLE1) and t2.get("items") == [],
        [t1, t2],
    )

    # ---- deposit: a whole stack, then part of a stack -------------------------------------------------------------
    fresh_inventory((STONE, 64, 0), (STONE, 64, 0), (STONE, 64, 0), (STONE, 8, 0), (IRON, 10, 0))
    had = carried(STONE)
    t = move("deposit", CABLE1, stones(100))
    net = stored(terminal(), STONE)
    check("deposit 100 of 200 cobblestone: exactly 100 in the network, 100 still carried", done(t) and net == 100 and carried(STONE) == had - 100, {"task": summary(t), "network": net, "carried": carried(STONE), "had": had})
    check("the iron that was not asked for stayed", carried(IRON) == 10, carried(IRON))

    # ---- the network seen from elsewhere --------------------------------------------------------------------------
    stock = keep("stock", ask("world.stock", **pos(CABLE1), radius=16, items=[{"id": STONE, "meta": 0}, {"id": IRON}]))
    s0 = stock["items"][0]
    check(
        "world.stock finds it in the network once, at the nearest terminal",
        s0["total"] == 100 and len(s0["places"]) == 1 and s0["places"][0].get("kind") == "me_terminal" and at(s0["places"], CABLE1),
        s0,
    )

    # ---- withdraw: a stack and a bit, exact -----------------------------------------------------------------------
    rc(f"tp {BOT} 46.5 {Y} 42.5")  # behind the terminals: it has to walk round to their front
    time.sleep(0.6)
    had = carried(STONE)
    t = move("withdraw", CABLE2, stones(70))
    net = stored(terminal(), STONE)
    where = body.call("bot.status").get("pos")
    check("withdraw 70 through the other terminal, starting behind it: exactly 70 came, 30 left in the network", done(t) and carried(STONE) == had + 70 and net == 30, {"task": summary(t), "network": net, "carried": carried(STONE), "had": had, "stoodAt": where})

    # ---- asking for more than there is ----------------------------------------------------------------------------
    had = carried(STONE)
    t = move("withdraw", CABLE1, stones(500))
    missing = ((t or {}).get("result") or {}).get("missing")
    net = stored(terminal(), STONE)
    check("asking for 500 when 30 are there: the 30 come, the task is done and says 470 are missing", done(t) and carried(STONE) == had + 30 and net == 0 and missing and missing[0].get("count") == 470, {"task": summary(t), "network": net, "carried": carried(STONE)})

    # ---- everything but tools, as a dump ---------------------------------------------------------------------------
    t = move("deposit", CABLE1)
    shown = terminal()
    net_stone, net_iron = stored(shown, STONE), stored(shown, IRON)
    check("deposit without a list: all 200 cobblestone and 10 iron go in", done(t) and net_stone == 200 and net_iron == 10 and carried(STONE) == 0 and carried(IRON) == 0, {"task": summary(t), "stone": net_stone, "iron": net_iron})

    # ---- a full inventory ------------------------------------------------------------------------------------------
    fresh_inventory(*[("minecraft:stick", 64, 0)] * 36)
    t = move("withdraw", CABLE1, stones(5))
    net = stored(terminal(), STONE)
    check("with no room at all: inventory_full, nothing left the network", failed(t, "inventory_full") and net == 200, {"task": summary(t), "network": net})

    # ---- a network with no room: the 1k cell fills up ----------------------------------------------------------------
    # A 1k cell holds 63 kinds at most and two are in it already. 32 more go in; of the next 32 only 29 can.
    fresh_inventory(*kinds_of("minecraft:wool"), *kinds_of("minecraft:stained_hardened_clay"))
    t = move("deposit", CABLE1, seconds=120)
    kinds = (terminal() or {}).get("kinds")
    check("32 more kinds fit into the 1k cell: 34 kinds stored", done(t) and kinds == 34 and not inventory(), {"task": summary(t), "kinds": kinds})
    fresh_inventory(*kinds_of("minecraft:stained_glass"), *kinds_of("minecraft:carpet"))
    before = sum(s.get("count", 0) for s in inventory())
    t = move("deposit", CABLE1, seconds=120)
    after = sum(s.get("count", 0) for s in inventory())
    kinds = (terminal() or {}).get("kinds")
    check("32 kinds more than the cell's 63: container_full, 29 went in, the 3 that did not fit are still carried", failed(t, "container_full") and before == 32 and after == 3 and kinds == 63, {"task": summary(t), "carriedBefore": before, "carriedAfter": after, "kinds": kinds})

    # ---- dark: the power is taken away ------------------------------------------------------------------------------
    set_power("minecraft:air")
    time.sleep(3.0)
    dark = keep("dark", terminal())
    check("without power the terminal is listed as not online, with nothing in it", dark and dark.get("online") is False and dark.get("items") == [], dark)
    fresh_inventory((IRON, 3, 0))
    t = move("withdraw", CABLE1, stones(5))
    check("withdrawing from a dark terminal fails as denied and says why", failed(t, "denied") and "dark" in t["error"].get("message", ""), summary(t))
    t = move("deposit", CABLE1, {"id": IRON})
    check("so does depositing, and the iron stays in hand", failed(t, "denied") and carried(IRON) == 3, {"task": summary(t), "carried": carried(IRON)})
    set_power("appliedenergistics2:tile.BlockCreativeEnergyCell")
    time.sleep(3.0)
    lit = terminal()
    check("with power back the same things are there again", lit and lit.get("online") is True and stored(lit, STONE) == 200, lit)

    # ---- an ordinary chest next to it still works as before ---------------------------------------------------------
    t = move("deposit", CHEST, {"id": IRON, "count": 2})
    chest = at(containers(CHEST, 0), CHEST)
    check("a plain chest beside the network is unaffected: 2 of 3 iron go in", done(t) and stored(chest, IRON) == 2 and carried(IRON) == 1, {"task": summary(t), "chest": chest})

    # ---- carrying a whole source is refused for a network -------------------------------------------------------------
    t = task({"type": "haul", "from": pos(CABLE1), "to": pos(CHEST)})
    net = stored(terminal(), STONE)
    check("haul without a list from a terminal is refused; the network is not emptied", failed(t) and net == 200, {"task": summary(t), "network": net})

    # ---- a few of a stack: the other way of splitting ------------------------------------------------------------------
    fresh_inventory((STONE, 64, 0))
    before = stored(terminal(), STONE)
    t = move("deposit", CABLE1, stones(5))
    net = stored(terminal(), STONE)
    check("deposit 5 of a stack of 64: exactly 5 more in the network, 59 still carried", done(t) and net == before + 5 and carried(STONE) == 59, {"task": summary(t), "before": before, "network": net, "carried": carried(STONE)})

    # ---- a crafting terminal is the same list ---------------------------------------------------------------------------
    fresh_inventory((PART, 1, CABLE_META), (PART, 1, CRAFTING_TERMINAL_META))
    use(CABLE_META, CABLE2, "east")
    use(CRAFTING_TERMINAL_META, CABLE3, "south")
    time.sleep(2.0)
    found = containers(CABLE3)
    t3 = at(found, CABLE3)
    check("a crafting terminal is listed as an ME terminal of the same network", t3 and t3.get("kind") == "me_terminal" and t3.get("online") is True and t3.get("network") == (at(found, CABLE1) or {}).get("network"), t3)
    before = stored(terminal(), STONE)
    t = move("withdraw", CABLE3, stones(7))
    net = stored(terminal(), STONE)
    check("withdraw 7 through the crafting terminal: exactly 7", done(t) and carried(STONE) == 7 and net == before - 7, {"task": summary(t), "before": before, "network": net, "carried": carried(STONE)})
finally:
    report.write()

sys.exit(1 if report.failures else 0)
