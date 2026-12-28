用不认识的机器或界面（别的 mod 的机器、熔炉、要点格子和按钮的）之前看，要看、要改一台机器界面上的设置时也看。

# 界面操作与自动加工的范围
身体通过玩家的正常点击，操作服务端能打开的容器格子和已识别控件；不限定某一个 mod，但也不保证所有界面都已支持。状态读不读得懂、格子能不能操作、特殊按钮有没有适配，是不同的事：
- **身体读得懂的状态**：GregTech 的单方块加工机器和多方块主机（蒸汽的也算）。find_machines 里有等级、供电、忙不忙等；find_recipes 在做法后面写出的机器（“on … at (x,y,z)”）已通过供电、电压、炉温的检查，不是原料和全部开工条件的保证。蒸汽库存读不出来时会明说。
- **状态不能完整判断的机器**：别的 mod 的机器、原版熔炉。find_machines 的 other machines 是从配方册识别出的候选，find_recipes 在做法后面写出它们，并写明状态读不到。可以尝试通用投料、等待、取产物流程，但特殊槽位、按钮和客户端交互可能还需要适配。

# 没见过的机器，按这个顺序来
1. **能通过投料开工的，可以试 process_items。** 给 machine（方块坐标）和受支持的 recipe（配方编号），或者自己写 inputs。身体会尝试打开容器、把原料放进识别出的输入格、等待加工并取回产物；特殊机器是否适用以返回结果为准。需要按钮或指定格子的，用下面的界面操作。
   - 配方里没列的东西要你自己加进 inputs：**熔炉要燃料**（木炭、煤，1 个烧 8 个东西），有的机器要催化剂。
   - 失败说 nothing inside it changed（10 秒里面什么都没变）：身体没有观察到开工；实际放入和取回多少看结果。可能是缺燃料、没电、没蒸汽、配方不匹配或还需其他交互，不能仅凭这句断定是哪一种。
2. **不行就打开界面自己看。** open_screen 给它的坐标（没有任务在跑时，够不着会自己先走过去）。结果分两段：
   - Its slots：它自己的格子。标着 OUTPUT 的是产物格（放不进东西）；标着 display only 的只是显示（编程电路的设置），里面没有真东西；标着 takes only some things 的只收某些东西（燃料格、装流体的单元和桶的格子、模具格），后面写着你身上的东西里它收哪几种，一种都没有时再写游戏里它收的几样（it takes e.g.），看得出是哪一类；别的是什么都能放的格子（原料、材料）。
   - 方括号里是这一格在代码里的种类（SlotPattern、SlotOnlyTake……），普通的格子没有；名字常常就说了它是干什么的。
   - 最后一行 Where the screen draws them 是格子在界面上的位置：一行行从上到下、每行从左到右。玩家靠位置认格子，同一行的常常是一组（左边模具、中间材料、右边产物）。GregTech 的界面自己摆格子，没有这一行。
   - Your own inventory：你背包里有东西的格子。
   - 每格前面的 slot 编号就是 click_slot 要的。
   - Its controls besides slots：界面上格子以外的东西（开关、选项、页签、流体格、按钮），见下面“界面上格子以外的东西”。这一段没有，就是这个界面没有列得出来的控件。
3. **自己点。** click_slot：
   - 按着 Shift 点（shift:true）把整组移到另一边：从你的格子进它“该去的地方”（原料格、燃料格），从它的格子回到你背包。
   - 要把东西放进指定的某一格：先点自己的那格拿起来（左键拿一整组，right:true 拿一半），再点目标格放下（right:true 放一个）。cursor 上的东西关界面之前要放下。
   - 每点一次都会给你点完之后的样子，照着看下一步。同一个界面一直开着时，后续的 `click_slot` 和 `use_control` 对没变过的背包格子、格子像素坐标、以及很长的选项或按钮列表只注明未变，不再重复列出（不带参数调 `open_screen` 会重新完整列出）。
