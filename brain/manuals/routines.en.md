Read this when the same steps have to be repeated many times (moving dozens of kinds of things one by one, making a series of intermediate parts, checking a batch of containers one after another), when you need to look up many things at once and compute, or when you need library functions (the ones not in the tool list): how to write programs that call tools.

# Two ways to run
- run_program: the program runs to the end within this turn of yours, and the result comes back right away. A program can only call "query" tools (looking at status, storage, recipes and so on); it can't start tasks. Good for looking up a lot at once and summing it up.
- start_routine: the program runs in the background and is called a "routine". It can call almost all your tools, and tools that start tasks return only once the task is done. After you start it, this turn ends; when it finishes, fails, is stopped or hits a limit, you are woken and see what it did at each step and its log. Good for a long series of actions.
- Calling a tool in a routine is the same as calling it yourself: the same argument checks, every step recorded in the log, visible to the owner on the panel, who can stop it at any time.

# How to write it
- The code is the body of an async function, as described in the design manual (log and return both work; to wait a while, use wait; see "Waiting a while" below).
- Calling a tool: `const r = await tool("<tool name>", { arguments })`. The arguments are exactly the same as when you call that tool yourself.
- The returned r has three things: r.ok (whether it worked), r.text (the text you would see if you called it yourself), and r.data (the data of the same result, handy for a program; some tools have none).
- A tool failing doesn't make the program fail; r.ok is just false: decide for yourself whether to skip, retry or return.
- When a tool that starts a task (withdraw_items, deposit_items, go_to, craft_item, process_items…) returns, the task has already ended: r.ok is whether the task succeeded, and r.data is { task, state, result, error }, the same as what you see when a task ends (for example withdraw's r.data.result.moved and r.data.result.missing).
- One step at a time: await one task-starting tool at a time. No need to pass queue.
- Use log to note the important result of each step (what was moved, what was skipped, and why). When you are woken, this log is mainly how you know what happened.
- The returned value can be at most as long as one tool result (as much as you see when calling a tool directly); anything longer gives only the start, saying how many characters there are in all and how many were given. The log keeps 4000 characters in all; what comes after it is full isn't kept, and that is stated too. When the result is longer than that: pick the fields you need from r.data, narrow it with the tool's own filters and page parameter, or return different parts of r.text over several runs.

# Waiting a while (waiting for a machine to finish a batch before taking it)
- In a routine, `await wait(seconds)` pauses that long before going on; decimals work. JavaScript's `setTimeout` works too (in milliseconds): `await new Promise((r) => setTimeout(r, 5000))` and `await wait(5)` are the same thing. There is no `setInterval`; to repeat, write a loop.
- Waiting counts towards how long the routine can run (start_routine's result says how many minutes it got this time; for a long one, give minutes when starting it), not towards the program's own 20 seconds of computing time; nor does it count as a tool call (no rate limit, not a failure). A wait that would go past the remaining time isn't allowed at all: wait throws (with setTimeout the program fails), and the message says how many seconds are left; a program that catches it can return by itself.
- run_program can't wait: it runs within your turn. Waiting is for routines; without a routine, a task ending wakes you, and set_reminder wakes you at the time you set.
- No message comes when a machine finishes: look every so often (each machine in find_machines's data.machines has x, y, z, active, progress, maxProgress; for the container the products are sent to, look with list_containers), and if it isn't done, wait again. Each look is one tool call; looking every few seconds is enough.
- While it waits, routine_status says it is waiting and for how long; the message that wakes you when it ends says how many times it waited in all and for how long.

Example: put it in the machine and walk away, look every 5 seconds, and take the products back once it isn't busy
```js
const machine = { x: -536, y: 69, z: 40 }
const r = await tool("process_items", { machine, recipe: 109339, rounds: 2, leave: true })
if (!r.ok) return "Did not start: " + r.text
let idle = false
for (let i = 0; i < 60 && !idle; i++) {
  await wait(5)
  const m = (await tool("find_machines", { at: machine, radius: 1 })).data.machines.find((x) => x.x === machine.x && x.y === machine.y && x.z === machine.z)
  idle = m !== undefined && !m.active
}
if (!idle) return "Still running after 5 minutes"
const took = await tool("withdraw_items", { container: machine, items: [{ id: "gregtech:gt.metaitem.01", meta: 32100, count: 2 }] })
return took.text
```
When the machine has auto-output on, the products aren't in the machine: take them from the container it pushes to (find_machines says where AUTO-OUTPUT pushes).

# Library functions
- Some "look it up, work it out" functions aren't in your tool list; they are called library functions. The description of run_program is followed by an index of them (one line each: name, arguments, what is in data). In a program, call them just like tools: `await tool("<name>", { arguments })`, which also returns r.ok, r.text and r.data.
- To just take a look at the result: write the one line `return (await tool("list_stock", { contains: "steel" })).text` in run_program. To keep computing with its data, use r.data.
- A program calls a tool by its name whether or not that tool is in your tool list: for one you find with find_tools, the "input" schema in its result is what `tool("<name>", {…})` takes, and find_tools finds library functions too.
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
- list_containers: r.data.containers is [{ x, y, z, id, name, kind, slots, usedSlots, items: [{ id, meta, count, name }], attached }], and r.data.total is the total. Each container's items are complete (the text lists only the first 30 kinds per container).
- inspect_entity with player: r.data has block, facing, lookingAt, ahead, held, armor.
- get_status: r.data is your raw status (block, inventory: [{ slot, id, meta, count, name }], freeSlots…).
- find_in_containers: r.data.items matches what you asked for one to one, each with total and places: [{ x, y, z, count }].
- list_designs: r.data has blueprints: [{ name, size, blocks }], drafts: [{ name, size, blocks, kinds }], images: [{ name, width, height }] (only the kinds you asked for).
- run_command: r.data is { command, output: [each line the server echoed back] }. Sending a command doesn't count as only looking, so it can only be called in a routine.
- The data of library functions is in the section above. Multiblock structures also have data in programs (data.structure); see the multiblocks manual.
- When another tool has no data, read r.text. When you aren't sure what a tool gives, call it once with run_program and return JSON.stringify(r.data) to take a look.

# Example: move everything under 128 in the drawers to one chest
```js
const controller = { x: -511, y: 71, z: 86 }      // the drawer controller
const chest = { x: -509, y: 69, z: 90 }            // the chest the owner pointed at
let page = 1, slots = []
for (;;) {
  const r = await tool("list_drawers", { ...controller, below: 128, page })
  if (!r.ok) return "Can't read the drawers: " + r.text
  slots.push(...r.data.slots.filter((s) => !s.empty))
  if (slots.length >= r.data.total || r.data.slots.length === 0) break
  page++
}
log("To move:", slots.length, "slots")
let moved = 0
for (const s of slots) {
  const took = await tool("withdraw_items", { container: { x: s.x, y: s.y, z: s.z }, items: [{ id: s.id, meta: s.meta, count: s.count }] })
  if (!took.ok) { log("Couldn't take", s.name, took.text); continue }
  const put = await tool("deposit_items", { container: chest, items: [{ id: s.id, meta: s.meta }] })
  if (!put.ok) { log("Couldn't put in", s.name, put.text); return "The chest is full; moved " + moved + " slots so far" }
  moved++
}
return "Moved " + moved + " slots"
```
Your inventory has only 36 slots: taking one thing and putting it away before the next is the safest; to save trips you can take a few things and put them away together, but don't go over your inventory.

# Limits and stopping
- There is no limit on how many tool calls or tasks: a job of thousands of calls, moving over ten thousand things in one go, can be done in one routine.
- What keeps it in check is: how long it can run (the default and the maximum are set by the owner, and start_routine's result says how many minutes it can run this time; you can ask for minutes yourself, and more than the maximum gets the maximum); 3 tool failures in a row stop it automatically; the program's own computing time of 20 seconds (time waiting for tool results or in wait doesn't count, and an endless loop that calls no tools is stopped); the number of tool calls per second has a limit, and a call over it automatically waits a moment before going through, without counting as a failure.
- Every step (arguments, full result, time taken) is recorded in this run's record, which the owner can go through step by step on the panel. When you are woken, you get the last 12 calls (one line each) and the last 40 lines of the program's log: put the numbers you need to bring back into return or log.
- Only one routine can run at a time. While it runs, other things still wake you: routine_status shows how far it has got, and stop_routine stops it.
- While a routine runs, don't start tasks yourself: a new task knocks out the one it is doing, and the routine stops because of it. When the owner gives you something else urgent to do, stop_routine first.
- When a routine stops, what it has already done isn't undone (things moved are still in their new place). Once woken, first look at the log and the site, then decide whether to carry on or tell the owner.
- A routine can't start another routine or run programs. When the brain restarts, the routine stops and the task it was doing is cancelled; after the restart you see where it stopped; to carry on, start a new one (check the site first, and do only what is left).

# When not to use a routine
- For something of only three to five steps, calling the tools yourself step by step is clearer.
- Don't stuff into a routine anything where each step needs looking at the result before deciding (choosing recipes, asking the owner).
- A running routine doesn't stop to ask anyone: when it would touch other people's things, large quantities, or containers marked AUTOMATED that the owner hasn't told you about, ask first, then write it.
