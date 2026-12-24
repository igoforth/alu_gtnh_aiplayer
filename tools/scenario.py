#!/usr/bin/env python3
"""End-to-end check of the body mod on the local test instance.

Drives a throwaway bot through the bridge and checks the results in the world itself: after flattening, the
height map must be level; after building, the wall blocks must be there; after moving items, the chests must hold
exactly what was asked. Run with the test server up (tools/testserver start):

    tools/scenario.py            # all scenarios
    tools/scenario.py flatten    # only those whose name contains "flatten"

Uses its own bot ("Scout") and works on fresh ground next to wherever that bot stands, so it can be re-run.
"""
import itertools
import json
import sys
import time

from bridge import Bridge
from livetest import Body, Builder, at, pos, test_port, wait_for

BOT = "Scout"
TINKER = (
    "BaseDurability:3000,TotalDurability:3000,BonusDurability:0,ModDurability:0.0f,Shoddy:0.0f,HarvestLevel:5,"
    "MiningSpeed:700,Attack:4,BaseAttack:4,Damage:0,Broken:0b,Modifiers:0,Unbreaking:2,ToolLevel:1,ToolEXP:0L,HeadEXP:0L"
)

failures = []


def check(name, ok, detail=""):
    print(("  ok    " if ok else "  FAIL  ") + name + ("" if ok else f"  -- {detail}"))
    if not ok:
        failures.append(name)


def outcome(r):
    """What a failed check says about the task it ran."""
    return json.dumps(r.get("error") or r.get("result"))


def failed_with(r, code):
    return r["state"] == "failed" and (r.get("error") or {}).get("code") == code


class Scout(Body):
    def __init__(self):
        super().__init__(BOT, Bridge(), test_port("RCON", 25576), tries=4)

    def status(self):
        return self.call("bot.status")

    def counts(self):
        totals = {}
        for item in self.status()["inventory"]:
            totals[item["id"]] = totals.get(item["id"], 0) + item["count"]
        return totals

    def count(self, item):
        return self.counts().get(item, 0)

    def heights(self, x1, z1, x2, z2):
        return self.call("world.scan", x1=x1, z1=z1, x2=x2, z2=z2)

    def block(self, x, y, z):
        return self.call("world.block", x=x, y=y, z=z).get("id")

    def set_block(self, p, block):
        self.rc("setblock %d %d %d %s" % (*p, block))

    def stand(self, x, y, z):
        self.rc(f"tp {BOT} {x}.5 {y} {z}.5")
        time.sleep(1.5)

    def chest(self, p):
        """{item: count} of the chest at p; nothing when there is none."""
        found = at(self.ask("world.containers", **pos(p), radius=1)["containers"], p)
        return {i["id"]: i["count"] for i in found["items"]} if found else {}

    def move(self, way, chest, item, seconds=120, **count):
        return self.task({"type": way, "container": pos(chest), "items": [{"id": item, **count}]}, seconds)


def prepare(s):
    """A fresh bot with the tools GTNH players dig with, standing on the ground."""
    s.ensure_online()
    s.call("task.cancel")
    time.sleep(1.5)
    have = s.counts()
    for tool, accessory in (("pickaxe", ("Accessory:16,", "RenderAccessory:16,")), ("shovel", ("", "")), ("hatchet", ("", ""))):
        if not have.get(f"TConstruct:{tool}"):
            parts = "Head:16,Handle:16,{}RenderHead:16,RenderHandle:16,{}".format(*accessory)
            s.rc(f"give {BOT} TConstruct:{tool} 1 0 {{InfiTool:{{{parts}{TINKER}}}}}")
    for filler in ("minecraft:dirt", "minecraft:cobblestone"):
        if have.get(filler, 0) < 128:
            s.rc(f"give {BOT} {filler} 64")
            s.rc(f"give {BOT} {filler} 64")
    # Given items appear at the bot's feet and are picked up a moment later.
    pickaxe = wait_for(lambda: s.count("TConstruct:pickaxe"), 8, poll=0.5)
    st = s.status()
    check("bot is online and carries a pickaxe", st["online"] and pickaxe)
    return st["block"]


