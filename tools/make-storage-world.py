#!/usr/bin/env python3
"""Writes the storage-counting arena straight into the test instance's save, before the server starts.

  python tools/make-storage-world.py            (testserver/world must not exist yet)
  python tools/make-storage-world.py --replace  (deletes testserver/world first: only ever the test instance's)

The world is a new flat one. Its level.dat is the source instance's (read only, never written), so that block and
item ids are the ones the pack's mods were given there; only the generator, the seed, the spawn and the name are
changed. Then the arena's chunks are written whole, at y=200..201, already holding what the checks need:

  ME network A: creative energy cell, drive with a 1k cell, six cables; its terminal on the south face of the first
  cable, storage buses (priority -1, so the network fills its own cell first) on the north faces of the others,
  facing a GregTech super chest (300 cobblestone), a JABBA barrel (100 iron), an ender chest (white/white/white,
  global; its twin stands at x=95), a Storage Drawers controller (its drawer north of it holds 50 redstone, a
  controller slave west of that) and the ME interface of network B (power, drive with a 1k cell, a cable with a
  terminal).

  Network B's buses (on three more cables east of its terminal) face one half of a double chest (64 coal; 36 in the
  other half), an AE sky stone chest (25 emeralds) and the interface of network C, which has no terminal and whose own
  bus faces a chest of 15 glowstone dust.

  East of x=100, six more arenas, each with networks of its own: an ME chest read by another network's bus; a
  GregTech output bus behind a bus; a chain of three networks (the middle one without a terminal); a loop of three
  networks; two networks whose buses face ender chests of one colour; and two networks that read each other. Then
  buses that read nothing (an insert-only bus on an interface, a fluid storage bus on a GregTech bus), an interface
  block and an interface part left without a channel, and a network that reaches ender chests in the Nether through a
  quantum bridge; and an interface set to keep lapis, faced by another network's bus.

What a player puts into the networks and the ender chest is left to tools/live-storage-counts.py (ordinary deposits).
"""
import argparse
import os
import shutil
import sys

import nbt
from bridge import ROOT, local_env
from nbt import Byte, ByteArray, Int, IntArray, List, Long, Short

ap = argparse.ArgumentParser()
ap.add_argument("--replace", action="store_true", help="delete the test instance's world first")
a = ap.parse_args()

SOURCE = local_env("AIPLAYER_SOURCE_INSTANCE")
TS = os.path.join(ROOT, "testserver")
WORLD = os.path.join(TS, "world")
if not SOURCE or not os.path.isfile(os.path.join(SOURCE, "world", "level.dat")):
    sys.exit("AIPLAYER_SOURCE_INSTANCE (tools/local.env) must name an instance with a world: its level.dat gives the ids")
if not os.path.isdir(os.path.join(TS, "mods")):
    sys.exit("no test instance: run tools/testserver setup first")
if os.path.exists(WORLD):
    if not a.replace:
        sys.exit("testserver/world exists: give --replace to build a new one")
    shutil.rmtree(WORLD)

# ---- level.dat: the source's ids, a new flat world ---------------------------------------------------------------
level = nbt.read_file(os.path.join(SOURCE, "world", "level.dat"))
d = level["Data"]
d["generatorName"] = "flat"
d["generatorOptions"] = ""
d["generatorVersion"] = Int(0)
d["RandomSeed"] = Long(20261130)
d["LevelName"] = "world"
d["SpawnX"], d["SpawnY"], d["SpawnZ"] = Int(64), Int(4), Int(70)
d["Time"] = Long(0)
d["DayTime"] = Long(6000)
d["raining"], d["thundering"] = Byte(0), Byte(0)
d["GameRules"]["doDaylightCycle"] = "false"
d["GameRules"]["doMobSpawning"] = "false"
d.pop("Player", None)
os.makedirs(os.path.join(WORLD, "region"))
nbt.write_file(os.path.join(WORLD, "level.dat"), level)

registry = {e["K"]: e["V"].v for e in level["FML"]["ItemData"]}


def block(name):
    return registry["\x01" + name]


def item(name):
    return registry["\x02" + name]


def stack(name, meta=0, count=1, **extra):
    return {"id": Short(item(name)), "Count": Byte(count), "Damage": Short(meta), **extra}


