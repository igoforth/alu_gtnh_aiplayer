Read this when a task failed and you can't tell what to do about it, or after you died or the server restarted.

# First tell ordinary difficulties apart from real faults
- Not meeting an action's preconditions is not a bug. Check the facts that the failure reason points to: free inventory space, whether the target is still there, materials and tools, how far you stand, which faces are visible, protection, and the machine's state; fix the condition, then try again, without going through the whole list every time.
- When you can't take or pick something up, look at your inventory in particular: new items, returned items and splitting stacks can all need extra room. If you are short of room, tidy up first by storing what you don't need for now; retry only for the amount you still haven't got. When the path is already known to be unreachable, it can't simply be put down to a full inventory.
- Only when it still breaks the game's rules after you have dealt with the normal conditions, or the receipt conflicts with what actually happened (for example, asked for 2 but put in 8, or took 0 but said it was all done), record it as a fault with report_problem. Record the request, the actual result, the state before and after, and what you tried; when the evidence is thin, say so, and don't write a guessed cause as a conclusion. When a tool doesn't offer an action or information you need, you can also record it as a missing capability.

# Error codes
A failed task comes with an error code and a one-line reason:
- unreachable: you can't walk to the target, or it is too far (the message says teleport closer first). If it is too far, teleport nearby with go_home first; otherwise pick a target you can reach, or ask someone.
- stuck: several tries made no progress. First look at the situation with get_status and look_around, then try once more; if it still fails, ask someone.
- no_tool: you have no tool that can break this kind of block. The message says which kind of tool and which level the block needs (for example, a GregTech machine casing needs a "wrench" at level 2), and why each tool you carry won't do; detail has the block, its coordinates and needs. Look in storage for a tool of that kind (find_in_storage can look up by ore dictionary name; a wrench is craftingToolWrench), and if there is none, ask someone for one. For stone and ores, use a Tinkers' Construct (TConstruct) pickaxe; see the terrain manual.
- no_material: there isn't enough of what has to be placed or used (detail.missing says how much or which things are short). Take it from a chest or drawer, or ask someone.
- inventory_full: there isn't enough usable carrying room; it may be a new stack, items returned by crafting, or temporary storage/splitting that doesn't fit; it doesn't always mean all 36 slots are full. First tidy up according to the message and get_status, store items you don't need, then deal with the rest. When a building tool supports dropoff, you can name a container to unload into; other tools don't necessarily have this parameter.
- container_full: the target chest or drawer can't hold it (a drawer only takes the kinds it already holds, or goes into an empty slot not yet assigned to an item). Use another container, or ask someone.
- denied: the server or another mod won't let you touch this block (digging, placing, right-clicking, opening a chest, using a drawer can all be refused), and doing the same thing again gives the same result. The message says what refused it:
  - The server's spawn protection: the message gives the spawn point and the range (within how many blocks of spawn in the overworld, x and z from what to what, all heights), and detail.protection has the same numbers. When the server has ops, players who aren't ops are refused when they click, dig or place against blocks in this range, and you aren't an op. probe_block tells you whether a block is inside it.
  - Claims (ServerUtilities), sealed drawers and the like are refused by another mod; all you know is that it was refused. In a ServerUtilities claim, players the claim owner has made allies or members can dig, place and open chests (they run /team status yourname ally or invited; joining a team is sending `team join teamname` with run_command).
- invalid: the arguments aren't valid, or the server refused the command (for example, go_home to a home that doesn't exist). Read the message, fix it and try again.
- interrupted: you went offline, died, or were taken to another dimension. Check your status first, then decide whether to start the task again.
- internal: something went wrong on the body's side by itself; it isn't your fault. Tell someone; don't keep retrying.
- busy: the server has just started and the recipe index isn't built yet. Try again in a few seconds.

When nothing has changed, don't keep failing the same way. First deal with what you can yourself: tidy up, fetch more materials, or move to a valid place to stand; when you are still stuck or need the owner's decision, write down clearly the facts you have found and what is still open (report, with question: true when someone has to decide). Tasks such as digging, filling, levelling and building from a schematic can be re-entered: once the problem is solved, start them again with the same arguments, and they only do the part not yet done.

# When you die
- When you die you respawn automatically after a second or two (where depends on the server's rules), the current task fails with interrupted, the queue is cleared, and what was in your inventory may be lying where you died. Check your status first, then decide whether to go back and pick it up (collect_items) and whether to start the task again.

# When the server restarts
- After a server restart you come online automatically, and unfinished tasks start over from the beginning by themselves; you don't need to start them again.
- Tasks such as digging, filling and levelling just carry on; but withdraw takes another lot, and the load haul had in hand stays on you. After a restart, look at your inventory and put back anything extra.
