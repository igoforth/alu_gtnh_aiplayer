写程序之前看（run_program 的和例程的都算）：程序里能用什么，怎么调工具、读结果，怎么把值留给后面的程序，各种上限，还有库函数。

# 程序是什么
- 程序是你写的一段 JavaScript，大脑放在沙箱里跑。它做计算，用 tool() 调你的工具。它没有文件、网络和模块：没有 import、require、fetch。
- run_program 让它在你这一轮里跑完，结果当场回来；这样跑只能调“查询”类的工具。start_routine 让它在后台跑，在那里它还能动手（见 routines 手册）。画图纸草稿见 design 手册。下面说的两种跑法都适用。
- 每个程序都从零开始：上一个程序的变量一个也不留。后面的程序要用的东西放进 store（见下）。

# 怎么写
- code 是一个 async 函数的函数体：直接写语句，要等的地方写 await，`return` 一个值可以看到它。既不 return 也不 log 的程序，你什么都看不到。
- log(...) 往日志里写一行；console.log 是同一回事。
- return 和 log 的东西按 JSON 显示。Map 显示成对象，Set 显示成列表。
- 出错时结果里有报错、行号和调用栈：改了再跑。名字不是任何工具时，会写“There is no tool named …”和最接近的几个名字。
- 除了 JavaScript 语言自带的（Math、JSON、Map、Date 这些），程序里只有这份手册和 design 手册写到的东西。

# 调工具
- `const r = await tool("工具名", { 参数 })`。参数和你自己调这个工具时完全一样。
- r 有三样：r.ok（成没成）、r.text（你自己调时会看到的那段文字）、r.data（同一个结果的数据，方便程序用；有些工具没有）。
- 一定要 await。没 await 就去读 r.data 会出错，错误里会写明；程序结束时还有调用没等到结果，结果里会写有几个、是哪几个。
- 工具失败不会让程序出错，只是 r.ok 为 false，这时 r.data 多半没有。先看 r.ok 再读 r.data，然后自己判断：跳过（`if (!r.ok) { log("跳过", r.text); continue }`）、重试，还是 return 出去。run_program 的结果里会列出失败的那几次调用。
- 过一会儿可能就成的事（区块还在加载），可以隔 `await wait(1)` 再试几次。
- 一次查好几样：`const all = await Promise.all(places.map((p) => tool("inspect_block", p)))`。只用于查询；开任务的工具一次一个。
- 程序里按名字调工具，不管它在不在你的工具列表里。find_tools 是你自己调的，程序里调不了：先调它，结果里的 "input" 就是 `tool("名字", {…})` 要的参数；库函数它也找得到。
- run_program 的程序能调：get_status, look_around, scan_area, view_area, inspect_block, trace_network, inspect_item, find_blocks, list_containers, inspect_entity, list_designs, view_image, view_draft, find_item, find_recipes, find_in_containers, find_machines, find_quests, get_quest, read_guide, task_status, base_methods, list_manuals, read_manual, recent_chat, read_log, list_stock, list_drawers, list_entities, find_uses, list_quest_lines, probe_block, check_blueprint, read_blueprint, read_blocks, find_structure, check_structure, total_materials, planner。例程能调这些，还能调会动手的工具。
- 手册也能在程序里读（read_manual、list_manuals）。

# 弄清一个结果里有什么
- 这份手册里的字段表写的是结果里可能有什么；不适用的字段不会出现。shape 给的是这一次的结果里有什么。
- shape(值) 给出一个值是由什么组成的，不带内容：每个字段和它的类型或者短值，列表写长度和每一项里有什么，只有部分项才有的字段带 ?。
- `return shape((await tool("find_machines", { radius: 8 })).data)` 得到这样的一行：`{ machines: [3 × { x: -536, y: 69, z: 40, active: true, progress: 40, maxProgress: 200 }] }`，每一项有的字段都列出来。
- 要围着一个没用过它 data 的工具写程序时，先这样看一次：字段名猜错就白跑一趟。
- shape(值, 深度) 往下看那么多层（不给就是 4）。

# 把值留给后面的程序
- store.set("名字", 值) 留下一个值（JSON 装得下的都行；Map 存成对象，Set 存成列表）。后面的程序里 store.get("名字") 把它拿回来，没有就是 undefined。store.delete("名字") 丢掉它。store.keys() 是 [{ key, chars, savedAt }]。
- store 整个你只有一份：你的两条线、帮手和例程读写的是同一份，所以名字要起得看得出里面是什么。大脑重启后还在。
- 它是程序的草稿纸，不是你的记忆：以后要知道的事用 remember 记。
- 适合：一个很大的结果分几次看（r.data 留一次，每次 return 一段）；例程做到哪了，这样停下或重启以后重新开的那个只做剩下的。
- set 当场生效，程序后面出错了也还在。
- 上限：100 个名字，每个最多 80 字符；一个值按 JSON 最多 200000 字符；一共 2000000 字符。不用的删掉。

