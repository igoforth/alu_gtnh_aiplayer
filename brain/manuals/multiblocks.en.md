Read this when the owner asks how to build a multiblock machine, what materials it needs, or what to replace to take it to the next tier (T2, new coils), or asks you to help build or upgrade one.

# Where the structure data is
- The brain has a local copy of how every multiblock machine is built at every tier (the same as the in-game "projection"). It is not a tool but **data in programs**: write a few lines in run_program to fetch it and compute with it.
- Tier = how many "Multiblock Structure Hologram Projectors" are stacked when building. For some machines the tier is the grade of the casing (steam machines: T1 bronze, T2 steel); for others it is the coil (the blast furnace has one tier per kind of coil).
- In a program:
  - `data.structures()`: every machine, `[{ id, meta, name, tiers }]`. To find by name: `data.structures().filter((m) => m.name.includes('离心'))` (match part of the name as the data gives it; 离心 is "centrifuge").
  - `data.structure('大型蒸汽离心机')` (a large steam centrifuge) or `data.structure(id, meta)`: one machine. `m.tiers` is which tiers there are, `m.info` and `m.structureInfo` are the machine's own descriptions (in Chinese; they say which positions can take hatches: "任意机械方块", "any casing"), and `m.tier(2)` is how tier 2 is built. A name shared by several machines raises an error listing each one's id/meta.
  - One build, `row`: `row.size` is how many blocks along [x, y, z], `row.blocks` is the bill of materials `[{ id, meta, name, n }]`, `row.controller` is where the controller is in the box, and `row.palette[row.cells[(y * row.size[2] + z) * row.size[0] + x]]` is the block at (x, y, z) (empty ones are minecraft:air). **In the data the controller faces south (+z).**
- Ready-made library functions (not in the tool list; called in programs; the description of run_program is followed by an index of all library functions):
  - `await tool('find_structure', { name })`: this machine's tiers, materials, descriptions and what differs between neighbouring tiers, already put together as a paragraph (r.text). Add `tier` to see one tier, and `from` and `tier` to see the difference between two.
  - `await tool('check_structure', { at: controller position, tier })`: compares against the one in the world; r.text is the conclusion, r.data.changes is each position to replace `{ x, y, z, from, to }`, and r.data.need is the blocks needed and how many are still short.
  - `await tool('read_blocks', { x1, y1, z1, x2, y2, z2 })`: every block in a box in the world; r.data is `{ x, y, z, sx, sy, sz, palette, cells }`, indexed as above.
- If you only want to know "what materials it needs": `return (await tool('find_structure', { name: '大型蒸汽离心机' })).text` is enough.

# What to replace to take this machine to a given tier (example program)
The library function check_structure does exactly this. Below is how it does it, written out as a complete program: to compare a different way (look at only one layer, count other blocks as correct too, work out something else along the way), change it to suit. Change the top three lines and it is ready to use.