4. **开着没关的界面会自己关上**：你开始一个任务、或者打开另一个界面时，鼠标上拿着的东西回到背包（放不下的掉在脚边），你开始的那件事的结果里会说界面被关了。你自己调 close_screen 也是这样关：告示牌的字、书的各页就是在关的时候写下去的。任务在跑的时候开不了界面（先等任务结束）。
5. **打开界面按先来后到排队**：带 `at` 的 `open_screen`、`use_control { at, … }` 和 `click_slot { at, … }` 会在这个方块上排队轮流使用。默认最多等 90 秒轮到你；给 `failIfBusy: true` 则立刻以 `block_busy` 失败。真实玩家永不被拦，且玩家开着这个方块的界面时算作当前占用者。关掉界面会释放仅因开界面产生的占位（留有未取完批次的机器仍保持批次占位直到产物离开）。如果前一位机器人的批次占位已超时，打开界面时会提醒里面的产物属于那位机器人。
6. 机器是慢慢做的：点进去以后接着干别的，过一会儿再打开看产物格，或者用 withdraw_items 取（对机器它默认只取产物格；要取原料格里的东西给 fromInputs:true）。
7. 界面里的按钮只有列在 controls 里的才按得到；有的界面（不是 GregTech 新式界面那种做法的）一个都列不出来。

# 界面上格子以外的东西
- 机器的界面上除了格子，还有开关、数字、文字、选项、能再打开的面板（页签）、流体格、按钮。open_screen（和每次点完、按完回来的界面）把它们列在 Its controls besides slots 下面：名字、种类、现在的值，按所在的面板分开。
- **名字是这个界面自己起的**（fluidAutoOutput、itemAutoOutput、powerSwitch、cover_panel_west、ghostCircuitPanel、sideSelection_……）：控件的名字、它现在的值、按下去以后界面变成什么样，能依据的只有这些。
- 标着 display only 的只是显示，不收改动；shown value 也只是显示。
- 有的界面整个只在客户端里画，服务器上没有（任务书）：open_screen 会直接说打不开，并说它的按钮用什么工具按。
- 有的 mod 的按钮只画在它自己的客户端里（探险背包那几样东西界面上的 equip / unequip：背到背上、卸下来；匠魂模具加工台的形状按钮；史蒂夫的矿车（Steve's Carts）矿车装配机上的 assemble）。身体照那个 mod 的客户端按下它时做的事去做，所以它们也列成 `[button]`，后面是鼠标移上去时它写的话。按完界面可能就关了，结果里接着写你现在背上穿着什么。
- EnderIO 导管：对着导管束挨着机器的那一侧 open_screen。接在那里的每根导管有 `<kind>.mode`（in and out、in、out、off），会往外抽东西的还有 `<kind>.redstone`（always、with a signal、without a signal、never）；用 use_control 带 value 来设。什么都没挨着的那一侧打不开界面。
- 一台机器上的一项设置只要调一次：`use_control { at: { x, y, z }, key, value }` 打开那个方块的界面、操作这个控件、再把界面关上；`click_slot { at, slot }` 点一格也一样。at、side、sneak 就是 open_screen 的那三个。不给 at，两个工具都作用在已经开着的界面上。
- use_control 按或者设一个控件，给它的名字（key）：
  - 不给 value 是按一下，和玩家点它是一回事：开关翻过来；面板打开（已经开着就关上）；按钮做它的事；流体格见下一条。right: true 是右键，shift: true 是按着 Shift。
  - 给 value 是设成那个值：开关 true / false，数字，文字，选项里的一个。
  - 名字可以只写冒号前面那一段（fluidAutoOutput:0 写成 fluidAutoOutput）；两个面板上有重名的时，再给 panel。
