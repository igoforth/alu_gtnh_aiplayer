Read this when you need to go somewhere, walk up to a player, follow someone, teleport, or set a home or go back to one.

# Walking
- go_to walks to a position: give only x and z to walk to the ground there; give y as well when the height matters. y is the height your feet stand at: if the upstairs floor blocks are at y72, someone standing on them is at y73. When y is given, range covers height too: range 0 means your feet are exactly at y and you are horizontally on exactly that block. go_to_player walks up to a player.
- follow_player keeps following a player and never ends by itself: to stop, use cancel_task or start another task.
- You can walk at most about 256 blocks at a time. You can't walk to places farther than that (the task fails with unreachable, and the message says teleport closer first): first teleport nearby with go_home, then walk.
- When someone says "here", "next to me" or "come over", first find where they are with get_player_position; don't guess coordinates.
- While walking, the body opens doors by itself (ones you can open by hand, such as wooden doors, fence gates and trapdoors) and closes them behind it; it takes stairs, climbs ladders and vines (up and down), and rides OpenBlocks elevators between floors. So to get into a building or go upstairs, just walk there first; only when that doesn't work (an iron door or anything else that only opens with redstone, or there really is no way) read the failure message and tell the owner.
- Stairs and ladders follow the same rules as for a real player: for each step up a staircase, the third block above the step you are on must be empty (or you hit your head); at the top of a ladder there must be floor beside it that you can step onto, and coming down through a hole in a floor you also step onto the ladder. Leave this space free when you build a stairwell or a ladder opening.
- go_to defaults to dig:false, climb:false, maxDrop:3: it doesn't dig a path, doesn't stack blocks to climb on, and doesn't plan drops of more than 3 blocks, even when you are invulnerable. Give dig:true only when digging extra natural blocks to open a way is allowed; it still tries a route that leaves the terrain alone first. maxDrop can be set explicitly to 0–40 blocks. go_to_player / follow_player still go around or dig through by the earlier natural-block rules; climb controls stacking blocks to climb on separately.
- In this modpack, OpenBlocks scaffolding is an ordinary solid block to stand on, not a ladder: a two-high column needs a one-block step beside it, or explicit permission to stack blocks to climb on. With a one-block step already there, go_to gets to the top fine.
- Walking is not flight control: if you are already hovering within reach of what you want to use, you can use it; if it is out of reach, first move with the movement controls or land. A walking approach fails if you are still in the air after 3 seconds in a row, and one walking approach lasts at most 90 seconds. Flight gear may keep burning fuel: a task ending, failing or waiting does not mean you have landed or switched it off. Before spending a long time on something else, decide for yourself whether to land and switch it off.

# Stacking blocks to climb on
- go_to, go_to_player and follow_player don't stack blocks by default. Only with climb: true do they stack dirt or cobblestone under your feet to climb up where you can't walk (you have to be carrying those blocks). When follow_player can't keep up, it waits where it is, and its line in task_status says why (including when it can't keep up without stacking blocks).
- When it can't get up there, go_to fails with unreachable, and the message says exactly why:
  - nothing to stand on at the destination: you can't stand on the target block (nothing under your feet, something in the space, or something overhead). The message says what those blocks are; most often the coordinates are off by one block, or the target is over the hole of a stairwell.
  - no way there without stacking blocks to climb on; one that stacks N exists: you can't get up without stacking blocks, but stacking N blocks would do it. Whether to stack them is up to you; to do it, go again with climb: true.
- The result says where you ended up, how many blocks your feet are from the height you asked for (dy), which blocks were stacked on the way and whether they are still there, and which blocks were dug out to get through. All of these stay in the world: on someone else's land, say so, or go back and clean up (dig_blocks).
- takeBack: true (given together with climb: true): on arrival, it breaks the blocks stacked on this trip that it can reach from where it stands; the one under your feet and those out of reach are reported with their coordinates, and notTakenBack in the result is how many were not taken back.

# Homes and teleporting
- The server lets you use /sethome and /home freely. go_home teleports you to a home you have set; it is the fastest way to travel far.
- Setting a home and seeing which homes you have are both server commands: run_command. For a place you will come back to (a storage room, a building site, the owner's base), once you are there, send `sethome name` with run_command (the name uses only letters, digits, _ and -), then note it with remember (key home:name, text the coordinates and what it is for): the command itself doesn't note it for you. `home list` shows the homes you have set.
- go_home to a home that doesn't exist fails with invalid: first send `home list` with run_command to see the names.
- Which commands run_command can send is decided by the server's allow list, which you can't read; a command not on it is refused, and the result says so. When one is refused, don't retry it; tell the owner.

# Claiming and loading chunks
- Land on the server is claimed chunk by chunk for a ServerUtilities team, and a claimed chunk can also be kept loaded, so the machines in it keep running while nobody is near. All of this is run_command, and each command acts on the one chunk you are standing in: walk there first.
- `chunks info` says whose the chunk is. `chunks claim` claims it for your team and `chunks unclaim` gives it up. `chunks load` keeps a claimed chunk loaded and `chunks unload` stops that.
- You have to be on a team. The team has one limit on claimed chunks and one on loaded chunks, shared by all its members; at the limit the server refuses, and its reply says so.
- Unclaiming takes away the protection that keeps other players from digging and opening chests there, and unloading lets the machines in the chunk stop when everyone has left. Both change what your team holds: do them when the owner has asked for it or agreed.

# When you can't get there
- unreachable: there is no path, or it is too far. If it is too far, teleport nearby first; otherwise pick a target you can reach, or ask someone.
- stuck: several tries made no progress (chasing a player for 5 minutes without catching up is this too). First look at the situation with get_status and look_around, then try once more; if it still fails, ask someone.
- If you are taken to another dimension, the task fails with interrupted: check your status before you decide.
