要看仓库里有什么，从箱子、抽屉里存东西、取东西、在容器之间搬东西，或者把东西递给玩家、捡地上的东西、向 ME 或 Logistics Pipes 网络下单时看。

# 背包
- Tools 和 Inventory 是同一个36格携带背包的两种显示分组，不是另有免费工具栏。同名工具也可能耐久或数据不同，不能仅凭显示数量判断能否堆叠或用于配方。
- 有些格子只允许整组或半组取出，不一定能精取；结果里会说明限制。

# 能存取的容器
- 三类：有界面的储物方块（箱子、铁箱子、各种 mod 的箱子），抽屉（Storage Drawers），和 ME 网络的终端（见下面“ME 网络”）。多方块机器的总线和仓也可以当容器存取。
- 身体只点它看得见的那个面，和玩家一样。存取任务会走到看得见的地方；open_screen 从你站的地方开，中间隔着方块时以 out_of_reach 失败。
- 抽屉：身体走到抽屉正面，左键取、右键存，数量精确。把抽屉的坐标当成容器坐标给。
- deposit_items 对某一种东西不给 count 时，身体对抽屉那一格双击，这种东西就全进去；给了 count 的精确到个。
- 抽屉每一格在正面的哪里，list_drawers 的 data.slots 里写着：front 是正面朝哪，hit 是点这一格时点的位置。想自己对某一格点（比如拿着东西连点两下全放进去），把这两个原样交给 use_item 的 side 和 hit，例子在 inventory 手册。
- deposit_items、withdraw_items 的容器位置，还有别的任务的 supply 和 dropoff，都既可以是箱子也可以是抽屉。
- 存、取、搬运的任务走向容器时不挖路、不垫脚。按现在的地形走不到时以 unreachable 失败，什么都没挖：怎么开路见 travel 手册。
- 在两个容器之间搬（要跑几趟就跑几趟，你背包里原有的东西不动）：库函数 haul_items。它会开任务，所以在例程里调：start_routine 的程序里 `await tool("haul_items", { from: { x, y, z }, to: { x, y, z }, items: [{ id, count }] })`（不给 items 就是全搬）。
- 你身上的背包这类包也能存取（deposit_items / withdraw_items 给 bag），做法在 inventory 手册里。
- 能打开容器并识别槽位的机器，也能用存取任务：deposit_items 放进它能接受东西的格子；withdraw_items 从识别出的产物格取，给 fromInputs:true 才取其余格子里的。特殊槽位未识别时不能保证分对：open_screen 列出实际槽位。
- 存取任务对付不了的界面（要放进指定的某一格、要一格格点的）：open_screen 打开自己点，见 screens 手册。
- **按先来后到排队使用**：箱子、抽屉、终端等有界面的容器方块在各机器人与真实玩家之间自动排队使用（`withdraw_items`、`deposit_items`、`haul_items`、`order_items`、`cancel_order`，以及区域/图纸任务的 `supply` / `dropoff`）。真实玩家永不被拦，开着容器界面时算作当前占用者。有别的容器可换时给 `failIfBusy: true` 立刻以 `block_busy` 失败；`list_containers` 和 `inspect_block` 会显示谁占着、谁在等。

# ME 网络（Applied Energistics）
- ME 终端是贴在电缆某个面上的一块屏。list_containers 里它标着 [ME terminal on the … face]：列的不是它自己的格子，是它那个网络里存着的全部物品，数量是真实的。find_in_containers、list_stock 也把网络算进去，那一处写着 ME network。
- 取和存跟箱子一样：withdraw_items / deposit_items 的 container 给终端所在方块的坐标，不用给 side，身体自己认出终端在哪一面、走到它正面去点。数量精确到个；网络里不够时照样算“完成”，看 missing。
- 同一个网络的几个终端看到的是同一批东西：只有离得最近的那个列出内容，其余写着 the same ME network as the terminal at …，不是空的。
- 写着 dark 的终端是黑的：网络没电，或者这个终端没分到频道。通过它什么都看不到，也存取不了，不等于网络是空的。
- 网络存不下（存储元件满了，或者没有元件肯收这种东西）时，deposit_items 以 container_full 失败，没进去的还在你身上。
- 终端打不开、或者列得出却一样都取不出（denied），是网络的安全终端没给你权限；由主人在那里加上你。
- 存取任务只搬物品。网络里的流体走 open_screen。让网络合成东西：见下面“向网络下单”。
- ME 驱动器、ME 箱子、ME 接口是照普通容器列的：驱动器里列的是存储元件本身。