# 等一会儿
- `await wait(秒)` 让程序停一会儿，可以写小数。JavaScript 的 `setTimeout` 也能用（毫秒）。`setInterval` 没有，要重复就写循环。
- run_program 里的等必须在程序总共的 90 秒之内结束；会超过的当场不让等，并写明还剩多少秒。更长的等是例程的事（见 routines 手册）。

# 结果和上限
- return 的值最多和一个工具结果一样长（和你直接调工具时看到的一样多），更长的只给开头，并写明一共多少字符、给了多少。日志一共留 4000 字符，满了以后的不留，也会写明。结果比这长时：从 r.data 里挑要的字段，用工具自己的筛选和 page 参数缩小，或者留在 store 里每次返回一段。
- run_program：程序自己的计算最多 10 秒（timeout 最多给 30），整个过程连等工具结果和 wait 在内最多 90 秒。内存有限。同一时间只能跑一个。例程的上限见 routines 手册。

# 本地资料
- data.available() 看现在有哪几样。data.items()、data.item(id, meta) 是物品表；data.quests()、data.questLines() 是任务书。
- data.chiselGroups() 是凿子的全部组 [{ group, ore?, variants: [{ id, meta, name }] }]：同组里的方块能用凿子互相变。data.chiselGroupsOf(id, meta) 是一样东西所在的组（多一项 member：它就是组里的一种，还是只带着那个组认的矿辞名），不在任何组里是 []。
- 多方块结构：data.structures() 和 data.structure(名字)，见 multiblocks 手册。

# 库函数
- 有些“查一查、算一算”的函数不在你的工具清单里，叫库函数。run_program 的说明后面有一份索引（每个一行：名字、参数、data 里有什么）。在程序里和工具一样调：`await tool("名字", { 参数 })`，一样返回 r.ok、r.text、r.data。
- 只想看一眼结果：run_program 写一行 `return (await tool("list_stock", { contains: "钢" })).text`。要拿它的数据接着算，用 r.data。
- 只查不动的在 run_program 和例程里都能调。haul_items 会开任务，只能在例程里调。
- 各自的参数和 data：
  - list_stock { radius?, contains?, below?, at?, page? }：周围所有箱子和抽屉合成一张存货表。r.data.items 是 [{ id, meta, name, count, automated, places: [{ x, y, z, count, kind, automated }] }]（全部，不分页；r.text 一页 40 行）。at 是 { x, y, z }：以那个地方为中心看。
  - list_entities { radius?, at?, page? }：实体逐只的 uuid、dim、kind、name、pos、motion、state；r.data 是 { entities, total, offset, more }，每页20只，more>0可翻页；动物移动会换序，合并按uuid去重。给 entity:{uuid,dim} 改为只看该实体，可带 detail/path 查它自己的状态。用 use_item 的 entity 点击它；详细用法见 inventory。
  - list_drawers { x, y, z, below?, page? }：抽屉管理器（或一个抽屉方块）的每一格。r.data.slots 是 [{ x, y, z, slot, id, meta, name, count, room, front, hit }]（空格是 { empty: true }；front / hit 是这一格的正面朝哪、点它时点的位置，可以原样交给 use_item 的 side / hit），r.data.total 是符合条件的总格数（一页 60 格，多了翻 page）。
  - find_uses { id, meta?, way?, contains?, page? }：一样东西能拿来做什么。只给 id/meta：r.data.ways 是 [{ way, name, recipes }]（每种方式几条）。给了 way、contains 或 page：r.data.recipes 是这一页的配方 [{ recipe, way, in: [{ id, meta, name, count } 或 { ore, name, count }], out: [{ id, meta, name, count, chance? }], fluidsIn?: [{ fluid, name, mb, alt? }], eut?, ticks? }]（alt：这一格放 [{ fluid, name, mb }] 里的任何一种都行，各有各的用量；fluid 写的是第一种；out 里用 any: ["id/meta"] 代替 id 的是出其中一种，配方册没写是哪种），r.data.page、r.data.pages 是第几页、共几页。
  - list_quest_lines { player? }：任务书各章。r.data.lines 是 [{ name, en, quests, complete, available }]（后两项要有玩家的进度才有），r.data.unclaimed 是做完没领奖励的个数。
  - probe_block { x, y, z }：现在能不能挖这一格。r.data 是 { id, meta, canDig, digTicks, toolSlot, inReach, needs: { tool?, level?, toolRequired }, candidates: [{ slot, item, harvest, strength, ticks, level?, classes?, excluded? }] }。needs 是这一格要哪一类工具、几级（方块自己说的）；candidates 里 level 是那件工具在这一类里自报的等级（-1 不是这一类）。
  - check_blueprint { name, x, y, z, x1?…z2?, only?, skip?, clear? }（参数和 build_blueprint 一样）：世界和图纸对比，什么都不动。r.data 是 { cells, done, toPlace, byHand, blocked, extra, willRemove, unloaded?, materials: [{ id, meta, name, need, have }], byHandBlocks, blockedBy, extraBlocks, layers }。
  - haul_items { from, to, items? }：在两个容器之间来回搬，搬完为止（任务；只能在例程里调）。r.data 是 { task, state, result, error }。
  - read_blueprint { name, draft?, from?, to? }：一张图纸里有什么，不用知道它放在哪（draft: true 读你自己的草稿）。r.data 是 { name, source, size: { x, y, z }, blocks, materials: [{ id, meta, name, count, item?, byHand? }], x, y, z, sx, sy, sz, palette, cells }，`palette[cells[(dy * sz + dz) * sx + dx]]` 是那一格；整张超过 262144 格时没有 cells，用 from、to 分块读。例子在 blueprint 手册。
  - recent_chat { minutes?, limit?, player? }：最近的聊天记录（别人说的、面板上发来的、你自己说出去的），早的在前；默认最近 30 句。r.data.lines 是 [{ time, kind, who, text, to?, speaker? }]，speaker 是说话的人当时的 { block, facing, lookingAt, ahead }。交来的事只附着当时那一轮的原话，更早的几句用它查。
  - read_log { turn?, turnTo?, from?, to?, minutes?, query?, kinds?, line?, id?, offset?, after?, before?, limit? }：你自己的活动日志（面板上“对话”页看的那一份，按天存，留最近 14 天有记录的）：每一轮开头收到的那条消息、别人说的话和你说的话、每次工具调用和结果、你写的字、两条线之间的往来、事件、出错。对话历史里较早的轮换成交接记录以后，原文还在这里。条件可以一起给：turn / turnTo 是第几轮到第几轮；from / to 是本地时间（"2026-11-11 14:30"、"11-11 14:30"、"14:30"）；query 里的词都要出现；kinds 是 said（你说的）、heard（别人说的、面板上发来的）、tools（工具调用和结果）、relay（两条线之间）、thought（你写了没说出去的）、turns（每轮开头那条消息）、events、notes、runs、calls 里的几样（calls 是模型调用的账，不点名不给）；line 是只看哪一条线的（talk 或 work，连同不分线的）；不给就是两条线的都看，每条前面写着是谁的。给了起点（turn、from、after）从头往后读，否则给最晚的那些；r.text 里每条一行加详细内容的开头，前后还有多少、怎么接着读都写着；id 读一条的全文（一次放不下时用 offset 接着读）。r.data.entries 是这一页的 [{ id, time, kind, turn?, step?, agent?, who?, text, detail?, isError? }]（detail 是全的；日志落盘时超过 8000 字符的被截过，末尾写着原长），r.data.matched 是符合条件的总数，r.data.earlier / later 是这一页前后各还有多少。
  - read_blocks、find_structure、check_structure：见 multiblocks 手册。total_materials：见 crafting 手册（r.data 里有 summary、undecided、missing、jobs、steps、raw、kept、fluids、stocked）。
