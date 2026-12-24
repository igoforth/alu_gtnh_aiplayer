Read this before you write a program (for run_program or a routine): what a program can use, calling tools and reading their results, keeping values between programs, the limits, and the library functions.

# What a program is
- A program is JavaScript you write, which the brain runs in a sandbox. It computes, and it calls your tools with tool(). It has no files, network or modules: no import, require or fetch.
- run_program runs it within your turn and gives the result right away; there it can call only the tools that look things up. start_routine runs it in the background, where it can act too (routines manual). Drawing blueprint drafts is in the design manual. What is below holds for both.
- Every program starts from nothing: no variable is left from the one before. What a later program needs goes into store (below).

# Writing one
- code is the body of an async function: write statements directly, await where needed, and `return` a value to see it. A program that returns nothing and logs nothing shows you nothing.
- log(...) writes a line to the log; console.log is the same.
- What you return or log is shown as JSON. A Map is shown as an object, a Set as a list.
- When it fails, the result has the error, the line and the call stack: fix it and run it again. A name that is no tool gets "There is no tool named …" with the closest names.
- Besides the JavaScript language itself (Math, JSON, Map, Date and so on), a program has only what this manual and the design manual name.

# Calling tools
- `const r = await tool("<tool name>", { arguments })`. The arguments are exactly the same as when you call that tool yourself.
- r has three things: r.ok (whether it worked), r.text (the text you would see if you called it yourself), and r.data (the data of the same result, handy for a program; some tools have none).
- Always await. Reading r.data off a call that was not awaited fails and says so; a program that ends while calls it made have no result yet is told how many and which.
- A tool failing doesn't make the program fail; r.ok is just false, and r.data is then usually missing. Look at r.ok before reading r.data, and decide: skip (`if (!r.ok) { log("skipped", r.text); continue }`), retry, or return. The result of run_program names the calls that failed.
- Something that may work a moment later (a chunk still loading) can be tried again a few times with `await wait(1)` in between.
- Several lookups at once: `const all = await Promise.all(places.map((p) => tool("inspect_block", p)))`. This is for lookups; tools that start a task go one at a time.
- A program calls a tool by its name whether or not that tool is in your tool list. find_tools is yours to call, not the program's: call it first, and the "input" schema in its result is what `tool("<name>", {…})` takes; it finds library functions too.
- In run_program a program can call: get_status, look_around, scan_area, view_area, inspect_block, trace_network, inspect_item, find_blocks, list_containers, inspect_entity, list_designs, view_image, view_draft, find_item, find_recipes, find_in_containers, find_machines, find_quests, get_quest, read_guide, task_status, base_methods, list_manuals, read_manual, recent_chat, read_log, list_stock, list_drawers, list_entities, find_uses, list_quest_lines, probe_block, check_blueprint, read_blueprint, read_blocks, find_structure, check_structure, total_materials, planner. A routine can call these and the tools that act.
- Manuals can be read in a program as well (read_manual, list_manuals).

# Finding out what a result holds
- The field lists in this manual name what a result can hold; a field that does not apply is left out. shape shows what this result has.
- shape(value) gives what a value is made of without its contents: each field with its type or a short value, a list by its length and what its entries hold, a field that only some entries have marked with ?.
- `return shape((await tool("find_machines", { radius: 8 })).data)` gives one line of this kind: `{ machines: [3 × { x: -536, y: 69, z: 40, active: true, progress: 40, maxProgress: 200 }] }`, with every field the entries have.
- Do this once before you write a program around a tool whose data you have not used: a guessed field name costs a failed run.
- shape(value, depth) goes that many levels deep (4 when not given).

# Keeping values between programs
- store.set("name", value) keeps a value (anything JSON can hold; a Map is kept as an object and a Set as a list). store.get("name") in a later program gives it back, undefined when there is none. store.delete("name") forgets it. store.keys() is [{ key, chars, savedAt }].
- There is one store for all of you: both your lines, your helpers and your routines read and write the same one, so give names that say what they hold. It stays across brain restarts.
- It is a scratch pad for programs, not your memory: what you want to know later goes into remember.
- Good for: a large result you go through over several runs (keep r.data once, return one part each time); how far a routine has got, so that one started again after a stop or a restart does only what is left.
- A set takes effect at once and stays when the program fails afterwards.
- Limits: 100 names of at most 80 characters; one value at most 200,000 characters as JSON; 2,000,000 in all. Delete what you no longer need.