- GregTech 机器、输入总线的编程电路设置列成 `[programmed circuit]`，值是现在设的号，none 是没有。`use_control` 给它 value（1–24，或 0 是不要电路）就设成那个号，和玩家在它的小窗口里点那个数一样，不用真的电路物品。`process_items` 在收货时会尽力恢复原来的电路号；你自己用 `use_control` 改动则是另一次设置，不会再被改回，见 crafting 手册。
- 界面自己留着的格子（列在控件里，不在格子里）：use_control 用你鼠标上拿着的东西点它。过滤格留下那件物品的一份副本。GregTech 维护仓中间有一个：先用 click_slot 拿起它要的工具，再按这个控件，故障就修好了。
- 流体格（fluid slot）：玩家是鼠标上拿着装流体的容器（单元、桶）去点它。那一行写着它 gives to（能把里面的流体装进你鼠标上的空容器）、takes from（能收你鼠标上容器里的流体）。先 click_slot 点自己背包里的容器把它拿到鼠标上，再 use_control 点那个流体格，最后 click_slot 把容器放回背包。process_items 带 collect: true 时，这一批做出的流体由它替你这样点（见 crafting 手册）。
- **这改的是机器的设置**：和玩家在界面上点了那一下完全一样，不会自己恢复。改之前是什么值，结果里写着。
- 例（开一台机器的流体自动输出）：流体提取机把钢板化成了熔融钢，流体留在它自己的罐里。`open_screen { at: { x: -527, y: 70, z: 41 } }`，controls 里有 `fluidAutoOutput:0 [switch]: off`；`use_control { key: "fluidAutoOutput" }` 之后那一行变成 on，几秒内罐里的流体被推到它输出面挨着的那台机器（隔壁固化器的罐里有了）。输出面朝哪边：机器存档数据里的 mFacing（inspect_block 带 detail），或者界面上 sideSelection_… 那几个面板。
- 例（点开覆盖板的页签）：流体固化器的界面上有 `cover_panel_west [panel]: closed`，`use_control { key: "cover_panel_west" }` 之后它是 open，Its slots 从 4 格变成 13 格：多出来的 9 格就是西面那块覆盖板“基础槽位扩展”里的东西，可以用 click_slot 在机器的格子和它们之间挪（比如把模具从覆盖板挪进机器的模具格）。

# 要输入或选择的界面
- 这些是游戏自己的界面。要输入或选择的东西列在 open_screen 给出的控件里，用 use_control 操作；格子和别的界面一样点。
- **告示牌**：`open_screen { item: "minecraft:sign", at: { x, y, z }, side: "up" }` 把告示牌放在那个方块上，并留着它的编辑界面，里面有 line1 到 line4。`use_control { key: "line1", value: "铁矿" }` 设一行（最多 15 个字符）；close_screen 把这几行写上去，并说出告示牌现在的字。编辑界面只开一次：要改字，把告示牌挖掉重新放。点方块的顶面，它立在上面、正面朝着你；点侧面，它挂在那一面上；被点的方块得是实心的。
- **书与笔**：`open_screen { item: "minecraft:writable_book" }`。page1、page2……是各页（每页最多 256 个字符；设最后一页后面的那个空页就是加一页），title 是标题。close_screen 存下各页，书以后还能接着写；按 sign（先设好标题）就永久成为成书。
- **铁砧**：把物品放进第一格（要合并的东西放第二格）；name 是名字框（最多 30 个字符），cost 是结果要的等级，yourLevels 是你有的等级。等级够时可以从结果格拿走。
- **附魔台**：格子里放了物品后，enchant1 到 enchant3 是三项可选的附魔，各标着要多少级；按一个就给物品附魔。
- **信标**：往它的格子里放一个绿宝石、钻石、金锭或铁锭，把 primary（四层的金字塔还有 secondary）设成列出的选项之一，再按 confirm。它拿走那个物品并关掉界面。
- **村民**：`open_screen { entity: { uuid, dim } }`，村民从 list_entities 里取（够不着会自己先走到村民旁边）。trade 把每项交易列成“它要的 → 它给的”；`use_control { key: "trade", value: "2" }` 选一项。把它要的东西放进前两格，从第三格拿结果。标着 (locked) 的交易已经用完，要等村民补货。

