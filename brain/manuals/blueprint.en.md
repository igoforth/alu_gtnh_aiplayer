Read this before building from a blueprint (a Schematica .schematic file).

# Preparing
- Blueprints are stored on the server: list_designs (kind "blueprints") shows them, and the name is the file name without .schematic. A missing one is the owner's to upload. Drawing one yourself is in the design manual.
- Blueprints don't rotate or mirror. x y z is where in the world the blueprint's lowest corner (smallest x, y and z) goes, the same as the origin Schematica shows. Where it goes is the owner's call.

# Comparing the site with the blueprint
- The library function check_blueprint (same arguments as build_blueprint) changes nothing and reports: how much already matches, the materials to place (how many of each, and how many you carry), what a person has to place, what is in the way, and what the clear you give would dig out. Call it in run_program: `return (await tool("check_blueprint", { name: "cabin", x: 30, y: 65, z: 30, clear: ["natural"] })).text`.
- A result starting with INCOMPLETE has cells in chunks that aren't loaded, so its numbers are incomplete: check again from the site.

# clear: clearing the blueprint's footprint
- Without clear, blocks already in the footprint stay and the blocked positions are skipped. dig (digging a path to walk) is separate from clear.
- "natural": terrain such as dirt, grass blocks, sand, gravel, snow and leaves. "plants": things that grow, such as flowers, bushes, leaves and crops.
- Other blocks (logs, stone, old building materials…) are given by id; once dug out they are gone. check_blueprint shows what a clear list would dig.
- clear never digs blocks with data (chests, machines), liquids or bedrock. To move one that is in the way: name it in dig_blocks (what is inside drops out), or move it whole with the dolly (containers manual).

# What it places and what it doesn't
- build_blueprint places ordinary building blocks, and also blocks whose facing depends on how they are placed (stairs, logs, top and bottom slabs, torches, ladders): the body goes by the meta of that cell in the blueprint, and finds its own spot to stand and face to click so it faces right. In the bill of materials such a block says placed with [item]: what to fetch and count is that item (south-facing stairs are the ordinary stairs item).
- Blocks with contents or settings (chests, drawers, machines, pipes), and those placed by a special item in a way the body can't predict, such as doors and signs, are not placed: the result counts them under byHand (a person has to place them; why says why).
- A block with a facing may also fail to go into its cell (the neighbouring block it has to click is still empty, or there is no spot to stand facing that way); the reason is in skipped in the result. Running it again once the surroundings are built places it.
- Materials come from your inventory first, then from the containers given as supply (chests or drawers). With materials short, everything that can be placed is placed, and the task ends with no_material; missing lists how many of each are still short.
- dropoff takes what is cleared; building materials stay on you.

# Where to stand while building
- dig / climb / maxDrop work as for the terrain building tools (terrain manual), also while walking to fetch materials, unload and finish up; the clearing that clear specifies is still done.

# Big blueprints
- One build_blueprint task covers at most 64×64 columns: the limit of one body task, not of the blueprint. For a bigger one, x1,x2 and z1,z2 mark out a piece no bigger than 64×64 and y1,y2 mark the layers, in world coordinates, given in pairs; several pieces can be queued (queue: true) or run from a routine.
- The task first digs out the blocking blocks it may dig, from the top down, then places as a player builds: from where you stand, everything within reach that has a block beside it to click on, lowest first, then a walk to where the nearest and lowest of the rest can be reached. From the ground that is a wall four or five blocks high; what is higher needs somewhere to stand (existing floors, ladders or stairs, or climb:true with filler). It can close a room around you: the final position is in the task result.
- Running it again with the same arguments carries on: cells already right are left alone.

# Reading the result
- When the task ends (success or failure), now in the result compares the world with the blueprint at this moment: done already matches, toPlace is still empty and you can place it, byHand needs a person, blocked is taken up by other blocks, extra has blocks where the blueprint is empty. After them come the materials still to place, the things a person has to place, and what is still in the way.
- The build is finished when toPlace is 0; byHand and blocked are what is left for a person.
- needsClimbingBlocks in the result: a route that stacks blocks to climb on was found and you carry no filler. Bring dirt or cobblestone and give climb:true, or stand on something that exists.
- unreachable in skipped is cells no way was found to stand within reach of; not tried: no way was found to any of the 72 nearest and lowest cells before these is the rest, left untried after 3 searches in a row found no way. Standing somewhere else (go_to the roof or next to those cells) or climb:true with filler reaches them on the next run.
- Climbing blocks, collectionSweeps and unloading at dropoff are as in "Reading the result" of the terrain manual; climbing blocks left by earlier tasks are not touched unless a cell of the blueprint is where one stands.