# What untouched land is made of. A site with anything else in it (a roof, a path, a pipe) is somebody's work:
# flatten digs whatever stands above its level, and a run that started on a roof once took part of it away.
WILD = {"minecraft:air", "minecraft:dirt", "minecraft:grass", "minecraft:stone", "minecraft:sand", "minecraft:gravel",
        "minecraft:sandstone", "minecraft:clay", "minecraft:snow", "minecraft:snow_layer", "minecraft:ice",
        "minecraft:tallgrass", "minecraft:double_plant", "minecraft:red_flower", "minecraft:yellow_flower",
        "minecraft:deadbush", "minecraft:leaves", "minecraft:leaves2", "minecraft:log", "minecraft:log2",
        "minecraft:vine", "minecraft:mycelium", "minecraft:cactus", "minecraft:reeds", "minecraft:brown_mushroom",
        "minecraft:red_mushroom", "minecraft:coal_ore", "minecraft:iron_ore"}


# The same, for what the pack's world generation adds: its plants and trees, its rock and the ore in it.
WILD_MODS = ("BiomesOPlenty:", "gregtech:gt.blockores", "gregtech:gt.blockstones", "gregtech:gt.blockgranites",
             "Thaumcraft:blockMagicalLeaves", "Thaumcraft:blockMagicalLog", "Thaumcraft:blockCustomPlant",
             "Natura:", "TwilightForest:")


def wild(s, x1, z1, size, min_y, max_y):
    box = s.ask("world.blocks", dim=0, x1=x1 - 1, y1=max(1, min_y - 3), z1=z1 - 1,
                x2=x1 + size, y2=min(255, max_y + 12), z2=z1 + size)
    if box.get("unloaded"):
        return False
    return all(p["id"] in WILD or p["id"].startswith(WILD_MODS) for p in box["palette"])


def pick_site(s, origin, size):
    """A size x size square of loaded dry sloping land a short walk from the bot."""
    for ring in range(1, 12):
        for dx, dz in ((1, 0), (0, 1), (-1, 0), (0, -1), (1, 1), (-1, -1), (1, -1), (-1, 1)):
            x1 = origin["x"] + dx * ring * (size + 3)
            z1 = origin["z"] + dz * ring * (size + 3)
            scan = s.heights(x1, z1, x1 + size - 1, z1 + size - 1)
            st = scan["stats"]
            if st["unloaded"] or scan["liquidColumns"] or scan["tileEntities"]:
                continue
            if st["maxY"] - st["minY"] > 8 or st["maxY"] - st["minY"] < 1:
                continue  # want a real slope, but not a cliff
            if not wild(s, x1, z1, size, st["minY"], st["maxY"]):
                continue  # somebody built here: the scenarios dig and fill, so only untouched ground will do
            return x1, z1, scan
    raise RuntimeError("no suitable test site near the bot")


def scenario_goto(s, origin):
    r = s.task({"type": "goto", "x": origin["x"] + 6, "z": origin["z"] + 4}, 90)
    st = s.status()["block"]
    near = abs(st["x"] - (origin["x"] + 6)) <= 1 and abs(st["z"] - (origin["z"] + 4)) <= 1
    check("goto without a height ends next to the target column", r["state"] == "done" and near, json.dumps(r.get("error")))


def scenario_flatten(s, origin):
    size = 6
    x1, z1, before = pick_site(s, origin, size)
    level = before["stats"]["modeY"]
    r = s.task({"type": "flatten", "x1": x1, "z1": z1, "x2": x1 + size - 1, "z2": z1 + size - 1, "y": level, "maxFillDepth": 8}, 900)
    after = s.heights(x1, z1, x1 + size - 1, z1 + size - 1)
    flat = all(h == level for row in after["heights"] for h in row)
    check("flatten finishes", r["state"] == "done", outcome(r))
    check("every column of the flattened square is at the requested level", flat, f"level {level}, heights {after['heights']}")
    return x1, z1, level, size


