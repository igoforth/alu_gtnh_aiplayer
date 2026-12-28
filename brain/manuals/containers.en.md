Read this when you need to see what is in storage, put things into or take them out of chests and drawers, move things between containers, hand things to a player, pick up things from the ground, or order things from an ME or Logistics Pipes network.

# Inventory
- Tools and Inventory are two display groups of the same 36-slot carried inventory, not a separate free toolbar. Tools with the same name can still differ in durability or data, so the count shown alone doesn't tell you whether they stack or can be used in a recipe.
- Some slots only give a whole stack or half a stack, so an exact amount can't always be taken; the result states the limit.

# Containers you can use
- Three kinds: storage blocks with a screen (chests, iron chests, chests from various mods), drawers (Storage Drawers), and ME network terminals (see "ME network" below). The buses and hatches of multiblock machines can also be used as containers.
- The body clicks a block only on a face it sees, as a player does. The store and take tasks walk to where one is in view; open_screen opens from where you stand, and fails out_of_reach when blocks stand between you and it.
- Drawers: the body walks to the drawer's front, left-clicks to take and right-clicks to store, in exact amounts. Give the drawer's coordinates as the container.
- deposit_items with no count for a kind of item double-clicks the drawer slot and everything of that kind goes in; with a count it is exact to the item.
- Where each slot of a drawer is on its front is in data.slots of list_drawers: front is which way the front faces, and hit is the point to click for that slot. To click a slot yourself (for example, double-click while holding something to put it all in), pass those two as they are to use_item's side and hit; there is an example in the inventory manual.
- The container of deposit_items and withdraw_items, and the supply and dropoff of other tasks, can each be a chest or a drawer.
- Walking to a container, the store, take and haul tasks don't dig and don't stack blocks to climb on. When there is no way there as the terrain is, they fail with unreachable and nothing has been dug: how to open a way is in the travel manual.
- To move things between two containers in as many trips as it takes, leaving your own inventory alone: the library function haul_items. It starts a task, so it is called in a routine: in the program of start_routine, `await tool("haul_items", { from: { x, y, z }, to: { x, y, z }, items: [{ id, count }] })` (without items, it moves everything).
- Bags you carry, such as backpacks, can also be stored into and taken from (give bag to deposit_items / withdraw_items); how is in the inventory manual.
- Machines whose screen can be opened and whose slots are recognized work with the store and take tasks: deposit_items puts things into the slots that accept them; withdraw_items takes from the slots recognized as output, and from the other slots only with fromInputs:true. When special slots are not recognized, sorting isn't guaranteed: open_screen shows the actual slots.
- For screens the store and take tasks can't handle (things that must go into one particular slot, or slots that must be clicked one by one): open it with open_screen and click it yourself; see the screens manual.
- **Block turns**: chests, drawers, terminals, and other container blocks are used in arrival order across bots and human players (`withdraw_items`, `deposit_items`, `haul_items`, `order_items`, `cancel_order`, and `supply` / `dropoff` on area and blueprint tasks). Human players are never refused and hold the block while they have its screen open. Pass `failIfBusy: true` to fail immediately (`block_busy`) when another container can be tried instead; `list_containers` and `inspect_block` show who holds or waits for a block.

# ME network (Applied Energistics)
- An ME terminal is a screen attached to one face of a cable. In list_containers it is marked [ME terminal on the … face]: what it lists is not its own slots but everything stored in its network, with the real amounts. find_in_containers and list_stock count the network too, and that place is labelled ME network.
- Taking and storing work the same as with a chest: give withdraw_items / deposit_items the coordinates of the block the terminal is on as the container, without side; the body works out which face the terminal is on and walks up to its front to click it. Amounts are exact to the item; when the network doesn't have enough, it still counts as "done": look at missing.
- Several terminals of the same network see the same things: only the nearest one lists the contents, and the others say the same ME network as the terminal at …; they are not empty.
- A terminal marked dark is off: the network has no power, or this terminal didn't get a channel. Nothing can be seen, stored or taken through it, which doesn't mean the network is empty.
- When the network can't hold something (the storage cells are full, or no cell will take that kind of item), deposit_items fails with container_full, and whatever didn't go in is still on you.
- When a terminal won't open, or it lists things but none can be taken out (denied), the network's security terminal hasn't given you permission; the owner adds you there.
- The store and take tasks move items only. Fluids in the network go through open_screen. Having the network craft something: see "Ordering from a network" below.
- ME Drives, ME Chests and ME Interfaces are listed like ordinary containers: what a drive lists is the storage cells themselves.

