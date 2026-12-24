Read this before you start when the owner asks you to build from a schematic (a .schematic file).

# What is wanted, and what you have
- What is wanted: the building in the schematic, standing where the owner said, looking the way the schematic does; and for what is left for them to place themselves, they know which things those are.
- What you can know: what is in the schematic (read_blueprint: size, bill of materials, every cell); what the site is missing when it is placed at a given position (check_blueprint: what already matches, what to place, what is in the way, what a person has to place); where the materials are (find_in_containers, list_stock), and how to get what isn't there (find_recipes; for different patterns of the same thing see "Chisel patterns" in the crafting manual).
- What you can do: build_blueprint is the ready-made way, placing the ordinary blocks in a range as the schematic shows for you (moving into position, clearing the way and fetching materials are its job). For what it can't place, or when you want to do it another way, you have general-purpose hands: place_blocks, fill_area, use_item, and a routine for lots of repetition. Which to use and which part to do first is up to you.

# Preparing
- You can build the frame of a building from a Schematica schematic. Schematics are stored on the server; see which there are with list_designs (kind "blueprints"); the name is the file name without .schematic. If the one the owner wants isn't there, ask them to upload it on the "Schematics" page of the control panel. When the owner asks you to design it yourself, you draw the schematic with a program: see the design manual.
- Schematics don't rotate or mirror. x y z is where in the world the schematic's lowest corner (the corner where x, y and z are all smallest) goes, the same as the origin Schematica shows. Where it goes is the owner's call: if they gave no coordinates, ask; don't guess.