def scenario_build(s, pad):
    x1, z1, level, size = pad
    y = level + 1
    xs, zs = (x1 + 1, x1 + 4), (z1 + 1, z1 + 4)
    room = {"x1": xs[0], "y1": y, "z1": zs[0], "x2": xs[1], "y2": y + 2, "z2": zs[1]}

    def standing():
        """The blocks of the room as they are: its walls, and what is inside them."""
        walls, inside = set(), set()
        for yy, x, z in itertools.product(range(y, y + 3), range(xs[0], xs[1] + 1), range(zs[0], zs[1] + 1)):
            (walls if x in xs or z in zs else inside).add(s.block(x, yy, z))
        return walls, inside

    r = s.task({"type": "fill", **room, "item": "minecraft:cobblestone", "shape": "walls"}, 300)
    walls, inside = standing()
    check("fill with shape walls places every wall block", r["state"] == "done" and walls == {"minecraft:cobblestone"}, json.dumps(r.get("result")))
    # Snow settling inside while the walls go up is weather, not the bot's doing.
    check("the inside of the walls stays empty", inside <= {"minecraft:air", "minecraft:snow_layer"})
    r = s.task({"type": "clear", **room}, 300)
    walls, inside = standing()
    gone = walls | inside == {"minecraft:air"}
    check("clear removes the walls again", r["state"] == "done" and gone, outcome(r))


def scenario_items(s, pad):
    x1, z1, level, size = pad
    y = level + 1
    a = (x1, y, z1)
    b = (x1 + size - 1, y, z1 + size - 1)
    for chest in (a, b):
        s.set_block(chest, "minecraft:chest")
    time.sleep(0.5)
    before = s.counts()
    cobble, dirt = before.get("minecraft:cobblestone", 0), before.get("minecraft:dirt", 0)
    r = s.move("deposit", a, "minecraft:cobblestone", count=70)
    check("deposit puts exactly the asked number into the chest",
          r["state"] == "done" and s.chest(a).get("minecraft:cobblestone") == 70
          and s.count("minecraft:cobblestone") == cobble - 70, outcome(r))
    r = s.task({"type": "withdraw", "container": pos(a),
               "items": [{"id": "minecraft:cobblestone", "count": 7}, {"id": "minecraft:diamond", "count": 2}]}, 120)
    missing = (r.get("result") or {}).get("missing") or []
    check("withdraw takes exactly the asked number and reports what the chest lacks",
          r["state"] == "done" and s.chest(a).get("minecraft:cobblestone") == 63
          and s.count("minecraft:cobblestone") == cobble - 63
          and [m["id"] for m in missing] == ["minecraft:diamond"], json.dumps(r.get("result")))
    r = s.task({"type": "haul", "from": pos(a), "to": pos(b)}, 180)
    check("haul empties one chest into the other and leaves the bot's own items alone",
          r["state"] == "done" and not s.chest(a) and s.chest(b).get("minecraft:cobblestone") == 63
          and s.count("minecraft:dirt") == dirt, json.dumps(r.get("result")))
    s.move("withdraw", b, "minecraft:cobblestone")
    for chest in (a, b):
        s.set_block(chest, "minecraft:air")


def scenario_homes(s, pad):
    x1, z1, level, size = pad
    out = s.call("bot.command", command="sethome scenario")["output"]
    check("sethome is accepted by the server", any("scenario" in line for line in out), str(out))
    s.task({"type": "goto", "x": x1 + size + 6, "z": z1 + size + 6}, 120)
    r = s.task({"type": "home", "name": "scenario"}, 30)
    st = s.status()["block"]
    check("home teleports back onto the pad", r["state"] == "done" and x1 - 1 <= st["x"] <= x1 + size and z1 - 1 <= st["z"] <= z1 + size, json.dumps(r))
    r = s.task({"type": "home", "name": "no-such-home"}, 30)
    check("an unknown home fails with the server's message", failed_with(r, "invalid"), json.dumps(r.get("error")))
    s.call("bot.command", command="delhome scenario")