# ---- the arena ---------------------------------------------------------------------------------------------------
Y = 201
# Per world (0 the overworld, -1 the Nether): (x, y, z) -> (block id, meta), and (x, y, z) -> tile entity compound.
WORLDS = {0: ({}, {}), -1: ({}, {})}


def at(p):
    return {axis: Int(v) for axis, v in zip("xyz", p)}


def put(p, name, meta=0, dim=0, **tile):
    """A block with its tile entity."""
    blocks, tiles = WORLDS[dim]
    blocks[p] = (block(name), meta)
    tiles[p] = {**tile, **at(p)}


def floor(xs, y, zs, dim=0):
    for x in xs:
        for z in zs:
            WORLDS[dim][0][(x, y, z)] = (block("minecraft:stone"), 0)

PART = "appliedenergistics2:item.ItemMultiPart"
CABLE, TERMINAL, STORAGE_BUS = 16, 380, 220
CELL = "appliedenergistics2:item.ItemBasicStorageCell.1k"
DOWN, UP, NORTH, SOUTH, WEST, EAST, CENTRE = range(7)


def cable_bus(parts):
    """A cable (in the centre) with parts on faces: {face ordinal: (part meta, part data)}, or (part item, meta, data)
    for a part of another mod."""
    t = {"hasRedstone": Int(2), "def:%d" % CENTRE: stack(PART, CABLE), "extra:%d" % CENTRE: {}}
    for side, part in parts.items():
        item, meta, data = part if len(part) == 3 else (PART,) + tuple(part)
        t["def:%d" % side] = stack(item, meta)
        t["extra:%d" % side] = data
    return t


def ae(p, name, dim=0, **tile):
    """An Applied Energistics block; its tile entity goes by the same name."""
    put(p, "appliedenergistics2:tile." + name, dim=dim, id=name, **tile)


def power(p, dim=0):
    ae(p, "BlockCreativeEnergyCell", dim)


def interface(p):
    ae(p, "BlockInterface")


def drive(p):
    ae(p, "BlockDrive", priority=Int(0), inv={"item0": stack(CELL)})


def cable(p, parts=None, dim=0):
    ae(p, "BlockCableBus", dim, **cable_bus(parts or {}))


def slots(key, stacks, number):
    return List([dict(s, **{key: number(i)}) for i, s in enumerate(stacks)], 10)


def chest(p, *stacks, dim=0):
    put(p, "minecraft:chest", dim=dim, id="Chest", Items=slots("Slot", stacks, Byte))


def ender_chest(p, colours=0, dim=0):
    put(p, "EnderStorage:enderChest", dim=dim, id="Ender Chest", freq=Int(colours), owner="global")


def gt_machine(p, machine, facing, *stacks, **more):
    """A GregTech machine, idle and unpowered."""
    zeros = ("mColor", "mActive", "mWorks", "mWasShutdown", "mInputDisabled", "mOutputDisabled", "mOtherUpgrades",
             "mLockUpgrade", "mMuffler", "mLightValue", "mRedstone")
    put(p, "gregtech:gt.blockmachines", 1, **{
        "id": "BaseMetaTileEntity", "mID": Int(machine), "nbtVersion": Int(509054265), "mFacing": Short(facing),
        "Inventory": slots("IntSlot", stacks, Int), "mRedstoneSided": ByteArray(6),
        "mStoredEnergy": Long(0), "mStoredSteam": Long(0), **dict.fromkeys(zeros, Byte(0)), **more})


def gt_output_bus(p, facing, *stacks):
    gt_machine(p, 81, facing, *stacks, mWorks=Byte(1))


BUS = (STORAGE_BUS, {"priority": Int(-1)})
TERM = (TERMINAL, {})
floor(range(58, 76), Y - 1, range(53, 64))
floor(range(93, 98), Y - 1, range(58, 63))

# Network A.
power((60, Y, 60))
drive((61, Y, 60))
cable((62, Y, 60), {SOUTH: TERM})
for x in range(63, 68):
    cable((x, Y, 60), {NORTH: BUS})

