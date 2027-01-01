Read this when a task failed and you can't tell what to do about it, or after you died or the server restarted.

# Error codes
A failed task comes with an error code and a one-line reason:
- unreachable: you can't walk to the target, or it is too far (the message says teleport closer first; go_home teleports).
- stuck: several tries made no progress. A walk that got stuck says where it stopped, what blocked its last step, whether it is in flowing water and whether the server moved you (travel manual).
- no_tool: you have no tool that can break this kind of block. The message says which kind of tool and which level the block needs (for example, a GregTech machine casing needs a "wrench" at level 2), and why each tool you carry won't do; detail has the block, its coordinates and needs. find_in_containers looks tools up by ore dictionary name (a wrench is craftingToolWrench). For stone and ores, a Tinkers' Construct (TConstruct) pickaxe; see the terrain manual.
- no_material: there isn't enough of what has to be placed or used (detail.missing says how much or which things are short).
- inventory_full: there isn't enough usable carrying room; it may be a new stack, items returned by crafting, or temporary storage/splitting that doesn't fit, and doesn't always mean all 36 slots are full. A building tool with dropoff unloads into the container you name; other tools don't necessarily have this parameter.
- container_full: the target chest or drawer can't hold it (a drawer only takes the kinds it already holds, or goes into an empty slot not yet assigned to an item).
- denied: the server or another mod won't let you touch this block (digging, placing, right-clicking, opening a chest, using a drawer can all be refused), and doing the same thing again gives the same result. The message says what refused it:
  - The server's spawn protection: the message gives the spawn point and the range (within how many blocks of spawn in the overworld, x and z from what to what, all heights), and detail.protection has the same numbers. When the server has ops, players who aren't ops are refused when they click, dig or place against blocks in this range, and you aren't an op. probe_block tells you whether a block is inside it.
  - Claims (ServerUtilities), sealed drawers and the like are refused by another mod; all you know is that it was refused. In a ServerUtilities claim, players the claim owner has made allies or members can dig, place and open chests (they can run `/aiteam` in game to invite and add bots across claims, GTNH Teams and BetterQuesting parties at once, or `/team status yourname invited` followed by `quest_book { action: "join_party" }` / `run_command` `team join teamname`).
- invalid: the arguments aren't valid, or the server refused the command (for example, go_home to a home that doesn't exist); the message says which.
- interrupted: you went offline, died, or were taken to another dimension.
- outmatched: attack weighed the fight and it is not one you win (combat manual).
- internal: a fault on the body's side, not in what you asked; the same call fails the same way.
- busy: the server has just started and the recipe index isn't built yet; it takes a few seconds.

Tasks such as digging, filling, levelling and building from a blueprint can be re-entered: started again with the same arguments, they do only the part not yet done.

# When you die
- When you die you respawn automatically after a second or two (where depends on the server's rules), the current task fails with interrupted, and the queue is cleared. The notice of your death gives where you died, what became of your inventory (the grave's coordinates when OpenBlocks graves are enabled and one was placed, dropped items at the death site when graves are off or could not be placed, or kept), and where you respawned (with your bed, or near spawn because no bed was set or your bed was missing or obstructed).
- Right-clicking an unobstructed bed during the day (use_item { on: { x, y, z } }) sets your respawn point there immediately; at night it lies down in the bed until morning (setting spawn only if the night skips).
- Where graves are on, hit your own grave at the coordinates the death notice gives (dig_blocks with its position; ignoreThreats: true pushes past creatures guarding it when you are unarmed) and everything in it comes back to you, worn armour onto you; then it breaks by hand. Someone else's grave with things in it breaks only with a shovel in hand. Graves left standing spawn skeletons (and bats) in the dark. When items dropped on the ground instead, collect_items picks them up.

# When creatures come after you
- Your body deals with them by itself, and the running task waits and then starts again from the beginning, as after a restart (combat manual).

# When the server restarts
- After a server restart you come online automatically, and unfinished tasks start over from the beginning by themselves.
- Tasks such as digging, filling and levelling just carry on; but withdraw takes another lot, and the load haul had in hand stays on you.
