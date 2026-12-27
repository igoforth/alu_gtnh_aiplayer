Read this before looking up, building or upgrading a multiblock machine: its structure, its materials, what to replace for the next tier.

# Where the structure data is
- How every multiblock machine is built at every tier (the same as the in-game "projection") is **data in programs**: a few lines in run_program fetch it and compute with it.
- Tier = how many "Multiblock Structure Hologram Projectors" are stacked when building. For some machines the tier is the grade of the casing (steam machines: T1 bronze, T2 steel); for others it is the coil (the blast furnace has one tier per kind of coil).
- In a program:
  - `data.structures()`: every machine, `[{ id, name, tiers }]` (id is the controller, written "mod:name/meta"). To find by name: `data.structures().filter((m) => m.name.includes('离心'))` (match part of the name as the data gives it; 离心 is "centrifuge").
  - `data.structure('大型蒸汽离心机')` (a large steam centrifuge) or `data.structure(id)` with the controller's id: one machine. `m.tiers` is which tiers there are, `m.info` and `m.structureInfo` are the machine's own descriptions (in Chinese; they say which positions can take hatches: "任意机械方块", "any casing"), and `m.tier(2)` is how tier 2 is built. A name shared by several machines raises an error listing each one's id.
  - One build, `row`: `row.size` is how many blocks along [x, y, z], `row.blocks` is the bill of materials `[{ id, name, n }]` (items, id written "mod:name/meta"), `row.controller` is where the controller is in the box, and `row.palette[row.cells[(y * row.size[2] + z) * row.size[0] + x]]` is the block at (x, y, z), `{ id, meta }` (empty ones are minecraft:air). **In the data the controller faces south (+z).**
- Ready-made library functions (not in the tool list; called in programs; the description of run_program is followed by an index of all library functions):
  - `await tool('find_structure', { query })`: query is the machine's name or part of it, or its controller's id ("mod:name/meta"); when several machines fit, the answer is the list of them to pick from by id. It gives this machine's tiers, materials, descriptions and what differs between neighbouring tiers, already put together as a paragraph (r.text). Add `tier` to see one tier, and `from` and `tier` to see the difference between two.
  - `await tool('check_structure', { at: controller position, tier })`: compares against the one in the world; r.text is the conclusion, r.data.changes is each position to replace `{ x, y, z, from, to }`, and r.data.need is the blocks needed and how many are still short.
  - `await tool('read_blocks', { x1, y1, z1, x2, y2, z2 })`: every block in a box in the world; r.data is `{ x, y, z, sx, sy, sz, palette, cells }`, indexed as above.
- If you only want to know "what materials it needs": `return (await tool('find_structure', { query: '大型蒸汽离心机' })).text` is enough.

# What check_structure does
- It lays the tier onto the world in each of the four horizontal facings (in the data the controller faces south) and takes the facing with the fewest mismatches; a machine part (a bus, a hatch) where the preview has a casing counts as right. To compare another way (one layer, other blocks counted as right), write a program with read_blocks and data.structure.

- A big structure (dozens of blocks on a side) comes back in one read_blocks; no need to inspect_block it block by block.
- It only turns through the four horizontal facings. Machines whose controller faces up or down, or that were built mirrored, won't match.
- Only the default setting of adjustable parts (glass tier and the like) was exported; a few positions in the preview hold a default hatch, and where the world has a casing there it is counted as "to replace" although it doesn't need to be; when unsure, look at `m.structureInfo`.

# How to build and upgrade
1. **Look it up**: what materials it needs (find_structure), and which positions of the one in the world need replacing (check_structure).
2. **Gather the materials**: for each missing block, look up how it is made and make it (crafting manual).
3. **Do the work**, one of:
   - **The owner replaces the blocks** from your list (changes and need of check_structure).
   - **Replace them one by one**: dig out the old ones with dig_blocks and place the new ones with place_blocks (the positions are the x y z in changes). This suits blocks **with no facing**, such as casings and coils; hatches, buses and the controller have a facing: note it before digging one out, and put it back the same way with against (the neighbour clicked) and look (the way you face) in place_blocks. While it is taken apart the machine stops and what is inside drops out.
   - **Not verified: the hologram projector.** A player holds the "Multiblock Structure Hologram Projector" (as many stacked as the tier) and right-clicks the controller, which makes it take blocks from the inventory and build automatically. use_item (item the projector, on the controller's coordinates) makes that click; check_structure shows what it did.
4. Once built or replaced: find_machines says whether that controller is formed (when it isn't, the sentence after idle is the reason it gives), and check_structure compares once more.