# 点哪个面、蹲不蹲
- 有的方块点不同的面、蹲不蹲，打开的界面不一样。open_screen 的 side 是点哪个面（down / up / north / south / west / east），sneak: true 是蹲着点，hit 是点在那个面的哪一点（各 0–1）。给了 side 时会先走到那个面的前方。
- 例：机器某个面上贴着覆盖板“基础槽位扩展”，蹲着右键那个面，打开的是覆盖板自己的 9 格：`open_screen { at: { x: -525, y: 70, z: 41 }, side: "west", sneak: true }`。只是存取里面的东西，用 deposit_items / withdraw_items 带同样的 side、sneak 更省事（containers 手册）。

- 物品也可能要点方块、潜行才开界面：`open_screen {item:"ifu:ifu_buildingKit",at:{x,y,z},sneak:true}` 是手持寻矿魔杖潜行点那格，打开后留着供 click_slot 操作。只有 item 是空气右键；item 与 at 可以一起给。use_item 仍会自动关闭打开的界面。

# 一个方块自己存的全部数据
- 任何方块都能这样看：inspect_block 带 detail: true。结果里是它对扫描器自报的那几行话（GregTech 的机器有），和它存档里的全部数据，原样给出。别的结果里没写到的状态都在这里：机器的各种开关、仓锁定了什么、覆盖板怎么设的、格子里的东西带着什么附加数据。
- 键是这个方块自己起的内部名字（mMode、lockedFluidName、gt.covers……），值是原样的，要你自己读懂；结果末尾会把里面出现的流体内部名、物品 id 对上游戏里的中文名。物品写成 { item, meta, count, name }。
- 数据多时放不下：结果里写着一共多长、每一项多长；用 path 只看其中一项的全部（`path: "gt.covers"`、`"Inventory[3].tag"`）。在程序里 r.data.saved、r.data.says 是全的，可以写个循环把一片机器扫一遍。
- 方块里每一组物品自己带的数据（工具的部件和属性、附魔、数据棒里存的东西）不在这份整体数据里，那一组的位置上写着被省略了。要看就按格子看：`list_containers` 带 at 那个方块、radius 0，带数据的那几组会标 `<data: slot N>`；`inspect_item { at, slots: [N, …] }` 只给这几组的数据（一次最多 16 格；path 只看其中一部分）。不带 at 时 inspect_item 看你自己的背包（不带 slots 就列出你哪几组带数据、各有多长），带 player 时看那个玩家手里拿的那一组。每一组那一行写着别人给它起的名字和它给一击加多少（`+6 attack damage, +6.25 from enchantments`），数据里每个附魔的 id 旁边有它的名字。匠魂工具的数值在它自己的数据里（InfiTool.Attack）。例：箱子里哪把剑最强——先列出箱子，再对几把剑所在的格子 inspect_item，比这些数值。
- 例：大型化学反应釜说“输出空间不足”，可五个输出仓都是空的。对每个输出仓 `inspect_block { x, y, z, detail: true }`：它的话里有一行 Locked to fluid.gas_gas，存档数据里 lockedFluidName 是 gas_gas——这个仓被锁成只收炼油气，别的流体进不来。五个仓各锁了什么，一比就知道哪种产物没有仓收。
- 这是看，不是动。看懂了“是什么状态”，要改它还是靠界面和右键（open_screen、click_slot、use_control、use_item）。

