Read this when you need to see what is in storage, put things into or take them out of chests and drawers, move things between containers, hand things to a player, or pick up things from the ground.

# Inventory and room to work
- Before gathering, taking materials or crafting several times in a row, look at your free slots in get_status and store what you don't need now (minerals, materials from old tasks, duplicate gear), so there is room for new items, products, returned items and split stacks; one free slot is not always enough.
- Tools and Inventory are two display groups of the same 36-slot carried inventory, not a separate free toolbar. Tools with the same name can still differ in durability or data, so the count shown alone doesn't tell you whether they stack or can be used in a recipe.
- When you took 0 or a pickup failed, first look at the reason in the error, how many were actually moved, and how much room your inventory has left. If you are short of room, first store things in a suitable chest/drawer or in a bag you can use, then take the rest; don't drop things on the ground just to free slots. If it is clearly unreachable, deal with the path instead of tidying up or retrying blindly.
- Some slots only give a whole stack or half a stack, so an exact amount can't always be taken; the result states the limit.

# Containers you can use
- Three kinds: storage blocks with a screen (chests, iron chests, chests from various mods), drawers (Storage Drawers), and ME network terminals (see "ME network" below). The buses and hatches of multiblock machines can also be used as containers.
- You use drawers the way a player does: the body walks up to the drawer's front, left-clicks to take and right-clicks to store, with exact amounts. The tasks do these actions for you; just hand the drawer's coordinates to the tool as the container's coordinates.
- When deposit_items puts all of one kind of item into a drawer (that entry in items has no count), the body double-clicks that slot once and everything goes in (10 stacks, 640 items, in about 1 second); with a count it is still exact to the item (put in only 100 of them, and it is 100).
- Where each slot of a drawer is on its front is in data.slots of list_drawers: front is which way the front faces, and hit is the point to click for that slot. To click a slot yourself (for example, double-click while holding something to put it all in), pass those two as they are to use_item's side and hit; there is an example in the inventory manual.
- The container of deposit_items (store) and withdraw_items (take), as well as the supply (where materials are taken from) and dropoff (where things are unloaded) of other tasks, can each be either a chest or a drawer.
- Walking to a container, the store, take and haul tasks don't dig and don't stack blocks to climb on. When there is no way there as the terrain is, they fail with unreachable and nothing has been dug: how to open a way is in the travel manual.
- To move things back and forth between two containers (as many trips as it takes, leaving what was already in your inventory alone): the library function haul_items. It isn't in the tool list, and it starts a task, so write it in a routine: in the program of start_routine, `await tool("haul_items", { from: { x, y, z }, to: { x, y, z }, items: [{ id, meta, count }] })` (without items, it moves everything). For only one or two kinds, doing withdraw_items and then deposit_items yourself works just as well.
- Bags you carry, such as backpacks, can also be stored into and taken from (give bag to deposit_items / withdraw_items); how is in the inventory manual.
- Machines whose screen can be opened and whose slots are recognized can also be used with the store and take tasks: deposit_items puts things into the slots that accept them; withdraw_items by default only takes from the slots recognized as output, and takes from the other slots only with fromInputs:true. When special slots are not recognized, sorting them right isn't guaranteed, so look at the actual slots with open_screen first; a slot that takes no items doesn't on its own tell you how the whole machine is used. Molds, extruder shapes and fuel the owner left in a machine go back where they were once you are done with them.
- For screens the store and take tasks can't handle (things that must go into one particular slot, or slots that must be clicked one by one): open it with open_screen and click it yourself; see the screens manual.