def scenario_no_tool(s, pad):
    """Without a usable pickaxe, stone must not be pounded on bare-handed: the task says what is missing."""
    x1, z1, level, size = pad
    chest, stone = (x1 + 2, level + 1, z1 + 2), (x1, level + 1, z1)
    s.set_block(chest, "minecraft:chest")
    s.set_block(stone, "minecraft:stone")
    time.sleep(0.5)
    s.move("deposit", chest, "TConstruct:pickaxe", 60)
    r = s.task({"type": "dig", "blocks": [{"x": x1, "y": level + 1, "z": z1}]}, 120)
    ok = failed_with(r, "no_tool") and s.block(*stone) == "minecraft:stone"
    check("digging stone without a pickaxe fails with no_tool and leaves the block", ok, outcome(r))
    s.move("withdraw", chest, "TConstruct:pickaxe", 60)
    r = s.task({"type": "dig", "blocks": [{"x": x1, "y": level + 1, "z": z1}]}, 120)
    check("with the pickaxe back, the same dig succeeds", r["state"] == "done" and s.block(*stone) == "minecraft:air", outcome(r))
    s.set_block(chest, "minecraft:air")


def scenario_safety(s, pad):
    """Things a mistaken or manipulated brain must not be able to do through the bridge."""
    for text in ("/sethome hacked1", "/ /sethome hacked2", "\u00a7/sethome hacked3", "x" * 100 + "/sethome hacked4"):
        s.call("bot.chat", message=text)
    time.sleep(6)
    homes = " ".join(s.call("bot.command", command="home list")["output"])
    check("chat text is never run as a command, however it is dressed up", "hacked" not in homes, homes)

    def refusal(method, **params):
        """The error a call is refused with; nothing when it goes through."""
        try:
            s.call(method, **params)
        except RuntimeError as exc:
            return str(exc)

    for command in ("gamemode 1", "team leave", "op " + BOT):
        check(f"command outside the allow list is refused: {command}", (refusal("bot.command", command=command) or "").startswith("denied"))
    r = s.task({"type": "goto", "x": s.status()["block"]["x"] + 5000, "z": 0}, 30)
    check("a destination kilometres away is refused instead of walked to",
          failed_with(r, "unreachable"), outcome(r))
    refused = refusal("task.start", task={"type": "clear", "x1": -1500000000, "y1": 60, "z1": 0, "x2": 1500000000, "y2": 60, "z2": 0})
    if not refused:
        s.call("task.cancel")
    check("a box with absurd coordinates is rejected up front", refused)
    refused = refusal("bot.spawn", name="Skinny", skin={"value": "abc"})
    if not refused:
        remove(s, "Skinny")
    check("a skin without a signature is rejected", refused)


def remove(s, bot):
    for method in ("bot.despawn", "bot.remove"):
        s.call(method, bot=bot)


def nav_pad(s, origin):
    """A level 16x16 stone floor on untouched land near the bot, with nothing above it: room for the walking fixtures."""
    x1, z1, scan = pick_site(s, origin, 14)
    level = scan["stats"]["maxY"] + 1
    b = Builder()
    xs, zs = range(x1 - 1, x1 + 15), range(z1 - 1, z1 + 15)
    b.box(xs, [level], zs, "minecraft:stone")
    b.box(xs, range(level + 1, level + 11), zs, "minecraft:air")
    return b, x1, level + 1, z1


