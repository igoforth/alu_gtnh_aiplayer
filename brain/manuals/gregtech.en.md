Read this before clicking a GT machine, bus, hatch or pipe while holding a GregTech tool (wrench, screwdriver, soft mallet, crowbar, hammer, soldering iron, wire cutter) or a cover: where on a face you click decides which face it acts on (the 3×3 grid).

# The 3×3 grid: click one face, act on which face
- A GT block has six faces (up, down, east, south, west, north). When you click a face holding a tool, GT looks not only at which face you clicked but at which point on that face: the face is cut at 0.25 and 0.75 into a 3×3 grid of nine cells.
  - Click the middle cell: it acts on the face you clicked.
  - Click the cell in the middle of one of the four edges: it acts on the face next to that edge (click the north edge of the top face, and it acts on the north face).
  - Click one of the four corners: it acts on the face opposite the one you clicked (click a corner of the top face, and it acts on the bottom face).
- So standing in front of one face, you can change all six faces. When a player holds a tool, the client draws these nine cells on the face; you can't see that picture, so you choose the cell with use_item's side (which face to click) and hit (which point to click).
- hit is { x, y, z }, each from 0 to 1, counted from the lowest corner of the block (west, down, north). On the face you click, the number perpendicular to it is 0 or 1 (clicking the top face, y is 1; clicking the west face, x is 0), and the other two numbers choose the cell: below 0.25 is the west / lower / north edge, above 0.75 is the east / upper / south edge, and in between is the middle.
  - Clicking the top face (side: "up"), to act on: up { x: 0.5, y: 1, z: 0.5 }; north { x: 0.5, y: 1, z: 0.1 }; south { x: 0.5, y: 1, z: 0.9 }; west { x: 0.1, y: 1, z: 0.5 }; east { x: 0.9, y: 1, z: 0.5 }; down (any corner) { x: 0.1, y: 1, z: 0.1 }.
  - Clicking the north face (side: "north", z is 0), to act on: north { x: 0.5, y: 0.5, z: 0 }; up { x: 0.5, y: 0.9, z: 0 }; down { x: 0.5, y: 0.1, z: 0 }; west { x: 0.1, y: 0.5, z: 0 }; east { x: 0.9, y: 0.5, z: 0 }; south (a corner) { x: 0.1, y: 0.1, z: 0 }. Work out the other faces the same way.
