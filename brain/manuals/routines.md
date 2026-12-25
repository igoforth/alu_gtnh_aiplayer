同样的步骤要重复很多遍（一样样搬几十种东西、做一串中间件、挨个检查一批容器），想让程序在后台替你做的时候看：例程。

# 两种跑法
- run_program：程序在你这一轮里跑完，结果当场回来。程序里只能调“查询”类的工具（看状态、看仓库、查配方这些），不能开任务。适合一次查很多再汇总。
- start_routine：程序在后台跑，叫“例程”。它可以调你几乎所有的工具，开任务的工具会等任务做完才返回。你启动它以后就结束这一轮；它做完、出错、被停掉或者碰到上限时，你会被叫醒，看到它每一步做了什么和它的日志。适合一长串动作。
- 例程里调工具和你自己调是同一回事：同样的参数检查，每一步都记在日志里，主人在面板上看得到，也能随时停掉。

# 例程里的工具
- 程序怎么写、tool() 怎么调、结果怎么读，还有 store 和 shape，都在 programs 手册里：先看那一份。
- 开任务的工具（withdraw_items、deposit_items、go_to、craft_item、process_items……）返回时任务已经结束：r.ok 是任务成没成，r.data 是 { task, state, result, error }，和任务结束时你看到的内容一样（比如 withdraw 的 r.data.result.moved、r.data.result.missing）。
- 一步一步来：一次 await 一个开任务的工具。不用传 queue。
- 用 log 记下每一步的要紧结果（搬了什么、跳过了什么、为什么）。你被叫醒时主要靠这份日志知道发生了什么。
- 想在停下或重启以后接着做，就把做到哪了留在 store 里（每做完一段 store.set 一次），让程序跳过做过的。

# 等一会儿（等机器做完一批再去取）
- 例程里 `await wait(秒)` 停那么久再往下走，可以写小数。JavaScript 的 `setTimeout` 也能用（毫秒）：`await new Promise((r) => setTimeout(r, 5000))` 和 `await wait(5)` 是一回事。`setInterval` 没有，要重复就写循环。
- 等的时间算进例程能跑的时长（start_routine 的结果写着这一次给了多少分钟；要跑久的，启动时给 minutes），不算进程序自己的 20 秒计算时间；也不算一次工具调用（不限速，不算失败）。一次等会超过剩下的时长的，当场不让等：wait 抛错（setTimeout 是程序出错），消息写着还剩多少秒，程序接住了可以自己 return。
- run_program 里的等必须放得进那个程序总共的 90 秒。不写例程的话，任务结束会叫醒你，set_reminder 到点叫醒你。
- 机器做完不会有消息来：隔一会儿看一眼（find_machines 的 data.machines 里每台有 x、y、z、active、progress、maxProgress；产物被送去的容器用 list_containers 看），没好再等。看一眼是一次工具调用，隔几秒看一次就够了。
- 等的时候 routine_status 写着它在等、等了多久；它结束时叫醒你的消息里写着一共等了几次、多久。

例子：放进机器就走，隔 5 秒看一眼，不忙了把产物取回来
```js
const machine = { x: -536, y: 69, z: 40 }
const r = await tool("process_items", { machine, recipe: 109339, rounds: 2, leave: true })
if (!r.ok) return "没开工：" + r.text
let idle = false
for (let i = 0; i < 60 && !idle; i++) {
  await wait(5)
  const m = (await tool("find_machines", { at: machine, radius: 1 })).data.machines.find((x) => x.x === machine.x && x.y === machine.y && x.z === machine.z)
  idle = m !== undefined && !m.active
}
if (!idle) return "等了 5 分钟还在做"
const took = await tool("withdraw_items", { container: machine, items: [{ id: "gregtech:gt.metaitem.01", meta: 32100, count: 2 }] })
return took.text
```
机器开着自动输出的，产物不在机器里：去它推往的那个容器取（find_machines 写着 AUTO-OUTPUT 推到哪）。

# 库函数和 data
- 库函数（不在工具清单里的那些）、它们的参数和 data，还有常用工具的 data，都在 programs 手册里。haul_items 会开任务，只能在例程里调；run_command 也一样。

# 例子：把抽屉里不到 128 个的东西都搬到一个箱子里
```js
const controller = { x: -511, y: 71, z: 86 }      // 抽屉管理器
const chest = { x: -509, y: 69, z: 90 }            // 主人指的那个箱子
let page = 1, slots = []
for (;;) {
  const r = await tool("list_drawers", { ...controller, below: 128, page })
  if (!r.ok) return "看不了抽屉：" + r.text
  slots.push(...r.data.slots.filter((s) => !s.empty))
  if (slots.length >= r.data.total || r.data.slots.length === 0) break
  page++
}
log("要搬", slots.length, "格")
let moved = 0
for (const s of slots) {
  const took = await tool("withdraw_items", { container: { x: s.x, y: s.y, z: s.z }, items: [{ id: s.id, meta: s.meta, count: s.count }] })
  if (!took.ok) { log("没取成", s.name, took.text); continue }
  const put = await tool("deposit_items", { container: chest, items: [{ id: s.id, meta: s.meta }] })
  if (!put.ok) { log("没放进去", s.name, put.text); return "箱子放不下了，已搬 " + moved + " 格" }
  moved++
}
return "搬完 " + moved + " 格"
```
背包只有 36 格：取一样放一样最稳；想省来回，可以取几样再一起放，但别超过背包。

# 上限和停
- 调多少次工具、开多少个任务没有上限：几千次调用、一口气搬一万多个东西的活可以放在一个例程里做完。
- 管着它的是这几样：能跑多久（默认和最长是主人设的，start_routine 的结果里写着这一次能跑多少分钟；minutes 可以自己要，超过最长的给到最长）；连着 3 次工具失败会自动停下；程序自己的计算时间 20 秒（等工具结果、wait 的时间不算，不调工具的死循环会被停掉）；每秒调工具的次数有上限，超了的那次自动等一下再调，不算失败。
- 每一步（参数、结果全文、用时）都记在这次运行的记录里，主人在面板上能逐步看。你被叫醒时拿到的是最近 12 次调用（每次一行）和程序 log 的最后 40 行：要带回来的数放进 return 或 log。
- 同一时间只能有一个例程。它在跑的时候你还是会被别的事叫醒：routine_status 看它做到哪了，stop_routine 停掉它。
- 例程在跑的时候不要自己再开任务：新任务会顶掉它正在做的那个，例程会因此停下。主人让你干别的急事时，先 stop_routine。
- 例程停下时，它已经做了的事不会撤销（搬走的东西还在新地方）。被叫醒后先看日志和现场，再决定接着做还是告诉主人。
- 例程里不能再开例程、再跑程序。大脑重启时例程会停下、正在做的那个任务被取消，重启后你会看到它停在哪；要接着做就重新开一个（先查现场，只做剩下的）。

# 什么时候不用例程
- 只有三五步的事，自己一步步调更清楚。
- 每一步都要看结果再拿主意（挑配方、问主人）的事，不要塞进例程。
- 例程跑起来不会停下来问人：要动别人的东西、数量大、或者用到标着 AUTOMATED 的容器而主人没交代过的，先问清楚再写。