# 向网络下单
- 有些网络会按要求制作或送来东西。接单的地方是 ME 终端，或者 Logistics Pipes 的请求物流管道、请求台。
- list_offers { at } 列出网络有什么、能做什么；query 按名字或 id 里的词缩小范围，limit 定一页列多少条。
- order_items { at, query, count } 走过去，问网络这一单要用什么、缺什么，然后开始。query 是物品的 id（"mod:name/meta"）或名字；好几样东西同名时，回给你的是它们的清单，从里面挑一个。quoteOnly: true 到报价为止。
- 网络缺东西时什么都不会开始，结果里列出缺的。
- 单一开始任务就结束，不等货到。结果里写着货送到哪：
  - ME 网络：进网络自己的存储；在终端用 withdraw_items 取。list_orders 列出每个合成 CPU 在做什么、还剩多少。
  - Logistics Pipes：进贴着请求管道的容器；没有容器贴着时掉在管道处的地上；请求台则进它自己的格子。货到了没有任何通知：去那里看。
- ME 网络：choices { cpu } 指定合成 CPU；不给就由网络挑。no_cpu：每个 CPU 都在忙或者太小。
- 普通的请求物流管道只有背包里带着扳手才打得开；Mk2 管道和请求台空手就能开。
- 请求台的分拣格把放进去的东西送进网络，一次一组；网络没地方收的那一组会留在格子里。要送进去很多东西：用 open_screen 找到这个格子的编号，作为 "slots" 交给 deposit_items，任务会在格子空出来时接着放，结果里的 "leftInSlots" 是留在格子里的东西。
- denied：网络的安全设置不让你下单；由主人把你加上。
- cancel_order { at, cpu } 停掉一个 ME 合成 CPU 上的作业；已经做出来的留在网络里。Logistics Pipes 的单下了就撤不了。
- ME 网络还能做流体：order_items 的 query 写流体的名字（list_offers 里的）或内部名，count 以 mB 计。Logistics Pipes 只能订物品。

# 覆盖板里的东西
- 覆盖板是 GregTech 贴在机器或管道某个面上的一块板（传送带、泵、槽位扩展……）。其中“槽位扩展”自带 9 格。
- 这些东西不在机器自己的格子里：list_containers、find_machines、inspect_block 把每个面的覆盖板和它装着什么单独列出来；find_in_containers 搜得到，那一处写着“in the cover … on its west face”，后面跟着取它用的容器。
- 取和放：容器位置带上 side（哪个面）和 sneak: true。`withdraw_items { container: { x: -525, y: 70, z: 41, side: "west", sneak: true }, items: [{ id: "gregtech:gt.metaitem.01/32322", count: 1 }] }`。身体走过去、蹲着点那个面，打开的是覆盖板自己的界面，就往那个界面里存取。
- 有的方块点不同的面、蹲不蹲，打开的界面不一样。side 和 sneak 就是告诉身体怎么点；open_screen 用同样的 side、sneak（screens 手册）。

# 流体罐
- 装流体的方块（机器的罐、储罐、超级缸）里现在有什么：inspect_block、list_containers、find_machines 的结果里写着，每个罐是 多少 of 容量 mB 什么流体 [fluid 内部名]，空罐写 empty。
- deposit_items / withdraw_items 搬的是物品，不是流体。流体用支持它的容器装取、机器自动输出或已有管道转移；有可操作的流体格时，用 click_slot 拿容器、use_control 点流体格（screens、gregtech 手册）。