- Without hit, it clicks the very middle, and acts on the face you clicked.
- Face numbers (mFacing in the block's data, s of a cover): 0 down, 1 up, 2 north, 3 south, 4 west, 5 east.

# What each tool does when you click
- "The face it acts on" below is the face worked out with the 3×3 grid above; but **when the face you click already has a cover on it, it acts on that clicked face itself** (except the wrench, soldering iron and wire cutter, which always follow the 3×3 grid).
- Wrench on a machine, bus or hatch: turns its facing (the output face) to the face it acts on. Wrench on a single-block machine while sneaking: turns its front (the face with the screen).
- Wrench on a **GT6-style fluid pipe**: in normal mode, not sneaking, it toggles the connection of the face it acts on by the 3×3 grid; while sneaking it toggles that face's input disable instead, which is a different operation. Connections and disabled inputs are read separately in `mConnections` and `mDisableInput`. This pack has GT6-style pipes enabled, and quest 47a also explains this use; don't mix up the tools for fluid pipes and for wires.
- Screwdriver: changes the mode of the cover on the face you click (each click moves to the next one). The screwdriver doesn't follow the 3×3 grid: to change a face's cover, click that face.
- The front of a single-block machine is always one of the four side faces, and the output face is never the front: sneak-wrenching toward up or down turns the output face instead, and turning the front onto the output face moves the output to the opposite face.
- Screwdriver on a single-block machine, on its output face or its front only: it toggles whether items and fluids may enter through the output face (`mAllowInputFromOutputSide`); while sneaking it toggles the input filter (`mDisableFilter`; with the filter on, pipes and hoppers can insert only what the machine's recipes take). When that face has a cover, the same click also steps the cover's mode: read both afterwards.
- Cover modes of the Electric Pump and Conveyor (data d; the screwdriver steps +1, sneaking -1, through 12): 0 export, 1 import; 2 and 3 the same only while the machine is switched on; 4 and 5 only while it is switched off; 6 to 11 are the same six with the other direction also let through that face (in 0 to 5 it is shut). A cover just put on is at 0, export.
- Soft mallet: stops the machine / lets it carry on (each click toggles).
- Hammer (hard hammer): when the face it acts on has no cover, clicking while sneaking toggles the machine's auto-input and auto-output, and clicking without sneaking toggles mute; with a cover, it changes that cover's work interval.
- Crowbar: click while sneaking to take the cover off the face it acts on; it drops on the ground.
- Wire cutter: toggles the connection of the face it acts on for GT6-style wires/cables by the 3×3 grid; it is not the tool for connecting fluid pipes. The soldering iron also connects cables, and whether it uses solder depends on the configuration; its redstone settings on machines are another use. First make sure whether you are clicking a fluid pipe, a cable or a machine, rather than choosing a tool by lumping them together as "pipes and cables".
- Putting on a cover: click **while sneaking** holding the cover (sneak: true), and it goes on the face it acts on (if that face already has a cover, it won't go on). Clicking without sneaking opens the machine's screen instead and doesn't put it on.
- Clicking with an empty hand or holding something else: a face with a cover hands the click to the cover first (some covers open their own screen); otherwise it opens the machine's screen.

# How to know what the click did
- After use_item clicks a block, the result says which values in the block's own stored data changed (like data changed: mFacing 1 → 4). If nothing changed, it says so. Numbers that keep changing while the machine runs (progress, energy) aren't counted.
- Tested in game (test server, Output Bus (LV)): clicking the middle of the top face, mFacing became 1 (up); the north edge of the top face → 2 (north); a corner of the top face → 0 (down); the east edge of the top face → 5 (east). Clicking the west edge of the top face while sneaking with a conveyor → a conveyor went on the west face (cover s 4). Screwdriver on the middle of the west face → the mode d of the conveyor on the west face went 0 → 1; screwdriver on the west edge of the top face → nothing changed. Wrench on the upper edge of the west face, which has a cover → mFacing became 1 (the wrench still follows the 3×3 grid).
- To see what each face of a block is like now: inspect_block (its facing, the cover on each face).
- Whether a pipe or cable is joined on a side: inspect_block names the joined sides of the piece; trace_network follows the whole run and names the places where two pieces side by side are not joined (see the terrain manual).

# Placing, breaking, and what a block keeps
- A pipe or cable joins only the block it was placed against, not every neighbour: in place_blocks give against (terrain manual). A machine placed against a pipe is joined by that pipe. Joins are added later with the wrench (pipes) or the wire cutter or soldering iron (cables).
- A machine's item and fluid auto-output are off when it is placed: switch them on in its screen (itemAutoOutput, fluidAutoOutput).
- A machine taken down with the wrench keeps its covers and their settings in the item. It loses its auto-output switches, the two screwdriver settings and any fluid inside. A Super Tank or Quantum Tank keeps its fluid and its settings; the other tanks and the boilers keep nothing.
- A cover taken off with the crowbar keeps nothing: put back on, it is at mode 0. Note the mode before removing one.
- Breaking a pipe takes a wrench whose level is at least the pipe material's: Tin and Steel 3, Bronze and Electrum 2, Brass and Copper 1. A wrench's level comes from what it is made of (a Steel wrench is level 3). Insulated cable takes a wire cutter of level 1.

# Buses, buffers, pumps, solar boilers
- Input Bus: the screwdriver toggles its filter (on: it accepts only items its machine's recipes use); sneaking it steps through sort on with one slot per item, both off, and sort on without the limit (the default).
- Chest Buffer: the screwdriver on its output face sets the target stack size, +1 or sneaking -1, 0 for off; on other faces it does nothing. Its screen has: emit energy, sort stacks, redstone when full, invert that signal, and stocking mode (with a target size, it tops the destination up to that amount; without the mode it moves only stacks of at least the target size).
- Pump (the one that takes Mining Pipe): the pipe goes down only through air and fluid, so the column under it has to be dug open down to the fluid. It pumps what is connected within 10 blocks each way at LV, 20 at MV, 40 at HV. With nothing left and solid ground below, it switches itself off and draws its pipes back in. Its fluid auto-output is off until switched on.
- Solar boilers fed ordinary water lose output: full for the first 15 hours of making steam, then falling to a third by 25 hours (bronze 120 to 40 L/s, steel 360 to 120 L/s). Breaking and re-placing the boiler is the only reset; distilled water never does this.
- An ordinary cell takes exactly 1000 mB or nothing. A Large Fluid Cell takes any amount up to its size, one cell at a time (a stack of several takes none).

# Fluid units and flow rates
- **mB is a millibucket, a thousandth of a bucket, not a millilitre (mL). 1 L in GregTech fluid tooltips is the same amount as 1 mB in tool results; 1 bucket = 1000 mB = 1000 GT L.** Don't apply the real-world `1 L = 1000 mL` and multiply GT fluid numbers by an extra 1000.
- `200 L/s` in a GT pipe tooltip is `200 mB/s`; at the nominal 20 ticks per second, that averages `10 mB/t`. `L/sec` means the same as `L/s`; to compare `/t` with `/s`, put them on the same time basis first, and when the server lags, the actual throughput per wall-clock second can be lower.
- The nominal flow rate is not the amount actually supplied. Connections, disabled inputs, whether the pipe suits the temperature or a gas, supply and demand upstream and downstream, splits and bottlenecks can all affect what flows; don't say a production line is fully supplied from the pipe's name, the tank capacity or the nominal speed alone.
- This explanation is about GT's fluid units; check first what units mean in other mods or sources when it is unclear. Capacity, consumption per round and flow per second are also different quantities and can't be compared directly.

# Fluid cells and fluid slots
- A cell's name doesn't change with the fluid inside it. The inventory slots and cursor in open_screen, and the items in get_status, show `container: contents/capacity`; that is the real content of this cell, not a hint about a sample item. When this isn't reported, it doesn't mean the cell is empty.
- The fills/drains of a fluid control describe the slot's direction. When the cursor holds a container that supports the native fluid interface, `one cursor container can accept N mB` is the amount it can take right now, as the item's own simulation gives it (worked out on a copy, without changing the container); 0 can mean it already holds another fluid, is full, or doesn't accept this one; read it together with container.
- The installed GT Large Stainless Steel Fluid Cell (32408) supports partial filling. Tested in game: an empty cell took 10368 mB of Molten Rubber at once from a Chemical Reactor's output slot, with a capacity of 64000; one already holding 60000 mB of the same liquid took only 4000 more; a full cell, or one already holding water, took no rubber. The normal action is to hold the cell on the cursor and then click the fluid slot with use_control; there is no remote, exact fluid transfer action.
- Look at the amounts in both the machine's tank and the container before and after filling or emptying. When an old log has only the cell's name, it can't be used to say the cell was empty at the time.

# Think before you change things
- The facings and covers of buses, hatches and machines are part of the owner's automation: turn an output face and things get sent somewhere else. Before changing one, note the original value (the result has was), and if you get it wrong, change it back to that value.