# Ordering from a network
- Some networks make or deliver things on request. Orders are taken at an ME terminal, or at a Logistics Pipes Request Logistics Pipe or Request Table.
- list_offers { at } lists what the network has and what it can make; query narrows it by a word of the name or id, and limit sets how many a page holds.
- order_items { at, query, count } walks there, asks the network what the order would use and lack, and starts it. query is the item's id ("mod:name/meta") or its name; a name several things share is answered with the list of them to pick from. quoteOnly: true stops after the quote.
- When the network lacks something, nothing is started and the result lists what is missing.
- The task ends when the order is started, not when the goods are there. The result says where they arrive:
  - ME network: into the network's storage; withdraw_items at a terminal takes them. list_orders shows each crafting CPU, what it makes and how much is left.
  - Logistics Pipes: into an inventory touching the request pipe, onto the ground at the pipe when none touches it, or into the Request Table's own slots. Nothing reports arrival: look there.
- ME network: choices { cpu } names the crafting CPU; without it the network picks. no_cpu: every CPU is busy or too small.
- A plain Request Logistics Pipe opens only with a wrench in your inventory; a Mk2 pipe and a Request Table open bare-handed.
- A Request Table's sorting slot sends what is put into it into the network, one stack at a time, and holds a stack the network has no place for. To send many things in, find the slot's number with open_screen and give it to deposit_items as "slots": the task feeds the slot as it empties, and "leftInSlots" in the result is what stayed there.
- denied: the network's security does not let you order; the owner adds you.
- cancel_order { at, cpu } stops the job on one ME crafting CPU; what it already made stays in the network. A Logistics Pipes order stays ordered.
- An ME network also makes fluids: order_items with the fluid's name (as list_offers shows it) or internal name as query, and count in mB. Logistics Pipes: items only.

# Things in covers
- A cover is a GregTech plate attached to one face of a machine or pipe (conveyor, pump, slot expansion…). The slot expansion cover (槽位扩展) has 9 slots of its own.
- These things are not in the machine's own slots: list_containers, find_machines and inspect_block list the cover on each face and what it holds separately; find_in_containers finds them, and that place says "in the cover … on its west face", followed by the container to take it from.
- To take and put: add side (which face) and sneak: true to the container position. `withdraw_items { container: { x: -525, y: 70, z: 41, side: "west", sneak: true }, items: [{ id: "gregtech:gt.metaitem.01/32322", count: 1 }] }`. The body walks over and clicks that face while sneaking; what opens is the cover's own screen, and it stores into or takes from that screen.
- For some blocks, clicking a different face, or sneaking or not, opens a different screen. side and sneak tell the body how to click; open_screen takes the same side and sneak (screens manual).