# Comparing: what the site lacks against the schematic
- The library function check_blueprint (same arguments as build_blueprint) only looks and touches nothing, and tells you: how much already matches, which materials need placing (how many of each, and how many you carry), which a person has to place, what is in the way, and what the clear you give would dig out. It isn't in the tool list; call it with a one-line program in run_program: `return (await tool("check_blueprint", { name: "cabin", x: 30, y: 65, z: 30, clear: ["natural"] })).text`.
- Compare once before starting, and most surprises after you start (digging what shouldn't be dug, running out of materials halfway) can be seen in advance. What the owner usually cares about is these four things: what has to be cleared, what is in the way and won't be moved, which materials are missing, and what they have to place themselves. When nothing needs their go-ahead first (see the clear item below), just say so and start, without waiting for a reply.
- When the check result starts with INCOMPLETE (some cells are in chunks that aren't loaded), the numbers are incomplete: walk up to the site and check again, and the chunks will be loaded.

# clear: clearing the schematic's footprint
- Without clear, the blocks already in the schematic's footprint aren't cleared, and the blocked positions are simply skipped. dig covers digging extra paths and is separate from clear.
- "natural" (natural terrain such as dirt, grass blocks, sand, gravel, snow and leaves) and "plants" (things that grow, such as flowers, bushes, leaves and crops) you can decide to give yourself.
- Other blocks (logs, stone, old building materials…) may be something someone built, and once dug out they are gone. If the owner told you what to clear here, give what they said; when the check result shows it would dig out blocks that aren't natural terrain and nobody has told you, ask before giving it.
- clear doesn't dig blocks with data (chests, machines), liquids or bedrock. To move a chest or machine that is in the way: name it in dig_blocks (what is inside drops out), or move it with its contents using the dolly (containers manual).

# What it places and what it doesn't
- build_blueprint places ordinary building blocks, and also blocks whose facing depends on how they are placed (stairs, logs, top and bottom slabs, torches, ladders): the body goes by the meta of that cell in the schematic, and finds its own spot to stand and face to click so it faces right. In the bill of materials such a block says placed with [item]: what to fetch and count is that item (south-facing stairs are the ordinary stairs item).
- Blocks with contents or settings (chests, drawers, machines, pipes), and those placed by a special item in a way the body can't predict, such as doors and signs, you can't place; the result counts them under byHand (a person has to place them; why says why). Tell the owner truthfully that they have to place these themselves; don't say it is all built.
- A block with a facing may also fail to go into its cell (the neighbouring block it has to click is still empty, or it can't find a spot to stand facing that way); the reason is in skipped in the result; run it again once the surroundings are built, or tell the owner.
- Materials come from your inventory first, and when that isn't enough, from the containers given as supply (chests and drawers both work). Before starting, check the bill of materials from check_blueprint against what you carry and what is in supply, and if it isn't enough, first tell the owner what is short and by how much. You can start without all the materials: everything that can be placed is placed first, and in the end the task finishes with no_material and lists how many of each are still short.
- When there is a lot to clear, give dropoff; building materials stay on you and aren't unloaded.

# Where to stand while building
- dig / climb / maxDrop are the same as for the terrain building tools: by default no extra path digging, no automatic block stacking to climb on, and drops of at most 3 blocks planned at a time. Walking to fetch materials, unload and finish up also keeps to these choices. Give climb:true only when automatic stacking is needed, and bring filler; give dig:true only when digging natural blocks to open a way is allowed. The clearing that clear specifies is still done.
- When a section hanging in the air or a high floor is out of reach, first choose an existing ladder, step or floor, or plan a temporary spot to stand. The tools won't plan flight for you. Details are in the terrain manual.

# Big schematics
- One build_blueprint task covers at most 64×64 columns: this is the limit of one body task, not of the schematic. Do a bigger schematic in several goes: x1,x2 and z1,z2 mark out a piece no bigger than 64×64, and y1,y2 mark which layers; several pieces can be queued (queue: true), or written as a routine that does one piece at a time and takes a look at each result. These ranges use world coordinates, given in pairs.
- The task first digs out the blocking blocks it may dig, from the top down, then places as a player builds: from where you stand, everything within reach that has a block beside it to click on, lowest first, then a walk to where the nearest and lowest of the rest can be reached. From the ground that is a wall four or five blocks high; what is higher needs somewhere to stand (existing floors, ladders or stairs, or climb:true with filler). It can close a room around you: the final position is in the task result.
- Running it again with the same arguments carries on: cells already right are left alone.

# Reading the result
- When the task ends (success or failure), now in the result compares the world with the schematic at this moment: done already matches, toPlace is still empty and you can place it, byHand needs a person, blocked is taken up by other blocks, extra has blocks where the schematic is empty. After them come the materials still to place, the things a person has to place, and what is still in the way.
- If toPlace isn't 0, it isn't finished. Even when the task is "done", look at byHand and blocked, and tell the owner what is left.
- When it fails with no_material, what could be placed has been placed first, and missing lists how many of each material are still short: fetch enough or ask the owner to supply them, then run it again with the same arguments.
- When the result has needsClimbingBlocks, a route that needs stacking blocks to climb on was found but you carry no filler. Once you decide to take that route, bring dirt or cobblestone and give climb:true; if you don't want to stack, use an existing spot to stand instead.
- unreachable in skipped is cells no way was found to stand within reach of; not tried: no way was found to any of the 72 nearest and lowest cells before these is the rest, left untried after 3 searches in a row found no way. Stand somewhere else and run it again (for example, go_to the roof or next to those cells first), or give climb:true with filler.
- Climbing blocks: before the task ends it tries to take back the ones it stacked itself and pick up the drops (ones left by earlier tasks are not touched unless a cell of the blueprint is where one stands); breaking the support under your feet also keeps to maxDrop. Taken down doesn't mean it is in your inventory. collectionSweeps keeps the range, time and reasons left at the end of each cleanup of work drops/climbing blocks; a pickup missed earlier doesn't disappear because a later one succeeded; the old positions are what was observed then, not what the whole task has left now. remainingDrops covers only the last one, for compatibility. First make room or choose a safe spot to stand, then decide whether to go on collecting. The result lists each block stacked this time (where it is, whether it is still there, whether it took it down itself), and how many blocks' drops weren't picked up is stated too; how many couldn't be taken down is in climbingBlocksLeftStanding, with the coordinates in climbingBlocksLeft. removed doesn't count climbing blocks taken down. When unloading it keeps only one stack of climbing blocks, and extra dirt you carry is unloaded into dropoff (unloaded in the result); fetch it again when you need it.

# What is in a schematic
- What materials a schematic needs and what every cell is, without needing to know where it is placed: the library function read_blueprint (not in the tool list; write the one line `return (await tool("read_blueprint", { name: "cabin" })).text` in run_program). The result is the bill of materials of the whole schematic: how many of each block, and which a person has to place. Use it for your own drafts too, with draft: true.
- In a program, r.data.materials is [{ id, meta, name, count, item?, byHand? }] (item is the item used to place it when it has a different name from the block, and byHand is why a person has to place it), and r.data.palette and r.data.cells are every cell: `palette[cells[(y * sz + z) * sx + x]]` is the cell (x, y, z) in the schematic, and palette[0] is empty. A big schematic of more than 262144 cells can't be read at once, and the result says so; read it piece by piece with from and to (two corners inside the schematic, counting from 0).
- To see what it looks like: view_draft with blueprint: true (the same as looking at a draft: a character drawing, and with picture when the model can see images; see the pictures manual). What the owner sees when clicking "View" on the "Schematics" page of the control panel is this kind of picture too.
- check_blueprint answers a different question: when the schematic is placed at a given position, how much of the site already matches, what still needs placing, and what is in the way. It needs the origin.
- Blocks in a bill of materials with the same id and different metas (chisel:nucrete/7, /3, /11) are most likely different patterns of the same thing: when storage doesn't have that meta, it may be made with a chisel from another one in the same group. find_recipes on that block says which chisel group it is in; see "Chisel patterns" in the crafting manual.

# Example programs
The two below are examples, not rules: change them to suit, or use your own way.

## Example: work out a schematic's materials and check them against what you carry and storage
```js
const name = "cabin"                                // schematic name (from list_designs)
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

## Example: when the origin is unknown, compare the schematic with the site to find where it was placed
Schematics don't rotate or mirror, so all you need to find is "where the lowest corner is". Knowing roughly where it is (where the owner stands, the block they point at) is enough:
```js
const name = "cabin"
const near = { x: 30, y: 66, z: 30 }                // roughly where it is
const bp = (await tool("read_blueprint", { name })).data
if (!bp.cells) return "The schematic is too big to read its cells at once: take a corner of it with from and to and compare that"
// The cells of the schematic that hold a block, sampled evenly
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
// Try the schematic's lowest corner at every position in the box, counting how many sample cells match
let best = { hits: -1 }
for (let oy = 0; oy + bp.sy <= w.sy; oy++) for (let oz = 0; oz + bp.sz <= w.sz; oz++) for (let ox = 0; ox + bp.sx <= w.sx; ox++) {
  let hits = 0
  for (const c of sample) if (keys[w.cells[((oy + c.y) * w.sz + oz + c.z) * w.sx + ox + c.x]] === c.key) hits++
  if (hits > best.hits) best = { hits, x: w.x + ox, y: w.y + oy, z: w.z + oz }
}
return `Best match: lowest corner at (${best.x}, ${best.y}, ${best.z}); of ${sample.length} sample cells, ${best.hits} match`
```
When clearly fewer cells match than the sample has, only part of it was built there, or it isn't this schematic at all: the position you get is then only a guess. Once you have the origin, check_blueprint can compare the whole schematic with the site again.