# ME network (Applied Energistics)
- An ME terminal is a screen attached to one face of a cable. In list_containers it is marked [ME terminal on the … face]: what it lists is not its own slots but everything stored in its network, with the real amounts. find_in_containers and list_stock count the network too, and that place is labelled ME network.
- Taking and storing work the same as with a chest: give withdraw_items / deposit_items the coordinates of the block the terminal is on as the container, without side; the body works out which face the terminal is on and walks up to its front to click it. Amounts are exact to the item; when the network doesn't have enough, it still counts as "done": look at missing.
- Several terminals of the same network see the same things: only the nearest one lists the contents, and the others say the same ME network as the terminal at …; they are not empty. Taking from any of these terminals is the same, so pick the one on your way.
- A terminal marked dark is off: the network has no power, or this terminal didn't get a channel. You can't see what is in it or store or take anything, which doesn't mean the network is empty; the owner has to fix this.
- When the network can't hold something (the storage cells are full, or no cell will take that kind of item), deposit_items fails with container_full, and whatever didn't go in is still on you.
- When a terminal won't open, or it lists things but you can't take a single one out (denied), the network's security terminal hasn't given you permission: ask the owner to add you in the security terminal.
- For now only storing and taking items is done. Fluids in the network, and ordering items in the terminal so the network crafts them automatically, aren't done yet: to use them, look for yourself with open_screen, and if you can't do it, tell the owner so.
- ME Drives, ME Chests and ME Interfaces are listed like ordinary containers: what a drive lists is the storage cells themselves; they are the owner's storage, so don't take them.

# Things in covers
- A cover is a GregTech plate attached to one face of a machine or pipe (conveyor, pump, slot expansion…). The slot expansion cover (槽位扩展) has 9 slots of its own, and the owner often keeps things like molds and programmed circuits in it.
- These things are not in the machine's own slots: list_containers, find_machines and inspect_block list the cover on each face and what it holds separately; find_in_containers finds them, and that place says "in the cover … on its west face", followed by the container to take it from.
- To take and put: add side (which face) and sneak: true to the container position. `withdraw_items { container: { x: -525, y: 70, z: 41, side: "west", sneak: true }, items: [{ id: "gregtech:gt.metaitem.01", meta: 32322, count: 1 }] }`. The body walks over and clicks that face while sneaking; what opens is the cover's own screen, and it stores into or takes from that screen.
- This works in general: for some blocks, clicking a different face, or sneaking or not, opens a different screen. side and sneak tell the body how to click; to open it and look yourself, use open_screen's side and sneak (see the screens manual).