# What is in a blueprint
- The library function read_blueprint gives a blueprint's bill of materials (how many of each block, and which a person has to place) and every cell, without needing to know where it is placed: `return (await tool("read_blueprint", { name: "cabin" })).text` in run_program. With draft: true it reads your own draft.
- In a program, r.data is described under read_blueprint in the programs manual; a blueprint of more than 262144 cells is read piece by piece with from and to (two corners inside the blueprint, counting from 0).
- To see it: view_draft with blueprint: true (a character drawing, or a picture with picture; pictures manual).
- Blocks in a bill of materials with the same id and different metas (chisel:nucrete/7, /3, /11) are most likely patterns of the same chisel group: one can be chiselled from another. find_recipes on the block says which group it is in; see "Chisel patterns" in the crafting manual.

# Example programs

## Example: work out a blueprint's materials and check them against what you carry and storage
```js
const name = "cabin"                                // blueprint name (from list_designs)
const bp = (await tool("read_blueprint", { name })).data
const mine = (await tool("get_status")).data.inventory
const lines = []
for (let i = 0; i < bp.materials.length; i += 24) {  // find_in_containers looks up at most 24 things at a time
  const part = bp.materials.slice(i, i + 24)
  const items = part.map((m) => m.item ?? { id: m.id, meta: m.meta })   // the item that places it is in m.item when it has a different name from the block
  const stock = (await tool("find_in_containers", { items })).data.items
  part.forEach((m, n) => {
    if (m.byHand) return lines.push(`${m.count}× ${m.name}: the owner has to place these (${m.byHand})`)
    const carried = mine.filter((it) => it.id === items[n].id && (it.meta ?? 0) === (items[n].meta ?? 0)).reduce((sum, it) => sum + it.count, 0)
    const short = Math.max(0, m.count - carried - stock[n].total)
    lines.push(`${m.count}× ${m.name}: carried ${carried}, in storage ${stock[n].total}, ${short > 0 ? "short " + short : "enough"}`)
  })
}
return lines.join("\n")
```

## Example: when the origin is unknown, compare the blueprint with the site to find where it was placed
Blueprints don't rotate or mirror, so all you need to find is "where the lowest corner is". Knowing roughly where it is (where the owner stands, the block they point at) is enough:
```js
const name = "cabin"
const near = { x: 30, y: 66, z: 30 }                // roughly where it is
const bp = (await tool("read_blueprint", { name })).data
if (!bp.cells) return "The blueprint is too big to read its cells at once: take a corner of it with from and to and compare that"
// The cells of the blueprint that hold a block, sampled evenly
const filled = []
for (let y = 0; y < bp.sy; y++) for (let z = 0; z < bp.sz; z++) for (let x = 0; x < bp.sx; x++) {
  const p = bp.palette[bp.cells[(y * bp.sz + z) * bp.sx + x]]
  if (p.id !== "minecraft:air") filled.push({ x, y, z, key: p.id + "/" + p.meta })
}
const step = Math.max(1, Math.floor(filled.length / 150))
const sample = filled.filter((_, i) => i % step === 0)
// The site: read a box centred on near (at most 64 on each side)
const r = 31
const w = (await tool("read_blocks", { x1: near.x - r, y1: Math.max(0, near.y - r), z1: near.z - r, x2: near.x + r, y2: Math.min(255, near.y + r), z2: near.z + r })).data
const keys = w.palette.map((p) => p.id + "/" + p.meta)
// Try the blueprint's lowest corner at every position in the box, counting how many sample cells match
let best = { hits: -1 }
for (let oy = 0; oy + bp.sy <= w.sy; oy++) for (let oz = 0; oz + bp.sz <= w.sz; oz++) for (let ox = 0; ox + bp.sx <= w.sx; ox++) {
  let hits = 0
  for (const c of sample) if (keys[w.cells[((oy + c.y) * w.sz + oz + c.z) * w.sx + ox + c.x]] === c.key) hits++
  if (hits > best.hits) best = { hits, x: w.x + ox, y: w.y + oy, z: w.z + oz }
}
return `Best match: lowest corner at (${best.x}, ${best.y}, ${best.z}); of ${sample.length} sample cells, ${best.hits} match`
```
When clearly fewer cells match than the sample has, only part of it was built there, or it isn't this blueprint at all: the position you get is then only a guess. Once you have the origin, check_blueprint can compare the whole blueprint with the site again.