# Waiting
- `await wait(seconds)` pauses the program; decimals work. JavaScript's `setTimeout` works too (in milliseconds). There is no `setInterval`; to repeat, write a loop.
- In run_program a wait has to end within the 90 seconds the program has in all; one that would not is refused on the spot, saying how many seconds are left. Longer waits are for routines (routines manual).

# Results and limits
- The returned value can be at most as long as one tool result (as much as you see when calling a tool directly); anything longer gives only the start, saying how many characters there are in all and how many were given. The log keeps 4000 characters in all; what comes after it is full isn't kept, and that is stated too. When the result is longer than that: pick the fields you need from r.data, narrow it with the tool's own filters and page parameter, or keep it in store and return a part at a time.
- run_program: the program's own computing may take 10 seconds (timeout can be at most 30), and the whole run, waiting for tool results and in wait included, 90 seconds. Memory is limited. One program at a time. A routine's limits are in the routines manual.

# Packdata
- data.available() shows which kinds are there now. data.items() and data.item(id, meta) are the item table; data.quests() and data.questLines() are the quest book.
- data.chiselGroups() is every chisel group [{ group, ore?, variants: [{ id, meta, name }] }]: blocks in the same group can be turned into each other with a chisel. data.chiselGroupsOf(id, meta) is the groups a thing is in (with one more field, member: whether it is itself one of the group, or only carries the ore dictionary name that group accepts); if it is in no group, it is [].
- Multiblock structures: data.structures() and data.structure(name); see the multiblocks manual.

# Library functions
- Some "look it up, work it out" functions aren't in your tool list; they are called library functions. The description of run_program is followed by an index of them (one line each: name, arguments, what is in data). In a program, call them just like tools: `await tool("<name>", { arguments })`, which also returns r.ok, r.text and r.data.
- To just take a look at the result: write the one line `return (await tool("list_stock", { contains: "steel" })).text` in run_program. To keep computing with its data, use r.data.
- The ones that only look and change nothing can be called both in run_program and in routines. haul_items starts a task and can only be called in a routine.
- Their arguments and data:
  - list_stock { radius?, contains?, below?, at?, page? }: all the chests and drawers around, merged into one stock list. r.data.items is [{ id, meta, name, count, automated, places: [{ x, y, z, count, kind, automated }] }] (everything, not paged; r.text has 40 lines per page). at is { x, y, z }: look around that place.
  - list_entities { radius?, at?, page? }: each entity's uuid, dim, kind, name, pos, motion and state; r.data is { entities, total, offset, more }, 20 per page, and more>0 means you can turn the page; animals moving changes the order, so dedupe by uuid when merging. Give entity:{uuid,dim} to look at just that entity instead, with detail/path to look into its own state. Click it with use_item's entity; detailed use is in inventory.
  - list_drawers { x, y, z, below?, page? }: every slot of a drawer controller (or one drawer block). r.data.slots is [{ x, y, z, slot, id, meta, name, count, room, front, hit }] (an empty slot is { empty: true }; front / hit are which way this slot's front faces and the point to click for it, which can be passed as they are to use_item's side / hit), and r.data.total is the total number of matching slots (60 slots per page; turn page for more).
  - find_uses { id, meta?, way?, contains?, page? }: what a thing can be used to make. With only id/meta: r.data.ways is [{ way, name, recipes }] (how many for each way). With way, contains or page: r.data.recipes is this page's recipes [{ recipe, way, in: [{ id, meta, name, count } or { ore, name, count }], out: [{ id, meta, name, count, chance? }], fluidsIn?: [{ fluid, name, mb, alt? }], eut?, ticks? }] (alt: the recipe takes any one of [{ fluid, name, mb }], each at its own amount; the first is the one in fluid; an out with any: ["id/meta"] in place of id gives one of those, the book does not say which), and r.data.page and r.data.pages are which page and how many pages.
  - list_quest_lines { player? }: the chapters of the quest book. r.data.lines is [{ name, en, quests, complete, available }] (the last two only with a player's progress), and r.data.unclaimed is how many are finished with the reward unclaimed.
  - probe_block { x, y, z }: whether this block can be dug right now. r.data is { id, meta, canDig, digTicks, toolSlot, inReach, needs: { tool?, level?, toolRequired }, candidates: [{ slot, item, harvest, strength, ticks, level?, classes?, excluded? }] }. needs is which kind of tool and which level this block needs (as the block itself says); level in candidates is the level that tool reports for itself in this kind (-1 means not this kind).
  - check_blueprint { name, x, y, z, x1?…z2?, only?, skip?, clear? } (same arguments as build_blueprint): compares the world with the schematic, touching nothing. r.data is { cells, done, toPlace, byHand, blocked, extra, willRemove, unloaded?, materials: [{ id, meta, name, need, have }], byHandBlocks, blockedBy, extraBlocks, layers }.
  - haul_items { from, to, items? }: moves things back and forth between two containers until it is all moved (a task; only in routines). r.data is { task, state, result, error }.
  - read_blueprint { name, draft?, from?, to? }: what is in a schematic, without needing to know where it is placed (draft: true reads your own draft). r.data is { name, source, size: { x, y, z }, blocks, materials: [{ id, meta, name, count, item?, byHand? }], x, y, z, sx, sy, sz, palette, cells }, and `palette[cells[(dy * sz + dz) * sx + dx]]` is that cell; when the whole thing has more than 262144 cells there are no cells, so read it in pieces with from and to. Examples are in the blueprint manual.
  - recent_chat { minutes?, limit?, player? }: recent chat (what others said, what came from the panel, what you said), oldest first; by default the last 30 lines. r.data.lines is [{ time, kind, who, text, to?, speaker? }], where speaker is the speaker's { block, facing, lookingAt, ahead } at the time. A job handed to you carries only the words of that turn; look up the earlier lines with this.
  - read_log { turn?, turnTo?, from?, to?, minutes?, query?, kinds?, line?, id?, offset?, after?, before?, limit? }: your own activity log (the one the panel's "Chat" page shows, stored by day, keeping the last 14 days that have entries): the message received at the start of each turn, what others said and what you said, every tool call and result, what you wrote, the exchanges between the two lines, events and errors. After earlier turns in the conversation history are replaced by a handoff note, the original text is still here. Conditions can be combined: turn / turnTo are from which turn to which; from / to are local times ("2026-11-11 14:30", "11-11 14:30", "14:30"); every word in query must appear; kinds is any of said (what you said), heard (what others said, what came from the panel), tools (tool calls and results), relay (between the two lines), thought (what you wrote but didn't say), turns (the message at the start of each turn), events, notes, runs, calls (calls is the ledger of model calls, given only when named); line is only one line's entries (talk or work, together with those not tied to a line); without it both lines are shown, each entry saying whose it is. Given a starting point (turn, from, after) it reads forward from there, otherwise it gives the latest ones; in r.text each entry is one line plus the start of its details, and how many more there are before and after and how to read on are stated; id reads one entry in full (with offset to read on when it doesn't fit at once). r.data.entries is this page's [{ id, time, kind, turn?, step?, agent?, who?, text, detail?, isError? }] (detail is complete; entries over 8000 characters were cut when the log was written to disk, with the original length at the end), r.data.matched is the total number that match, and r.data.earlier / later are how many more there are before and after this page.
  - read_blocks, find_structure, check_structure: see the multiblocks manual. total_materials: see the crafting manual (r.data has summary, undecided, missing, jobs, steps, raw, kept, fluids, stocked).