# Fluid tanks
- What is in a block that holds fluid right now (a machine's tank, a storage tank, a Super Tank) is written in the results of inspect_block, list_containers and find_machines: each tank reads amount of capacity mB fluid name [fluid internal name], and an empty tank reads empty.
- deposit_items / withdraw_items move items; they don't pump fluid out of a tank directly. Fluids can be filled and emptied with containers that support them, output automatically by machines, or moved through existing pipes; when a screen has a fluid slot you can operate, hold the container with click_slot and click the fluid slot with use_control. What is supported and the capacities are in the tool results; see the crafting, screens and gregtech manuals.

# Looking at storage
- **When the owner talks about the things in some place, look around that place, not around yourself.** The tools below (and look_around, find_blocks, find_machines) look around you by default; give at (a coordinate) to look around that place instead. "The chests over here by me": first find the owner with inspect_entity, and give their position as at. "The chest next to the drawer controller": give the drawer controller's coordinates as at. When you are standing dozens of blocks away, looking around yourself finds nothing, which doesn't mean there is nothing.
- When you only want to know where a few things are: find_in_containers, which can look up several things at once by id or ore dictionary name. It also searches the covers on machines (see "Things in covers" above).
- To know everything this storage area holds: the library function list_stock, which merges the contents of every chest and drawer in range into one total list, largest first; contains filters by name, and below shows only those under some amount. Library functions aren't in the tool list; call one with a one-line program in run_program: `return (await tool("list_stock", { contains: "steel" })).text`; to compute further, use r.data.items (see "Library functions" in the routines manual).
- To look at containers one by one: list_containers, 20 per page from nearest to farthest. On a page, each container lists only its first 30 kinds of things; a line ending in "… and N more kinds" has more that weren't listed.
- To look into one container (a big chest or an ME network with hundreds of kinds of things): give list_containers at (that container's coordinates) and radius: 0. Its kinds come 60 a page (an ME network's most numerous first), and page goes on through them.
- To see only some kinds: add query with words of a name, id or ore dictionary name (query: "steel plate"); a kind is listed when every word is found in it, and the line says how many of how many match. It works around you too, for every container on the page. A name in your own language is matched only among the first 2000 kinds of a container.
- In a program, the items of each container in r.data.containers are complete when several containers are listed; with radius 0 they are the page.
- A drawer controller ([drawer controller]) holds nothing itself; it manages a group of drawers: give its coordinates to the library function list_drawers, which lists what each slot it manages holds, the real amount, and which drawer block it is in; below lists only those under some amount. Call it with run_program the same way: `return (await tool("list_drawers", { x, y, z, below: 128 })).text`. When taking from a drawer, use the drawer block that slot is in as the container's coordinates.
- These results are all paged, and they start by saying how many there are in all and which ones this page has. To see everything, turn the pages; don't take one page as the whole.
- The amounts in drawers are the real stock (one slot can hold tens of thousands).

# Containers hooked up to pipes
- A container marked AUTOMATED has a hopper or pipe connected next to it and is part of the owner's automation: things you put in may be pulled out right away, and taking things out may interrupt production.
- If the owner told you how to use it, do as they said; if not, ask before you touch it. When the owner tells you to "put it in a chest" and there are several chests to choose from, the one not marked AUTOMATED won't get mixed up with what the pipes bring in.

# When the owner points at something
- When the owner speaks, the line under their message says only where they stand and in which dimension. When they say "this", "that chest" or "the one in front of me", call `inspect_entity { player }` straight away: it says which way they face, what their crosshair points at, which containers are in front of them, and what they hold and wear. Go by what they are pointing at, and next by the nearest one in front of them. It shows the moment you look, so look before they move on.
- When two both fit and they aren't pointing at either, ask first.

# Storing and taking
- Items are a list, items, each { id, meta, count }: no meta means any meta, no count means all of it. In a tool result written id/meta (gregtech:gt.metaitem.01/11305), the number after the slash is the meta.
- withdraw_items counts as "done" even when the container doesn't have enough: look at missing in the result.
- Storing into drawers: a kind of item can only go into the slot that already holds it, or an empty slot not yet assigned to an item; if there is neither, it doesn't fit (container_full). So drawers suit storing and taking a fixed few kinds of things; when unloading assorted things you dug up, still look for a chest.
- denied: doing the same thing again gives the same result; see the failures manual.
- When moving dozens of kinds of things one by one ("move everything under 128 in the drawers to that chest"), don't call the tools one at a time yourself: write a routine; see the routines manual.

# Moving a container with its contents (dolly)
- If you just dig up a chest or drawer, what is inside spills all over the ground. To move it somewhere else with its contents, this pack uses the dolly (JABBA's Dolly, id JABBA:mover):
  - Pick up: `use_item { item: { id: "JABBA:mover" }, on: { x, y, z } }`, with on set to that container. The whole container goes into the dolly with its contents; in the result the dolly becomes "Dolly (Full)", and its old spot is empty.
  - Put down: walk to the place, `use_item { item: { id: "JABBA:mover" }, on: coordinates of the block below, side: "up" }`, and it is put on top of that block.
  - Walking with a full dolly is slower.
- Some of the owner's automated lines are set up exactly this way: put a drawer full of materials on top of an input bus, the things drop in by themselves, and the machine starts.

# Handing things over and picking things up
- give_items walks up to a player and throws the things to them (unreachable if they aren't nearby, no_material if you don't carry the thing).
- collect_items picks up the dropped items around a position (underwater too); without a position, around your feet. Items of the same kind may still stack with zero free slots, so go by the room left and the reason given. By default it doesn't dig a path or stack blocks; `dig:true` lets it dig natural blocks to open a way, and `climb:true` lets it stack blocks. Not being able to get there doesn't mean everything was picked up: the failure result's `remaining` lists every item still in range, with amounts, coordinates and reasons. `pickedUpStacks` counts only pickups the game confirmed; drops that merged or vanished don't count as picked up.
- Being able to swim underwater doesn't mean being able to breathe: when you aren't invulnerable, it stops with interrupted as your air is about to run out, and you are still underwater (it doesn't take you back to the surface); actually dying interrupts by the usual rules.

# Whose things they are
- What is in other players' chests and drawers is theirs. The storage in the owner's base can be used for the jobs they give you; say so when you take a lot at once (several stacks, or enough to use up some kind of thing). What they said not to touch, you don't touch.