- data 里的名字：name 是游戏里看到的中文名（和主人说的、和文字结果里的一样），身体给的英文原名在 en 里。统计、汇报直接用 name。
  - 你的模型不能看图时还有 view_area { x1…z2 或 radius }（世界里一个盒子的文字说明，r.data.kinds 是 [{ id, meta, name, count }]）和 view_image { name }（一张图片的尺寸和主要颜色，r.data 是 { width, height, transparent, colors }）。

# 常用的 data
- list_containers：r.data.containers 是 [{ x, y, z, id, name, kind?, slots, usedSlots, items: [{ id, meta, count, name, en? }], attached? }]（带 ? 的字段适用时才有：attached 只有容器旁边接着漏斗或管道时才有），r.data.total 是总数。每个容器的 items 是全的（文字里一个容器只列前 30 种）。
- inspect_entity 带 player：r.data 里有 block、facing、lookingAt、ahead、held、armor。
- get_status：r.data 是你的原样状态（block、inventory: [{ slot, id, meta, count, name }]、freeSlots……）。
- find_in_containers：r.data.items 和你问的一一对应，每项有 total 和 places: [{ x, y, z, count }]。
- list_designs：r.data 里有 blueprints: [{ name, size, blocks }]、drafts: [{ name, size, blocks, kinds }]、images: [{ name, width, height }]（问了哪几样就有哪几样）。
- run_command：r.data 是 { command, output: [服务器回显的每一行] }。发指令不算只查不动，只能在例程里调。
- 库函数的 data 见上一节。多方块结构还有程序里的数据（data.structure），见 multiblocks 手册。
- 别的工具没有 data 时，从 r.text 里看。拿不准某个工具给什么，先用 run_program 调一次、return JSON.stringify(r.data) 看一眼。