# What the buses face.
gt_machine((63, Y, 59), 135, NORTH, mItemStack=stack("minecraft:cobblestone"), mItemCount=Int(300), mDisableFilter=Byte(0), mVoidOverflow=Byte(0))
put((64, Y, 59), "JABBA:barrel", **{
    "id": "TileEntityBarrel", "version": Int(5), "rotation": Int(2), "orientation": Int(2), "structural": Int(0),
    "coreUpgrades": IntArray(), "sideUpgrades": IntArray([0] * 6), "sideMeta": IntArray([0] * 6), "nStorageUpg": Int(0),
    **dict.fromkeys(("creative", "ender", "redstone", "hopper", "linked", "void", "nticks", "ticking"), Byte(0)), "bspaceid": Int(-1),
    "storage": {"upgCapacity": Int(0), "amount": Int(100), "maxstacks": Int(64), "current_item": stack("minecraft:iron_ingot", count=0)},
})
ender_chest((65, Y, 59))
ender_chest((95, Y, 60))
put((66, Y, 59), "StorageDrawers:controller", id="StorageDrawers:tileController", Dir=Byte(SOUTH))
# Cap: stacks per drawer (a full single drawer holds 32); without it the drawer holds nothing.
put((66, Y, 58), "StorageDrawers:fullDrawers1", id="StorageDrawers:tileDrawersStandard", Dir=Byte(NORTH), Cap=Int(32),
    Slots=List([{"Count": Int(50), "ItemStack": stack("minecraft:redstone")}], 10))
put((65, Y, 58), "StorageDrawers:controllerSlave", id="StorageDrawers:tileControllerSlave", Controller=at((66, Y, 59)))

# Network B, reached by A through its interface.
interface((67, Y, 59))
power((67, Y, 58))
drive((68, Y, 58))
cable((69, Y, 58), {SOUTH: TERM})

# More of network B (A has no channels left: a network without a controller has eight): cables east of its terminal,
# with buses on their north faces.
for x in range(70, 73):
    cable((x, Y, 58), {NORTH: BUS})

# A double chest: the bus faces one half (64 coal), the other half (36 coal) is one block further on.
chest((70, Y, 57), stack("minecraft:coal", count=64))
chest((70, Y, 56), stack("minecraft:coal", count=36))
# An AE block that is only an inventory: a sky stone chest (25 emeralds).
ae((71, Y, 57), "BlockSkyChest", inv={"item0": stack("minecraft:emerald", count=25)})
# Network C, with no terminal: its interface faces B's bus; its own bus faces a chest of 15 glowstone dust.
interface((72, Y, 57))
power((72, Y, 56))
cable((72, Y, 55), {EAST: (STORAGE_BUS, {"priority": Int(0)})})
chest((73, Y, 55), stack("minecraft:glowstone_dust", count=15))

# ---- east of x=100: networks of their own, each for one way a bus reaches items (see the module doc) -------------
floor(range(100, 142), Y - 1, range(56, 74))

# 1. An ME chest. Network D keeps its items in the cell of an ME chest (front up: a bus on any side reads it) and
#    has a bus of its own on a chest of 50 quartz; its terminal is three cables away. Network M's bus faces the ME
#    chest from the north.
power((102, Y, 60))
ae((103, Y, 60), "BlockChest", orientation_forward="UP", orientation_up="NORTH", priority=Int(0), inv={"item1": stack(CELL)})
cable((104, Y, 60), {EAST: BUS})
chest((105, Y, 60), stack("minecraft:quartz", count=50))
for z in (61, 62):
    cable((104, Y, z))
cable((104, Y, 63), {EAST: TERM})
cable((103, Y, 59), {SOUTH: BUS, WEST: TERM})
power((103, Y, 58))

# 2. A GregTech output bus (LV, its front towards the bus) holding 30 flint, faced by network G's bus.
power((110, Y, 60))
cable((111, Y, 60), {SOUTH: TERM, NORTH: BUS})
gt_output_bus((111, Y, 59), SOUTH, stack("minecraft:flint", count=30))

# 3. A chain: network P's bus faces the interface of Q (no terminal), whose bus faces the interface of R; R keeps
#    the items in its drive.
power((116, Y, 60))
cable((117, Y, 60), {SOUTH: TERM, EAST: BUS})
interface((118, Y, 60))
power((119, Y, 60))
cable((120, Y, 60), {EAST: BUS})
interface((121, Y, 60))
power((122, Y, 60))
drive((123, Y, 60))
cable((124, Y, 60), {SOUTH: TERM})

