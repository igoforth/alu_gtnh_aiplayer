Read this when the owner asks you to design a building yourself or turn a picture into pixel art, or when something is worth writing a program to compute or look up.

# When to write a program yourself
- The owner says "build a…" or "design a…" and there is no ready-made schematic on the server (list_designs shows them); or they uploaded a picture for you to make pixel art from: write JavaScript with run_program and let the program draw the schematic. Don't lay blocks one by one with place_blocks.
- You can also write a program to do arithmetic, count things, or look things up in bulk in the quest book and the item table.
- The program itself only computes; it can't touch the game world. What it draws is a "draft", kept on the brain's side; to build it, publish it as a schematic first, then build from the schematic.
- In a program you can also call your tools with tool() (look up many storage containers or recipes at once and sum them up; move or make things step by step in the background): that is a different matter; see the routines manual.

# The process
1. First be clear about what to make, how big, which blocks to use, and where to build it. Whether pixel art stands upright or lies flat on the ground: if the owner said, do as they said; if not, ask. See the names and sizes of pictures with list_designs (kind "images"; drafts are "drafts").
2. Write the program with run_program and save a draft. The result has the size, the bill of materials and a character preview; look at parts of a big draft with view_draft. If you aren't happy with it, change the program and run it again; a draft with the same name is overwritten.
3. Check how it looks: when your model can see images, use view_draft with picture (start with "iso", change from to see the back; to see inside, use "layer" or cut off the top with y2). After looking, say in words what is wrong, then fix it. How to read the pictures and how far to trust them is in the pictures manual. When your model can't see images, view_draft has no picture parameter; read the character preview instead (change direction with along, pick a range with x1…z2).
4. Tell the owner: what it looks like (a sentence or two), how big it is, which materials it needs and how many of each, and where you plan to build it, and ask them to look at the draft on the "Schematics" page of the control panel (it has a 3D preview they can drag to turn, and the same pictures you see). Then wait for them to agree. If they have said "just build it", you don't need to wait.
5. Once the owner agrees, publish_draft, then follow the blueprint manual: compare first (the library function check_blueprint), gather the materials, build_blueprint. To take a look at what was built afterwards: use view_area when you can see images; when you can't, compare again (check_blueprint) or use scan_area.
6. Delete drafts you don't need with delete_draft.

# How to write the program
- code is the body of an async function: write statements directly; return a value to see it, and log(...) writes to the log. There is no import, require, file access, network or timers.
- By default it runs for at most 10 seconds (timeout can be at most 30), and memory is limited. When it fails, the result has the error and the line number; fix it and run it again.
- Coordinates all count from 0: x goes east, y up, z south. Once published, the (0, 0, 0) corner is the position x y z refer to in check_blueprint / build_blueprint.
- Write a block as "registry name" or "registry name/meta", such as "minecraft:planks" or "minecraft:wool/14"; null is empty. If you aren't sure of a registry name, look it up with find_item first.

## Schematics
- blueprint(width, height, length): an empty schematic, width along x, height along y, length along z. b below is this.
- b.set(x, y, z, block), b.get(x, y, z).
- b.fill(x1, y1, z1, x2, y2, z2, block): a solid box; give null as the block to hollow it out.
- b.box(…): a hollow box, only the six faces. b.walls(…): only the four walls. b.line(…): a line between two points. The parameters are the same as fill.
- b.save("name"): save it as a draft. Without save, nothing is kept.
- b.width, b.height, b.length are the sizes in the three directions.

## Pictures and colours
- To know what a picture shows: when your model can see images, look at it with view_image (not in a program). When it can't, view_image isn't in the tool list but is a library function: `(await tool("view_image", { name })).text` gives the size, how much is transparent, and the main colours; read the pixels themselves with image() below.
- images(): the pictures the owner uploaded, [{ name, width, height }].
- image("name"): one picture. img.width, img.height; img.pixel(x, y) gives [r, g, b, a], (0, 0) is the top left, and a below 128 counts as transparent.
- img.resize(width, height): shrink it to a small picture (each cell takes the average colour); without height, it keeps the proportions. First shrink it to the size you will build, then one block per cell.
- palette(): the blocks that can be used for colours, [{ id, meta, name, color: [r, g, b] }].
- nearestBlock(r, g, b) or nearestBlock([r, g, b]): the block closest in colour, which can go straight to b.set. Add a list after it to choose only among those blocks, such as nearestBlock(r, g, b, ["minecraft:wool"]).

## Packdata
- data.available() shows which kinds are there now. data.items() and data.item(id, meta) are the item table; data.quests() and data.questLines() are the quest book.
- data.chiselGroups() is every chisel group [{ group, ore?, variants: [{ id, meta, name }] }]: blocks in the same group can be turned into each other with a chisel. data.chiselGroupsOf(id, meta) is the groups a thing is in (with one more field, member: whether it is itself one of the group, or only carries the ore dictionary name that group accepts); if it is in no group, it is [].

# Example: a cabin
```js
const b = blueprint(7, 6, 7)
b.fill(0, 0, 0, 6, 0, 6, "minecraft:planks")          // floor
b.walls(0, 1, 0, 6, 3, 6, "minecraft:planks/2")       // four walls, three blocks high
b.fill(3, 1, 0, 3, 2, 0, null)                         // doorway in the middle of the north wall
b.set(1, 2, 0, "minecraft:glass").set(5, 2, 0, "minecraft:glass")   // windows on both sides of the door
b.fill(0, 4, 0, 6, 4, 6, "minecraft:wool/14")         // roof
b.fill(1, 5, 1, 5, 5, 5, "minecraft:wool/14")         // roof, one ring in
b.save("cabin")
```

# Example: pixel art
Standing upright, facing south (it reads the right way round seen from the south):
```js
const img = image("cat").resize(32)                    // 32 blocks wide, height in proportion
const b = blueprint(img.width, img.height, 1)
for (let y = 0; y < img.height; y++) {
  for (let x = 0; x < img.width; x++) {
    const [r, g, bl, a] = img.pixel(x, y)
    if (a < 128) continue                              // leave transparent spots empty
    b.set(x, img.height - 1 - y, 0, nearestBlock(r, g, bl))   // the top of the picture goes up high
  }
}
b.save("cat-art")
```
Lying flat on the ground (the top of the picture facing north): change the schematic to blueprint(img.width, 1, img.height), and placing blocks to b.set(x, 0, y, …).

# Current limits
- Building from a schematic only places ordinary full blocks. Blocks with a facing or with contents, such as stairs, slabs, logs, doors, torches and chests, are skipped and left for a person to place. So when designing, use only full blocks where you can (planks, stone, bricks, wool, glass…); for those you can't do without, tell the owner in advance which ones they will have to place themselves.
- Schematics don't rotate or mirror: settle which way it faces in the program.
- A schematic can be at most 256 blocks on each side. One build covers at most 64×64 columns; bigger ones have to be split into pieces (see the blueprint manual).
- When there aren't many blocks to pick colours from (only wool and stained clay), the colours of a photo come out off; pictures with few colours, such as icons and cartoons, work well.
- A draft is only data: you and the owner have to gather the materials, and whether the blocks exist on this server and whether you can place them only check_blueprint knows.
