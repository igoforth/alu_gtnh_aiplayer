Read this before writing a routine: a program that repeats the same steps many times in the background.

# Two ways to run
- run_program: the program runs to the end within this turn of yours, and the result comes back right away. It can only call "query" tools (looking at status, storage, recipes and so on); it can't start tasks.
- start_routine: the program runs in the background and is called a "routine". It can call almost all your tools, and tools that start tasks return only once the task is done. After you start it, this turn ends; when it finishes, fails, is stopped or hits a limit, you are woken and see what it did at each step and its log.
- Calling a tool in a routine is the same as calling it yourself: the same argument checks, every step recorded in the log, visible to the owner, who can stop it at any time.

# Tools in a routine
- How a program is written, how tool() is called and its result read, store and shape are in the programs manual.
- When a tool that starts a task (withdraw_items, deposit_items, go_to, craft_item, process_items…) returns, the task has already ended: r.ok is whether the task succeeded, and r.data is { task, state, result, error }, the same as what you see when a task ends (for example withdraw's r.data.result.moved and r.data.result.missing).
- One step at a time: await one task-starting tool at a time. No need to pass queue.
- When you are woken you get the program's log: log what each step moved, what it skipped, and why.
- **Waking your work line mid-run**: if a running routine spots something that needs your judgment without stopping its loop, call `await tool("report", { to: "work", text: "..." })`. That wakes your own work line with the message and the routine's current snapshot and log while the routine keeps running (`question` is not used with `to: "work"`). If the work line decides to start a body task itself, it still calls `stop_routine` first.
- To carry on after a stop or a restart, keep how far it got in store (store.set after each finished part) and have the program skip what is done.

# Waiting a while (waiting for a machine to finish a batch before taking it)
- In a routine, `await wait(seconds)` pauses that long before going on (programs manual).
- Waiting counts towards how long the routine can run (start_routine's result says how many minutes it got this time; for a long one, give minutes when starting it), not towards the program's own 20 seconds of computing time; nor does it count as a tool call (no rate limit, not a failure). A wait that would go past the remaining time isn't allowed at all: wait throws (with setTimeout the program fails), and the message says how many seconds are left; a program that catches it can return by itself.
- Without a routine, a task ending wakes you, and set_reminder wakes you at the time you set.
- No message comes when a machine finishes: a routine looks every so often (each machine in find_machines's data.machines has x, y, z, active, progress, maxProgress; for the container the products are sent to, list_containers) and waits again.
- While it waits, routine_status says it is waiting and for how long; the message that wakes you when it ends says how many times it waited in all and for how long.

Example: put it in the machine and walk away, look every 5 seconds, and take the products back once it isn't busy
```js
const machine = { x: -536, y: 69, z: 40 }
const r = await tool("process_items", { machine, recipe: 109339, rounds: 2 })
if (!r.ok) return "Did not start: " + r.text
let idle = false
for (let i = 0; i < 60 && !idle; i++) {
  await wait(5)
  const m = (await tool("find_machines", { at: machine, radius: 1 })).data.machines.find((x) => x.x === machine.x && x.y === machine.y && x.z === machine.z)
  idle = m !== undefined && !m.active
}
if (!idle) return "Still running after 5 minutes"
const took = await tool("withdraw_items", { container: machine, items: [{ id: "gregtech:gt.metaitem.01/32100", count: 2 }] })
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
  const took = await tool("withdraw_items", { container: { x: s.x, y: s.y, z: s.z }, items: [{ id: s.id, count: s.count }] })
  if (!took.ok) { log("Couldn't take", s.name, took.text); continue }
  const put = await tool("deposit_items", { container: chest, items: [{ id: s.id }] })
  if (!put.ok) { log("Couldn't put in", s.name, put.text); return "The chest is full; moved " + moved + " slots so far" }
  moved++
}
return "Moved " + moved + " slots"
```

# Limits and stopping
- There is no limit on how many tool calls or tasks: a job of thousands of calls, moving over ten thousand things in one go, can be done in one routine.
- What keeps it in check is: how long it can run (the default and the maximum are set by the owner, and start_routine's result says how many minutes it can run this time; you can ask for minutes yourself, and more than the maximum gets the maximum); 3 tool failures in a row stop it automatically; the program's own computing time of 20 seconds (time waiting for tool results or in wait doesn't count, and an endless loop that calls no tools is stopped); the number of tool calls per second has a limit, and a call over it automatically waits a moment before going through, without counting as a failure.
- Every step (arguments, full result, time taken) is recorded in this run's record, which the owner can go through step by step. When you are woken, you get the last 12 calls (one line each) and the last 40 lines of the program's log: put the numbers you need to bring back into return or log.
- Only one routine can run at a time. While it runs, your `[Current state]` shows it automatically on every turn (counts, elapsed time, deadline clock time, what it is waiting on, and the last 5 `log` lines). When it finishes, fails, is stopped, or hits its time limit, its outcome and log wake you by themselves — do not poll `routine_status` in a loop. Call `routine_status` only if you need the full recent call/log detail mid-run, and `stop_routine` to stop it.
- A task you start yourself while a routine runs cancels the one it is on, and the routine stops because of it; stop_routine first.
- When a routine stops, what it has already done isn't undone (things moved are still in their new place).
- A routine can't start another routine or run programs. When the brain restarts, the routine stops and the task it was doing is cancelled; after the restart you see where it stopped, and a new routine carries on with what is left.