```js
const at = { x: 100, y: 64, z: 200 }            // where the controller is in the world (find_machines has it)
const m = data.structure('大型蒸汽离心机')       // which machine: a name, or data.structure(id, meta)
const want = m.tier(2)                           // which tier to upgrade to

// In the data the controller faces south. Which way the one in the world faces is unknown: turn 0, 1, 2, 3 right angles around the controller (south, west, north, east) and compare each
const turn = (k, dx, dz) => (k === 0 ? [dx, dz] : k === 1 ? [-dz, dx] : k === 2 ? [-dx, -dz] : [dz, -dx])
const spot = (row, k, x, y, z) => {
  const [wx, wz] = turn(k, x - row.controller[0], z - row.controller[2])
  return { x: at.x + wx, y: at.y + y - row.controller[1], z: at.z + wz }
}
// The controller and the various hatches and buses are the same block in the world, so they can't be told apart
const part = (b) => b.id === 'gregtech:gt.blockmachines'

// Lay one build onto the world with facing k, and list the positions that don't match
async function compare(row, k) {
  const a = spot(row, k, 0, 0, 0)
  const b = spot(row, k, row.size[0] - 1, row.size[1] - 1, row.size[2] - 1)
  const box = (await tool('read_blocks', { x1: a.x, y1: a.y, z1: a.z, x2: b.x, y2: b.y, z2: b.z })).data
  const changes = []
  for (let y = 0; y < row.size[1]; y++) for (let z = 0; z < row.size[2]; z++) for (let x = 0; x < row.size[0]; x++) {
    const to = row.palette[row.cells[(y * row.size[2] + z) * row.size[0] + x]]
    if (to.id === 'minecraft:air') continue
    const p = spot(row, k, x, y, z)
    const got = box.palette[box.cells[((p.y - box.y) * box.sz + (p.z - box.z)) * box.sx + (p.x - box.x)]]
    // The same block counts as right; a casing in the preview with a machine part in the world (the owner put a hatch there) also counts as right, no need to replace
    const ok = got.id === to.id ? part(to) || got.meta === to.meta : part(got)
    if (!ok) changes.push({ ...p, from: got.id === 'minecraft:air' ? null : got, to })
  }
  return changes
}

// Facing: compare every tier of the same size once each; the facing with the fewest mismatches is the one it has now
let best
for (let k = 0; k < 4; k++) {
  for (const row of m.rows.filter((r) => r.size.join() === want.size.join())) {
    const changes = await compare(row, k)
    if (!best || changes.length < best.changes.length) best = { k, row, changes }
  }
}
const changes = await compare(want, best.k)

// Count by "what it must become", then check against what you carry and storage
const need = new Map()
for (const c of changes) {
  const key = c.to.id + '/' + c.to.meta
  need.set(key, { id: c.to.id, meta: c.to.meta, name: c.to.name, n: (need.get(key)?.n ?? 0) + 1 })
}
const list = [...need.values()]
const carried = (await tool('get_status')).data.inventory
const stored = list.length > 0 ? (await tool('find_in_containers', { items: list.map((b) => ({ id: b.id, meta: b.meta })), radius: 64 })).data.items : []
const lines = list.map((b, i) => {
  const mine = carried.filter((it) => it.id === b.id && (it.meta ?? 0) === b.meta).reduce((n, it) => n + it.count, 0)
  const short = Math.max(0, b.n - mine - stored[i].total)
  return `${b.n}× ${b.name}: carried ${mine}, in storage ${stored[i].total}, ${short > 0 ? `short ${short}` : 'enough'}`
})
return [`The controller faces ${['south', 'west', 'north', 'east'][best.k]} and looks like tier ${best.row.tiers.join('/')} now; for tier ${want.tiers.join('/')}, ${changes.length} positions need replacing`, ...lines].join('\n')
```

- A big structure (dozens of blocks on a side) comes back in one read_blocks; no need to inspect_block it block by block.
- It only turns through the four horizontal facings. Machines whose controller faces up or down, or that were built mirrored, won't match: tell the owner so.
- Only the default setting of adjustable parts (glass tier and the like) was exported; a few positions in the preview hold a default hatch, and where the world has a casing there it is counted as "to replace" although it doesn't need to be; when unsure, look at `m.structureInfo`.

# How to build and upgrade
1. **Look it up**: what materials it needs (find_structure), and which positions of the one in the world need replacing (check_structure, or the program above).
2. **Gather the materials**: for each missing block, look up how it is made and make it (crafting manual). When reporting to the owner, use the names and amounts in the result.
3. **Do the work. There are three ways for now; tell the owner truthfully which one you are taking**:
   - **Give the owner the list and let them replace the blocks.** The safest: "T1→T2 means replacing 65 Bronze Plated Bricks with 脱氧钢机械方块 (deoxidized steel machine casings)… I have the materials ready, in such-and-such chest."
   - **Replace them one by one**: dig out the old ones with dig_blocks and place the new ones with place_blocks (the positions are the x y z in changes; if there are many, write a routine). This only suits blocks **with no facing**, such as casings and coils; hatches, buses and the controller have a facing: which way place_blocks puts them depends on the face the body clicks and where it stands, which you can't choose, so after digging one out you must be able to put it back facing the way it did. While you take it apart the machine stops and what is inside drops out; tell the owner before upgrading.
   - **A way not yet verified: the hologram projector.** A player holds the "Multiblock Structure Hologram Projector" (as many stacked as the tier) and right-clicks the controller, which makes it take blocks from the inventory and build automatically. You have use_item (item the projector, on the controller's coordinates), and once the materials are on you, **you can try it**. Nobody has verified whether it works for you: before trying, tell the owner it is a try; afterwards compare again with check_structure and report the result truthfully, rather than treating it as sure to work.
4. Once built or replaced: see with find_machines whether that controller is formed, and compare once more with check_structure. If it isn't formed, tell the owner the reason it gives (the sentence after idle).
