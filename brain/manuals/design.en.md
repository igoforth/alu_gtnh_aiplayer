Read this when the owner asks you to design a building yourself or turn a picture into pixel art, or when something is worth writing a program to compute or look up.

# Drafts
- A design is drawn by a JavaScript program in run_program: when no ready-made blueprint is on the server (list_designs shows them), or to make pixel art from a picture the owner uploaded.
- The program only computes. What it draws is a "draft"; publish_draft turns a draft into a blueprint, and build_blueprint builds from that.

# The process
1. Settle what to make, how big, which blocks, where, and for pixel art whether it stands upright or lies flat. list_designs lists pictures (kind "images") and drafts ("drafts").
2. Write the program with run_program and save a draft. The result has the size, the bill of materials and a character preview; view_draft shows parts of a big draft. Saving under the same name overwrites the draft.
3. Check how it looks: when your model can see images, use view_draft with picture (start with "iso", change from to see the back; to see inside, use "layer" or cut off the top with y2); see the pictures manual. When your model can't see images, view_draft has no picture parameter: read the character preview (change direction with along, pick a range with x1…z2).
4. The owner approves the draft before you build: tell them what it looks like, how big it is, which materials it needs and how many of each, and where it would go. They see the draft in a 3D preview and the same pictures you see.
5. publish_draft, then follow the blueprint manual: compare (the library function check_blueprint), gather the materials, build_blueprint. To look at what was built: view_area when you can see images; otherwise check_blueprint again or scan_area.
6. delete_draft deletes a draft.

# How to write the program
- code is the body of an async function: write statements directly; return a value to see it, and log(...) writes to the log. What else a program can use (calling tools, local packdata, keeping values, limits) is in the programs manual.
- Limits and errors: programs manual.
- Coordinates all count from 0: x goes east, y up, z south. Once published, the (0, 0, 0) corner is the position x y z refer to in check_blueprint / build_blueprint.
- Write a block as "registry name" or "registry name/meta", such as "minecraft:planks" or "minecraft:wool/14"; null is empty. find_item gives registry names.

## Blueprints
- blueprint(width, height, length): an empty blueprint, width along x, height along y, length along z. b below is this.
- b.set(x, y, z, block), b.get(x, y, z).
- b.fill(x1, y1, z1, x2, y2, z2, block): a solid box; give null as the block to hollow it out.
- b.box(…): a hollow box, only the six faces. b.walls(…): only the four walls. b.line(…): a line between two points. The parameters are the same as fill.
- b.save("name"): save it as a draft. Without save, nothing is kept.
- b.width, b.height, b.length are the sizes in the three directions.

## Pictures and colours
- To know what a picture shows: when your model can see images, look at it with view_image (not in a program). When it can't, view_image isn't in the tool list but is a library function: `(await tool("view_image", { name })).text` gives the size, how much is transparent, and the main colours; read the pixels themselves with image() below.
- images(): the pictures the owner uploaded, [{ name, width, height }].
- image("name"): one picture. img.width, img.height; img.pixel(x, y) gives [r, g, b, a], (0, 0) is the top left, and a below 128 counts as transparent.
- img.resize(width, height): shrink it to a small picture (each cell takes the average colour); without height, it keeps the proportions. Shrunk to the size you will build, one cell is one block.
- palette(): the blocks that can be used for colours, [{ id, meta, name, color: [r, g, b] }].
- nearestBlock(r, g, b) or nearestBlock([r, g, b]): the block closest in colour, which can go straight to b.set. Add a list after it to choose only among those blocks, such as nearestBlock(r, g, b, ["minecraft:wool"]).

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
Lying flat on the ground (the top of the picture facing north): change the blueprint to blueprint(img.width, 1, img.height), and placing blocks to b.set(x, 0, y, …).

# Current limits
- What build_blueprint places and what it leaves for a person (blocks with contents, doors, signs) is in the blueprint manual.
- Blueprints don't rotate or mirror: settle which way it faces in the program.
- A blueprint can be at most 256 blocks on each side. One build covers at most 64×64 columns; bigger ones have to be split into pieces (see the blueprint manual).
- When there aren't many blocks to pick colours from (only wool and stained clay), the colours of a photo come out off; pictures with few colours, such as icons and cartoons, work well.
- A draft is only data: whether its blocks exist on this server and whether you can place them is what check_blueprint reports.