# 凿子（Chisel）
- 凿子是一件拿在手里的工具，不是方块：`open_screen { item: "chisel:chisel" }` 打开它自己的界面，不用走到哪里。凿子有好几种（find_item "凿子"），它的 meta 是磨损，id 单写就行。
- 玩家的用法：把要变的方块放进界面里放原料的那一格，界面里会出现它那一组的各种花纹，点想要的那个，放进去的那一叠整叠变成那种花纹；再把它拿回背包。一个换一个，不耗别的东西。
- 界面里哪一格是放原料的、花纹各在哪一格，以 open_screen 给你的格子清单为准（每格写着里面是什么）：点之前先看一眼，点完再看结果对不对。
- 哪些方块是一组、要的那个花纹在不在这一组：find_recipes 查那个方块，或者程序里 data.chiselGroupsOf("mod:name/meta")，见 crafting 手册的“凿子的花纹”。

# 匠魂的部件加工台（Part Builder）
- 它自己 8 格，两行。上一行 0（SlotPattern，只收模具和铸模）、2（材料）、4–5（产物）；下一行 1、3、6–7 一样。模具和材料放在同一行才出东西：绑定结模具放 0、橡木木板放 2 → 4 出木绑定结、5 出一根木棍；圆石放 2 → 石绑定结和石碎片。模具放进 2（材料格什么都收）、圆石放 3，哪一行都凑不成，产物格就一直空着。
- 产物格里显示的东西要取出来（shift 点那一格）才算做成，取的时候才扣材料。关界面不会把模具和材料还给你，它们留在加工台的格子里，要自己 shift 点回来。
- GTNH 限制了一些材料能做哪些部件（木头只做手柄、十字护手、绑定结、告示牌和弓弩的几样，燧石、骨头、仙人掌各有自己的一份）：格子放对了仍然不出东西，多半是这种材料做不了这个部件。

# 匠魂的模具加工台（Stencil Table）
- `open_screen` 会列出 `stencil:编号` 形状按钮，标签写着模具名称和 id/meta。先把空白模具放进 SlotBlankPattern（0），再 `use_control {key:"stencil:编号"}` 选择列出的形状；这是原生界面的选择协议，不会直接发成品。
- 选择后产物格（1）出现预览；用 click_slot 取产物才扣空白模具。旁边有模具箱时 shift 点产物会优先进模具箱，若要拿到自己背包，普通左键取起后放进自己的空格。以点后的界面为准。

# 史蒂夫的矿车的矿车装配机（Cart Assembler）
- `open_screen` 会列出 `assemble` 按钮，标签是 Assemble cart（里面放着要改装的矿车时是 Modify cart）。先把车体和各个模块放进它的格子，再 `use_control {key:"assemble"}`：这就是点界面上自己的那个按钮，不会替你放模块或燃料。
- 装配机不肯开始时（没有车体、模块互相不搭、产物格里还有一辆车、已经在装配），这一下会失败，错误里写着装配机自己给的原因。照它说的改好再按。
- 开始时不查燃料。装配机里有燃料进度才走，所以没燃料时会开始了却停着不动：往它的燃料格里放燃料。装配要一段时间；做好的矿车出现在产物格里，用 click_slot 取出来。

# 不是界面的：世界里的按钮、拉杆、门
- 这些玩家是空手右键的：`use_item { on: { x: 7, y: 65, z: 5 } }`（不给 id）按下那里的按钮、扳动拉杆、开关门。side、hit、times 和抽屉的例子在 inventory 手册。

# 界面还能干什么
- 别的 mod 的工作台、要摆格子的机器：一格格点进去。原版和匠魂的 3×3 合成用 craft_item 更省事。
- 身上的东西的界面（背包）：open_screen 给 item。往包里存取东西用 deposit_items / withdraw_items 的 bag 更省事。
- 背在背上的东西的界面（直升机背包、探险背包）：press_key 按那个 mod 的键打开，见 wear 手册。
- 例程里也能调这几个工具（open_screen、click_slot、use_control、close_screen）：同样的点法要重复很多遍时写成例程；带上 at，每项设置只调一次。程序里 r.data.controls 是全部控件 [{ panel, key, kind, value / open / fluid、amount…, readOnly? }]。