# 看仓库
- 下面这几个工具（还有 look_around、find_blocks、find_machines）默认看的是你身边；给 at（一个坐标）就改成看那个地方的周围。“我这边的箱子”：at 给 inspect_entity 查到的主人位置。
- 只想知道某几样东西放在哪：find_in_containers，一次查好几样：items 是一列字符串，每个是物品 id（"mod:name/meta"；"mod:name/*" 是它的所有 meta）、原样写的矿辞名（"plateSteel"）或物品的名字。机器上覆盖板里的东西它也搜（见下面“覆盖板里的东西”）。
- 想知道这片仓库一共有什么：库函数 list_stock，把范围里所有箱子和抽屉的东西合成一张总表，多的在前；query 按名字或 id 里的词筛，below 只看少于某个数的。库函数不在工具清单里，用 run_program 写一行程序调：`return (await tool("list_stock", { query: "钢" })).text`；要接着算就用 r.data.items（见 routines 手册的“库函数”）。
- 一个个容器看：list_containers，由近到远一页 20 个。一页里每个容器只列前 30 种东西，行尾写着“… and N more kinds”的就是还有没列的。
- 只看一个容器（大箱子或 ME 网络里上百种东西）：list_containers 给 at（那个容器的坐标）和 radius: 0。它的种类一页 60 种（ME 网络数量多的在前），用 page 往后翻。
- 只看其中一些种类：加 query，写名字、id 或矿物词典名里的词（query: "steel plate"）；每个词都能找到的种类才列出来，那一行会写匹配了多少种、一共多少种。在周围一片里也能用，对这一页的每个容器都生效。用你自己语言的名字时，只在一个容器的前 2000 种里匹配。
- 在程序里，列出好几个容器时 r.data.containers 里每个容器的 items 是全的；radius 0 时是这一页的。
- 抽屉管理器（[drawer controller]）自己不装东西，它管着一片抽屉：库函数 list_drawers 给它的坐标，列出它管的每一格是什么、真实有多少、在哪个抽屉方块；below 只列少于某个数的。一样用 run_program 调：`return (await tool("list_drawers", { x, y, z, below: 128 })).text`。从抽屉取货时，容器坐标用那一格所在的抽屉方块。
- 这些结果都是分页的，开头写着一共多少、这是第几到第几个；limit 定一页列多少个。
- 抽屉的数量是真实库存（一格可以上万）。

# 接着管道的容器
- 标着 AUTOMATED 的容器旁边接着漏斗或管道，是主人自动化的一环：往里放的东西可能马上被抽走，拿走里面的东西可能打断生产。

# 主人指着说
- 一条消息只带着说话的人当时站在哪、在哪个维度。`inspect_entity { player }` 给出他面朝哪、准星指着什么、面前有哪些容器，以及他手里拿着什么、身上穿着什么，都是你看的那一刻的。

# 存和取
- 物品写成清单 items，每一项是 { id, count }。id 写成 "mod:name/meta"，和工具结果里的写法一样（gregtech:gt.metaitem.01/11305，斜杠后面的数就是 meta）；只有 meta 0 的 id 单写（minecraft:stick），"mod:name/*" 是不分 meta。不给 count 是全部。
- withdraw_items 即使容器里的东西不够也算“完成”：看结果里的 missing。
- 往抽屉里存：一种物品只能放进已经装着它的那一格，或者还没指定物品的空格；都没有就是放不下（container_full）。

# 连东西一起搬容器（手推车）
- 箱子、抽屉挖掉，里面的东西会掉一地。手推车（JABBA 的 Dolly，id JABBA:mover）连东西一起搬：
  - 拿起：`use_item { id: "JABBA:mover", on: { x, y, z } }`，on 给那个容器。容器整个连东西进了手推车，结果里手推车变成“Dolly (Full)”，原来的位置空了。
  - 放下：走到地方，`use_item { id: "JABBA:mover", on: 下面那个方块的坐标, side: "up" }`，就放在那个方块上面。
  - 拿着满的手推车走路会变慢。

# 递东西和捡东西
- give_items 走到玩家面前把东西扔给他（他不在附近是 unreachable，你身上没有那样东西是 no_material）。
- collect_items 捡起一个位置周围的掉落物（包括水下），不给位置就是你脚下周围。零空格时同类物品可能还能堆叠，按实际剩余和原因处理。默认不挖路、不垫块；`dig:true` 允许挖天然方块开路，`climb:true` 允许垫块。走不到不等于捡完：失败结果 `remaining` 全列还在范围内的物品、数量、坐标和原因。`pickedUpStacks` 只数游戏确认的拾取，不把掉落合并或消失算成捡到。
- 能游到水下不等于能呼吸：非无敌时空气快用尽会以 interrupted 停下，仍在水下（不自动返回水面）；实际死亡按通常规则中断。
