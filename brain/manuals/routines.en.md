Read this when the same steps have to be repeated many times (moving dozens of kinds of things one by one, making a series of intermediate parts, checking a batch of containers one after another) and you want a program to do them in the background: routines.

# Two ways to run
- run_program: the program runs to the end within this turn of yours, and the result comes back right away. A program can only call "query" tools (looking at status, storage, recipes and so on); it can't start tasks. Good for looking up a lot at once and summing it up.
- start_routine: the program runs in the background and is called a "routine". It can call almost all your tools, and tools that start tasks return only once the task is done. After you start it, this turn ends; when it finishes, fails, is stopped or hits a limit, you are woken and see what it did at each step and its log. Good for a long series of actions.
- Calling a tool in a routine is the same as calling it yourself: the same argument checks, every step recorded in the log, visible to the owner on the panel, who can stop it at any time.

# Tools in a routine
- How a program is written, how tool() is called and its result read, store and shape are in the programs manual: read that first.
- When a tool that starts a task (withdraw_items, deposit_items, go_to, craft_item, process_items…) returns, the task has already ended: r.ok is whether the task succeeded, and r.data is { task, state, result, error }, the same as what you see when a task ends (for example withdraw's r.data.result.moved and r.data.result.missing).
- One step at a time: await one task-starting tool at a time. No need to pass queue.
- Use log to note the important result of each step (what was moved, what was skipped, and why). When you are woken, this log is mainly how you know what happened.
- To carry on after a stop or a restart, keep how far it got in store (store.set after each finished part) and have the program skip what is done.

# Waiting a while (waiting for a machine to finish a batch before taking it)
- In a routine, `await wait(seconds)` pauses that long before going on; decimals work. JavaScript's `setTimeout` works too (in milliseconds): `await new Promise((r) => setTimeout(r, 5000))` and `await wait(5)` are the same thing. There is no `setInterval`; to repeat, write a loop.
- Waiting counts towards how long the routine can run (start_routine's result says how many minutes it got this time; for a long one, give minutes when starting it), not towards the program's own 20 seconds of computing time; nor does it count as a tool call (no rate limit, not a failure). A wait that would go past the remaining time isn't allowed at all: wait throws (with setTimeout the program fails), and the message says how many seconds are left; a program that catches it can return by itself.
- In run_program a wait has to fit into the 90 seconds that program has. Without a routine, a task ending wakes you, and set_reminder wakes you at the time you set.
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

# Library functions and data
- The library functions (the ones not in your tool list), their arguments and data, and the data of common tools are in the programs manual. haul_items starts a task and can only be called in a routine; so can run_command.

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