# 4. A loop: network LA (a terminal, no storage of its own) reads LB, LB reads LC, LC (with the drive) reads LA
#    back through LA's interface.
power((128, Y, 60))
cable((129, Y, 60), {SOUTH: TERM, EAST: BUS})
interface((128, Y, 59))
interface((130, Y, 60))
power((131, Y, 60))
cable((132, Y, 60), {EAST: BUS})
interface((133, Y, 60))
power((134, Y, 60))
drive((134, Y, 59))
for x in range(129, 135):
    cable((x, Y, 58))
cable((128, Y, 58), {SOUTH: BUS})

# 5. Two networks, F and H, whose terminals stand two blocks apart and whose buses face ender chests of one other
#    colour (orange, orange, orange) four blocks south of them.
for x, cell_x in ((136, 135), (138, 139)):
    power((cell_x, Y, 66))
    cable((x, Y, 66), {NORTH: TERM})
    for z in (67, 68):
        cable((x, Y, z))
    cable((x, Y, 69), {SOUTH: BUS})
    ender_chest((x, Y, 70), 0x111)

# 6. Two networks that read each other: MA's bus faces MB's interface and MB's bus faces MA's. Each has a drive and
#    a terminal; MB's cables go round south of MA's so that the two never touch.
power((103, Y, 66))
drive((104, Y, 66))
cable((105, Y, 66), {NORTH: TERM, EAST: BUS})
interface((103, Y, 67))
interface((106, Y, 66))
power((107, Y, 66))
drive((108, Y, 66))
cable((109, Y, 66), {NORTH: TERM})
cable((107, Y, 67))
for x in range(104, 108):
    cable((x, Y, 68))
cable((103, Y, 68), {NORTH: BUS})

# Buses that read nothing (arenas 7 and 8): an insert-only storage bus, and AE2 Fluid Crafting's fluid storage bus.
BUS_WRITE = (STORAGE_BUS, {"priority": Int(-1), "ACCESS": "WRITE"})
FLUID_BUS = ("ae2fc:part_fluid_storage_bus", 0, {"priority": Int(-1)})

# 7. Network W: an insert-only bus on R's interface (arena 3), from the south. It shows W nothing of R.
power((121, Y, 62))
cable((121, Y, 61), {NORTH: BUS_WRITE, EAST: TERM})

# 8. Network FB: a fluid storage bus on a GregTech output bus holding 20 sugar. It reads no items there.
power((113, Y, 66))
cable((114, Y, 66), {NORTH: TERM, EAST: FLUID_BUS})
gt_output_bus((115, Y, 66), WEST, stack("minecraft:sugar", count=20))

# 9. Network X, with a controller, whose interface gets no channel: the cable to it carries eight, and the eight
#    storage buses (facing nothing) on the two cables before it are nearer the controller. Network Z's bus faces
#    that interface. X's drive and terminal sit on faces of the controller of their own.
ae((102, Y, 72), "BlockController")
power((101, Y, 72))
drive((102, Y, 71))
cable((102, Y, 73), {WEST: TERM})
for x in (103, 104):
    cable((x, Y, 72), {UP: BUS, DOWN: BUS, NORTH: BUS, SOUTH: BUS})
#    The cable after them carries an interface part (north face), left without a channel too; network Z2's bus faces it.
INTERFACE_PART = 440
cable((105, Y, 72), {NORTH: (INTERFACE_PART, {})})
interface((106, Y, 72))
cable((107, Y, 72), {WEST: BUS, NORTH: TERM})
power((108, Y, 72))
cable((105, Y, 71), {SOUTH: BUS, WEST: TERM})
power((105, Y, 70))

# 10. A network across worlds: a quantum bridge from here (network X2, with a terminal) to the Nether, where two
#     buses of the same network face two ender chests of one colour (0x222); a third of that colour stands here,
#     out of the bridge's way.
QES = "appliedenergistics2:item.ItemMultiMaterial"


def quantum_bridge(centre, dim):
    cx, cy, cz = centre
    for dx in (-1, 0, 1):
        for dz in (-1, 0, 1):
            ae((cx + dx, cy, cz + dz), "BlockQuantumRing", dim)
    ae(centre, "BlockQuantumLinkChamber", dim, inv={"item0": stack(QES, 48, tag={"freq": Long(20261130)})})


