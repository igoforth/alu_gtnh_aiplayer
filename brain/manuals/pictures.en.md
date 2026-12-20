Read this when you want to see what a place, a draft or a schematic on the server looks like, or need to look at a picture the owner uploaded: which kinds of pictures there are, how to ask for them, and how far to trust them.

# Which pictures there are
These three are in the tool list only when your model can see images (what to do when it can't is in the last section):
- view_area: looks at the actual world. `view:"eyes"` looks at what is in front of you from your current eye position; by default it still draws a box as a diagram, given two opposite corners (at most 64 blocks on each side), or around yourself when they aren't given.
- view_draft with picture: draws a schematic draft as a picture; with blueprint: true as well, it draws that schematic on the server (the blueprints that list_designs lists). A picture is at most 256 blocks on each side; for a wider schematic, pick a piece with x1…z2 (counting from 0 at the schematic's lowest corner).
- view_image: looks at a picture the owner uploaded on the panel.

# Seeing the site through your own eyes

Call `view_area {view:"eyes", radius:12}` directly. In this one request the body records your real eye position, facing and the blocks around, and the brain draws the frozen snapshot as a low-resolution 512×288 JPEG. It is a first-person reconstruction from the site data, not a design drawing, and not a screenshot from the Minecraft client. It works even when the owner isn't online and hasn't opened the panel.

- Use it to check buildings visually: go inside and see whether leaves have grown in, or whether windows or passages are blocked by accident, then decide with the schematic/requirements whether anything needs changing. For counts, block identities and exact coordinates, still ask the query tools.
- It doesn't move or turn your head, and it doesn't cut walls open. To look elsewhere, first change your actual position/facing with normal actions, then ask again. It can't be given corners (x1…z2), from or layer at the same time.
- radius defaults to 12, range 0–31, centred on the block your eyes are in. 31 means 63 blocks on each side, under the world.blocks protocol limit of 64 per side. The bigger the radius, the more it collects, so usually start with the default; the neutral background outside the box is not confirmed empty ground.
- The picture carries the collection time, tick, dimension, eye position and facing. The world may keep changing while it renders; the picture shows the moment of collection, not a live feed.
- Magenta stands in for unknown chunks or missing textures; it is not a colour actually on site. The list of what is missing and approximated is in the result and in data.diagnostics.
- Pipes/machines may be drawn as full blocks, and the shapes and open/closed state of doors, stairs, glass panes and the like may be inaccurate; simplified shapes can also block more of the view. Don't judge exact gaps, machine models or wiring from these stand-in shapes. Entities, moving machine details, animations and real lighting aren't rendered yet.
- The first use has to start the local renderer, which can take from over ten to over twenty seconds; later uses reuse it. Missing Chrome/Chromium or textures, being busy, being cancelled and timing out all give a clear error, and it never quietly switches to a diagram. The default total time limit is 45 seconds, which the deployer can change with AIPLAYER_VIEW_TIMEOUT_MS.
- For the picture to reach the model's messages, call view_area directly. tool() in run_program is for reading text/data; pictures from it don't count as seen by the model.

# The four views of a diagram
The other views of view_area, and the picture of view_draft, can be:
- iso: looking down from above one corner, so each block shows its top and two sides. Use it to see the overall shape. from is which corner you stand at: southeast (default), southwest, northwest, northeast. Standing at the southeast corner, the faces on the left of the picture face south and those on the right face east; to see the back, switch to the opposite corner.
- top: looking straight down, like a map: north up, south down, west left, east right, and higher places brighter. x coordinates are marked along the top of the picture and z coordinates down the left.
- side: looking level from one side (an elevation). from is which side you stand on: south (default, looking north), west, north, east. Farther colours are darker. The horizontal coordinate and y are marked on the picture.
- layer: only one layer (give y as layer), seen from above. Use it to check where walls run and the layout of each floor.
- To see inside a building in a diagram: lower the top of the range (y2) below the roof, or use layer. This is a cutaway, unlike the eyes mode, where things are hidden as seen from the real eye position.

# What a block-colour diagram can be trusted for
- It is a diagram drawn by block colour, not the game's picture: no textures, no lighting or shadows; blocks that aren't full blocks, such as stairs, fences, torches, flowers and grass, are only drawn smaller; entities such as animals and dropped items aren't drawn.
- The picture has a legend: which colour patch is which block, and how many. A name followed by ? has a colour picked arbitrarily to tell it apart, not its real colour; one with ~ was guessed from its name.
- The magenta mark is you, and cyan ones are other players. A dark grey, almost black area is an unloaded chunk; what is there is unknown.
- Use the picture to judge: whether the shape is right, whether the layout makes sense, whether it looks good, and roughly where things are.
- Don't read counts, block ids or exact coordinates off the picture: go by scan_area, find_blocks, inspect_block and the bill of materials.

# Use them sparingly
- One picture costs as much as a few thousand characters. Ask for a picture only when you need to see shape, layout or looks; don't use one for what the query tools can answer directly.
- A picture only stays for this turn: in later turns it becomes a line saying "a picture seen earlier", and to see it again you have to ask for a new one. So once you have looked, say or note the conclusion in words (what is wrong, how you plan to change it).
- At most 4 pictures stay in one turn at the same time; ask for another and the earliest one is gone.

# When your model can't see images
- view_draft is still in the tool list, just without the three parameters picture, from and layer: it gives the size, the bill of materials, and character drawings slice by slice (with blueprint: true, of the schematic on the server).
- view_area and view_image aren't in the tool list; they become library functions (in the index after the description of run_program) and give text: `return (await tool("view_area", { radius: 8 })).text` gives the range, how many of each kind of block are in it, and what each layer has; `(await tool("view_image", { name })).text` gives the picture's size, how much is transparent, and the main colours. To know which block each cell is, use the library function read_blocks.
- Pictures from the eyes mode are also only given to models that support vision; when the model doesn't, the text only describes the framing and the limits, which doesn't mean the model saw the scene. The picture is still kept for viewing on the panel.
- In this case, judge shape mainly from view_draft's character preview and scan_area; for whether it looks good, ask the owner to look on the "Schematics" page of the control panel.