def scenario_nav(s, origin):
    """Walking where a house's owner walks: through a door over a stair threshold, up a ladder, up a stairwell; and
    saying so, without stacking anything, when a destination cannot be stood on or reached without climbing blocks."""
    b, x1, f, z1 = nav_pad(s, origin)
    stone, air = "minecraft:stone", "minecraft:air"

    def room(x, z, height):
        """Stone walls around an empty 3x3, with its north-west corner here."""
        b.box(range(x, x + 5), range(f, f + height), range(z, z + 5), stone)
        b.box(range(x + 1, x + 4), range(f, f + height), range(z + 1, z + 4), air)

    # A: a 5x5 room (walls two high, a roof) whose only doorway, in the north wall, has a door and a stair outside it
    # as its threshold: the cell above that stair is the only way in.
    room(x1, z1 + 2, 2)
    b.box(range(x1, x1 + 5), [f + 2], range(z1 + 2, z1 + 7), stone)
    b.box([x1 + 2], [f, f + 1], [z1 + 2], air)
    b.put(x1 + 2, f, z1 + 2, "minecraft:wooden_door", 3)
    b.put(x1 + 2, f + 1, z1 + 2, "minecraft:wooden_door", 8)
    stair = (x1 + 2, f - 1, z1 + 1)
    b.put(*stair, "minecraft:spruce_stairs", 2)
    # B: a ladder up a stone column to a platform four blocks up.
    b.box([x1 + 12], range(f, f + 5), [z1 + 2], stone)
    b.box(range(x1 + 10, x1 + 13), [f + 4], range(z1 + 1, z1 + 4), stone)
    b.box([x1 + 11], range(f, f + 5), [z1 + 2], "minecraft:ladder", 4)
    # C: a stairwell, walls on both sides and air under the steps: four spruce stairs, all facing /2, up to an upper
    # floor (the case dev-place built: with the stairs taken for obstacles the bot could only stack its way up).
    b.box([x1 + 6, x1 + 8], range(f, f + 5), range(z1 + 5, z1 + 10), stone)
    for k in range(4):
        b.put(x1 + 7, f + k, z1 + 6 + k, "minecraft:spruce_stairs", 2)
    b.box(range(x1 + 5, x1 + 10), [f + 3], range(z1 + 10, z1 + 13), "minecraft:planks", 1)
    # D: a stone room with no way in, standing on dirt (natural ground the bot may dig through on a walk). The bot
    # once dug down beside such a house and tunnelled under its floor, only to end up below where it was going.
    b.box(range(x1 - 1, x1 + 6), range(f - 4, f), range(z1 + 8, z1 + 15), "minecraft:dirt")
    # Walls five high, so that its roof is no nearer to the bot than the ground outside (the stairwell's upper floor
    # is next to it).
    room(x1, z1 + 9, 5)
    b.box(range(x1, x1 + 5), [f - 1, f + 5], range(z1 + 9, z1 + 14), stone)
    # E: a stone pillar three high, nothing to climb it by; F, another, for someone to stand on; G, a column seven
    # high whose top is out of reach from the ground.
    b.box([x1 + 12], range(f, f + 3), [z1 + 11, z1 + 7], stone)
    b.box([x1 + 14], range(f, f + 7), [z1 + 13], stone)
    b.close()
    s.call("bot.configure", settings={"invulnerable": True})
    s.stand(x1 + 2, f, z1)

    def placed_here():
        found = s.ask("world.blocks", dim=0, x1=x1 - 1, y1=f, z1=z1 - 1, x2=x1 + 14, y2=f + 8, z2=z1 + 14)
        return sum(r for i, r in zip(found["runs"][0::2], found["runs"][1::2])
                   if found["palette"][i] and found["palette"][i]["id"] in ("minecraft:dirt", "minecraft:cobblestone"))

    def is_at(*p):
        return s.status()["block"] == pos(p)

    def point_at_stair():
        s.call("bot.look", **pos(stair))
        s.ask("world.player", name=BOT)

    def truthful(listed):
        """Whether each climbing block is said to stand exactly if it does."""
        return all((s.block(c["x"], c["y"], c["z"]) == c["id"]) == c["standing"] for c in listed)

    def walk(x, y, z, **more):
        return s.task({"type": "goto", "x": x, "y": y, "z": z, "range": 0, "yRange": 0, "climb": False, **more}, 180)

    def clean(r):
        res = r.get("result") or {}
        return r["state"] == "done" and res.get("dy") == 0 and "climbingBlocks" not in res and "dugOnTheWay" not in res

    # Something traces a ray through the threshold stair, as a player pointing at it does: since then every spruce
    # stair keeps the bounds of an eighth of a block until an entity bumps into one.
    point_at_stair()
    r = walk(x1 + 2, f, z1 + 4)
    check("through a door whose threshold stair was just pointed at: in, at the height asked, nothing dug or stacked",
          clean(r) and is_at(x1 + 2, f, z1 + 4), outcome(r))
    point_at_stair()
    r = walk(x1 + 2, f, z1)
    check("and out again the same way", clean(r) and is_at(x1 + 2, f, z1), outcome(r))

    r = walk(x1 + 10, f + 5, z1 + 1)
    check("up a ladder onto a platform, no blocks stacked", clean(r) and is_at(x1 + 10, f + 5, z1 + 1) and placed_here() == 0,
          outcome(r))
    s.call("bot.configure", settings={"invulnerable": False})
    health = s.status()["health"]
    r = walk(x1 + 9, f, z1 + 2)
    check("down the ladder again when a five-block drop would hurt", clean(r) and is_at(x1 + 9, f, z1 + 2) and s.status()["health"] == health,
          outcome(r))
    s.call("bot.configure", settings={"invulnerable": True})

    r = walk(x1 + 7, f + 4, z1 + 11)
    check("up a stairwell of four stairs to the floor above, no blocks stacked",
          clean(r) and is_at(x1 + 7, f + 4, z1 + 11) and placed_here() == 0, outcome(r))

    started = time.time()
    r = walk(x1 + 7, f + 4, z1 + 7)
    err = r.get("error") or {}
    check("a destination over the stairwell's open hole fails at once and says there is nothing to stand on",
          failed_with(r, "unreachable")
          and err.get("message", "").startswith("nothing to stand on at the destination")
          and (err.get("detail") or {}).get("below", {}).get("id") == "minecraft:air"
          and time.time() - started < 5 and placed_here() == 0, json.dumps(r))

    s.stand(x1 + 2, f, z1 + 7)
    # Without yRange the feet may end two blocks off the height asked for, which makes the dirt under the floor look
    # nearer than the ground outside the wall: the case of the house.
    r = s.task({"type": "goto", "x": x1 + 2, "y": f, "z": z1 + 11, "range": 0, "climb": False}, 180)
    res = r.get("result") or {}
    check("into a room with no way in: unreachable, and nothing dug on the way (no tunnel under its floor)",
          failed_with(r, "unreachable") and "dugOnTheWay" not in res
          and s.status()["block"]["y"] >= f, json.dumps(r))

    r = walk(x1 + 12, f + 3, z1 + 11)
    err = r.get("error") or {}
    check("the top of a bare pillar without climb: unreachable, says how many stacked blocks would do it, stacks none",
          failed_with(r, "unreachable")
          and (err.get("detail") or {}).get("climbingBlocksWouldTake", 0) >= 1 and placed_here() == 0, json.dumps(r))
    r = walk(x1 + 12, f + 3, z1 + 11, climb=True, takeBack=True)
    res = r.get("result") or {}
    listed = res.get("climbingBlocks") or []
    check("with climb and takeBack: there, every block it stacked listed, and each said to stand only if it does",
          r["state"] == "done" and is_at(x1 + 12, f + 3, z1 + 11) and len(listed) >= 1 and truthful(listed)
          and placed_here() == sum(1 for c in listed if c["standing"]), json.dumps(res))

    # Following someone who stands on top of F: without climb the bot cannot keep up and says so where its task
    # says what it is doing; with climb it stacks a block beside the pillar and is there.
    other = "Perch"
    s.ask("bot.spawn", name=other, x=x1 + 12, y=f + 3, z=z1 + 7)
    s.call("bot.configure", bot=other, settings={"invulnerable": True})
    s.stand(x1 + 10, f, z1 + 7)
    before = placed_here()

    trace = []

    def note_of(task):
        return (task.get("progress") or {}).get("note", "")

    def follow(climb, until, seconds=40):
        s.call("task.start", task={"type": "follow", "player": other, "distance": 2, "climb": climb})
        deadline = time.time() + seconds
        trace.clear()
        while time.time() < deadline:
            seen = s.call("task.list")["active"] or {}
            step = (*s.status()["block"].values(), note_of(seen))
            if step not in trace[-1:]:
                trace.append(step)
            if until(seen):
                break
            time.sleep(0.25)
        s.call("task.cancel")
        time.sleep(0.5)
        return seen, s.call("task.list")["recent"][0]

    seen, _ = follow(False, lambda task: "stacking blocks" in note_of(task))
    check("following someone up on a pillar without climb: it says it cannot keep up without stacking blocks, stacks none",
          "cannot reach Perch right now: no way there without stacking blocks to climb on" in note_of(seen)
          and placed_here() == before and s.status()["block"]["y"] == f, json.dumps(seen))

    def up_beside(_a):
        # Standing (not in the middle of a jump) up on a block of its own, within the distance asked of the pillar
        # and at most two below its top.
        st = s.status()
        me = st["block"]
        return st["onGround"] and me["y"] >= f + 1 and (me["x"] - (x1 + 12)) ** 2 + (me["z"] - (z1 + 7)) ** 2 <= 4
    # From a corner of the pillar: mid-jump the bot is nearer someone above than on landing, and the follow took
    # that for close enough, stopped the walk and threw away the block it was about to put under itself.
    s.stand(x1 + 11, f, z1 + 6)
    seen, ended = follow(True, up_beside)
    res = ended.get("result") or {}
    listed = res.get("climbingBlocks") or []
    now = placed_here()
    check("with climb it keeps up, and when stopped its result lists the blocks it stacked",
          up_beside(None) and len(listed) >= 1 and now == before + len(listed),
          json.dumps({"ended": ended, "at": s.status()["block"], "stacked": now - before, "pillar": [x1 + 12, f + 3, z1 + 7],
                      "them": s.call("bot.status", bot=other)["block"], "trace": trace[-12:]}))
    remove(s, other)

    # An area task that has to climb to place a block (place_blocks, on top of G): every climbing block it put down is listed,
    # each with whether it still stands and whether the task took it down, and what did not come back into the
    # inventory is counted (feedback f25: a blueprint for one iron bar said only "removed 6", and 5 dirt were gone).
    s.stand(x1 + 12, f, z1 + 13)
    had = s.count("minecraft:dirt")
    r = s.task({"type": "place", "blocks": [{"x": x1 + 14, "y": f + 7, "z": z1 + 13, "item": "minecraft:cobblestone"}]}, 240)
    res = r.get("result") or {}
    listed = res.get("climbingBlocks") or []
    # The dirt carried: each block stacked takes one, each taken down gives one back unless it is counted as not
    # picked up (more can come back: the sweep after taking them down picks up whatever lies there).
    taken = sum(1 for c in listed if c.get("takenDown")) + len(res.get("olderClimbingBlocksTakenDown") or [])
    accounted = s.count("minecraft:dirt") - had >= -len(listed) + taken - res.get("climbingBlockDropsNotPickedUp", 0)
    check("an area task that climbed: each climbing block listed, said standing or taken down as it is, none counted as removed, "
          "and any that did not come back into the inventory counted",
          r["state"] == "done" and s.block(x1 + 14, f + 7, z1 + 13) == "minecraft:cobblestone" and len(listed) >= 1 and truthful(listed)
          and all(c.get("takenDown") is True or c["standing"] for c in listed) and res.get("removed") == 0 and accounted,
          json.dumps({"result": res, "dirtBefore": had, "dirtAfter": s.count("minecraft:dirt")}))


SCENARIOS = {
    "goto": scenario_goto, "nav": scenario_nav, "flatten": scenario_flatten, "build": scenario_build, "items": scenario_items,
    "homes": scenario_homes, "no_tool": scenario_no_tool, "safety": scenario_safety,
}


def main():
    only = sys.argv[1] if len(sys.argv) > 1 else ""
    s = Scout()
    print("prepare")
    where = prepare(s)
    for name, scenario in SCENARIOS.items():
        # The ones after it work on the square that flatten makes.
        if only and only not in name and not (name == "flatten" and only not in ("goto", "nav")):
            continue
        print(name)
        made = scenario(s, where)
        if name == "flatten":
            where = made
    info = s.ask("server.info")
    print(f"server: {info['tps']} tps, {info['tickMs']} ms per tick")
    if failures:
        print(f"{len(failures)} check(s) failed: " + "; ".join(failures))
        return 1
    print("all checks passed")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, OSError, TimeoutError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(2)