- Names in data: name is the name the game shows, the same as in the text results (in English when you speak English), and the original English name the body gives is in en. Use name directly for counting and reporting.
  - When your model can't see images, there are also view_area { x1…z2 or radius } (a text description of a box in the world; r.data.kinds is [{ id, meta, name, count }]) and view_image { name } (a picture's size and main colours; r.data is { width, height, transparent, colors }).

# Common data
- list_containers: r.data.containers is [{ x, y, z, id, name, kind?, slots, usedSlots, items: [{ id, meta, count, name, en? }], attached? }] (a field with ? is there only when it applies: attached only with hoppers or pipes next to the container), and r.data.total is the total. Each container's items are complete (the text lists only the first 30 kinds per container).
- inspect_entity with player: r.data has block, facing, lookingAt, ahead, held, armor.
- get_status: r.data is your raw status (block, inventory: [{ slot, id, meta, count, name }], freeSlots…).
- find_in_containers: r.data.items matches what you asked for one to one, each with total and places: [{ x, y, z, count }].
- list_designs: r.data has blueprints: [{ name, size, blocks }], drafts: [{ name, size, blocks, kinds }], images: [{ name, width, height }] (only the kinds you asked for).
- run_command: r.data is { command, output: [each line the server echoed back] }. Sending a command doesn't count as only looking, so it can only be called in a routine.
- The data of library functions is in the section above. Multiblock structures also have data in programs (data.structure); see the multiblocks manual.
- When another tool has no data, read r.text. When you aren't sure what a tool gives, call it once with run_program and return JSON.stringify(r.data) to take a look.