quantum_bridge((117, Y, 71), 0)
cable((119, Y, 71), {EAST: TERM})
power((119, Y, 72))
ender_chest((121, Y, 73), 0x222)
NY = 100
floor(range(-1, 6), NY - 1, range(-1, 5), -1)
quantum_bridge((1, NY, 1), -1)
power((3, NY, 2), -1)
for z in (0, 1):
    cable((3, NY, z), {EAST: BUS}, -1)
    ender_chest((4, NY, z), 0x222, -1)
# And a third bus there on an ordinary chest of 15 string: a store of its own, in the Nether.
cable((3, NY, -1), {EAST: BUS}, -1)
chest((4, NY, -1), stack("minecraft:string", count=15), dim=-1)

# 11. Network K (power, drive, terminal) has an interface set to keep 16 lapis in its buffer, and holds them; network
#     V's bus faces that interface, so V sees the 16 lapis and nothing of K.
power((126, Y, 66))
drive((127, Y, 66))
cable((128, Y, 66), {NORTH: TERM})
ae((129, Y, 66), "BlockInterface", inv={"item0": stack("minecraft:dye", 4, count=16)},
   config={"#0": stack("minecraft:dye", 4, Cnt=Long(16), Req=Long(0), Craft=Byte(0))})
cable((130, Y, 66), {WEST: BUS, NORTH: TERM})
power((131, Y, 66))

# ---- chunks ------------------------------------------------------------------------------------------------------
written = []
for dim, (blocks, tiles) in WORLDS.items():
    folder = os.path.join(WORLD, "region") if dim == 0 else os.path.join(WORLD, f"DIM{dim}", "region")
    os.makedirs(folder, exist_ok=True)
    chunks = {}
    for (x, y, z), (bid, meta) in blocks.items():
        cx, cz = x >> 4, z >> 4
        ch = chunks.setdefault((cx, cz), {"sections": {}, "tiles": []})
        sec = ch["sections"].setdefault(y >> 4, {"Blocks": bytearray(4096), "Add": bytearray(2048), "Data": bytearray(2048)})
        i = ((y & 15) << 8) | ((z & 15) << 4) | (x & 15)
        sec["Blocks"][i] = bid & 255
        sec["Add"][i >> 1] |= ((bid >> 8) & 15) << ((i & 1) * 4)
        sec["Data"][i >> 1] |= (meta & 15) << ((i & 1) * 4)
    for (x, _, z), tile in tiles.items():
        chunks[(x >> 4, z >> 4)]["tiles"].append(tile)

    regions = {}
    for (cx, cz), ch in chunks.items():
        sections = List([], 10)
        for sy, s in sorted(ch["sections"].items()):
            sections.append({
                "Y": Byte(sy), "Blocks": ByteArray(s["Blocks"]), "Add": ByteArray(s["Add"]), "Data": ByteArray(s["Data"]),
                # EndlessIDs' arrays for ids above 4095 and metas above 15: none here.
                "BlocksB2Hi": ByteArray(2048), "Data1High": ByteArray(2048), "Data2": ByteArray(4096),
                "BlockLight": ByteArray(2048), "SkyLight": ByteArray(b"\xff" * 2048),
            })
        level_tag = {
            "xPos": Int(cx), "zPos": Int(cz), "LastUpdate": Long(0), "InhabitedTime": Long(0),
            "TerrainPopulated": Byte(1), "LightPopulated": Byte(0), "V": Byte(1),
            "HeightMap": IntArray([0] * 256), "Biomes16v2": ByteArray(b"\x00\x01" * 256),
            "Sections": sections, "Entities": List([], 10), "TileEntities": List(ch["tiles"], 10),
        }
        regions.setdefault((cx >> 5, cz >> 5), {})[(cx & 31, cz & 31)] = {"Level": level_tag}
    for (rx, rz), cs in regions.items():
        nbt.write_region(os.path.join(folder, f"r.{rx}.{rz}.mca"), cs)
    written.append(f"{len(blocks)} blocks and {len(tiles)} tile entities in {len(chunks)} chunks (dim {dim})")
print(f"wrote {'; '.join(written)} to {WORLD}")