# Fluid tanks
- What is in a block that holds fluid right now (a machine's tank, a storage tank, a Super Tank) is written in the results of inspect_block, list_containers and find_machines: each tank reads amount of capacity mB fluid name [fluid internal name], and an empty tank reads empty.
- deposit_items / withdraw_items move items, not fluid. Fluids are filled and emptied with containers that support them, output automatically by machines, or moved through existing pipes; at a fluid slot you can operate, hold the container with click_slot and click the slot with use_control (screens and gregtech manuals).

# Looking at storage
- The tools below (and look_around, find_blocks, find_machines) look around you by default; at (a coordinate) looks around that place instead. For "the chests over here by me", the owner's position from inspect_entity is the at.
- When you only want to know where a few things are: find_in_containers, which looks up several things at once: items is a list of strings, each an item id ("mod:name/meta"; "mod:name/*" for every meta of it), an ore dictionary name as it is ("plateSteel") or an item's name. It also searches the covers on machines (see "Things in covers" above).
- To know everything this storage area holds: the library function list_stock, which merges the contents of every chest and drawer in range into one total list, largest first; query filters by a word of the name or id, and below shows only those under some amount. Library functions aren't in the tool list; call one with a one-line program in run_program: `return (await tool("list_stock", { query: "steel" })).text`; to compute further, use r.data.items (see "Library functions" in the routines manual).
- To look at containers one by one: list_containers, 20 per page from nearest to farthest. On a page, each container lists only its first 30 kinds of things; a line ending in "… and N more kinds" has more that weren't listed.
- To look into one container (a big chest or an ME network with hundreds of kinds of things): give list_containers at (that container's coordinates) and radius: 0. Its kinds come 60 a page (an ME network's most numerous first), and page goes on through them.
- To see only some kinds: add query with words of a name, id or ore dictionary name (query: "steel plate"); a kind is listed when every word is found in it, and the line says how many of how many match. It works around you too, for every container on the page. A name in your own language is matched only among the first 2000 kinds of a container.
- In a program, the items of each container in r.data.containers are complete when several containers are listed; with radius 0 they are the page.
- A drawer controller ([drawer controller]) holds nothing itself; it manages a group of drawers: give its coordinates to the library function list_drawers, which lists what each slot it manages holds, the real amount, and which drawer block it is in; below lists only those under some amount. Call it with run_program the same way: `return (await tool("list_drawers", { x, y, z, below: 128 })).text`. When taking from a drawer, use the drawer block that slot is in as the container's coordinates.
- These results are paged, and start by saying how many there are in all and which ones this page has; limit sets how many a page holds.
- The amounts in drawers are the real stock (one slot can hold tens of thousands).

# Containers hooked up to pipes
- A container marked AUTOMATED has a hopper or pipe connected next to it and is part of the owner's automation: things you put in may be pulled out right away, and taking things out may interrupt production.

# When the owner points at something
- A message carries only where its speaker stood and in which dimension. `inspect_entity { player }` says which way they face, what their crosshair points at, which containers are in front of them, and what they hold and wear, at the moment you look.

# Storing and taking
- Items are a list, items, each { id, count }. id is written "mod:name/meta", as tool results show it (gregtech:gt.metaitem.01/11305: the number after the slash is the meta); an id whose only meta is 0 is written alone (minecraft:stick), and "mod:name/*" is any meta of it. No count means all of it.
- withdraw_items counts as "done" even when the container doesn't have enough: look at missing in the result.
- Storing into drawers: a kind of item can only go into the slot that already holds it, or an empty slot not yet assigned to an item; with neither, it doesn't fit (container_full).

# Moving a container with its contents (dolly)
- A chest or drawer that is dug up spills its contents on the ground. The dolly (JABBA's Dolly, id JABBA:mover) moves it with its contents:
  - Pick up: `use_item { id: "JABBA:mover", on: { x, y, z } }`, with on set to that container. The whole container goes into the dolly with its contents; in the result the dolly becomes "Dolly (Full)", and its old spot is empty.
  - Put down: walk to the place, `use_item { id: "JABBA:mover", on: coordinates of the block below, side: "up" }`, and it is put on top of that block.
  - Walking with a full dolly is slower.

# Handing things over and picking things up
- give_items walks up to a player and throws the things to them (unreachable if they aren't nearby, no_material if you don't carry the thing).
- collect_items picks up the dropped items around a position (underwater too); without a position, around your feet. Items of the same kind may still stack with zero free slots, so go by the room left and the reason given. By default it doesn't dig a path or stack blocks; `dig:true` lets it dig natural blocks to open a way, and `climb:true` lets it stack blocks. Not being able to get there doesn't mean everything was picked up: the failure result's `remaining` lists every item still in range, with amounts, coordinates and reasons. `pickedUpStacks` counts only pickups the game confirmed; drops that merged or vanished don't count as picked up.
- Being able to swim underwater doesn't mean being able to breathe: when you aren't invulnerable, it stops with interrupted as your air is about to run out, and you are still underwater (it doesn't take you back to the surface); actually dying interrupts by the usual rules.
