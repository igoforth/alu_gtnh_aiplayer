# 路线图

接下来打算做什么，为什么做。每一项写明需求从哪里来、小阿露现在能做什么、还缺什么。做完发布后，该项从本页移走，游戏内的测试记录写进对应的 `QA_*.md`。

每一项都遵守项目规则：身体只做玩家能做的事；工具提供事实和动作，不替模型选方法。

目前的来源：第一台外部服务器（v0.4.0，GTNH 2.9.3，2026-12-23）上的 bot 写进反馈本的报告 `f3`–`f5`，以及该服务器管理员当天告诉我们的情况。

## 接下来

### 1. 其他模组添加的按键（穿戴护甲的飞行）

- **需求**（`f5`）：bot 穿上了平流层长袍（`ThaumicTinkerer:ichorclothChestGem`），却无法打开它的飞行。“Toggle Awakened Armor”这个键不在 `press_key` 给出的按键里，所以 `hold_keys` 按住跳跃只是普通地跳（1.17 格）。
- **现状**：`press_key` 能按两个模组的键：Adventure Backpack 和 Cosmetic Armor；它们各有一个 `mod/.../bot/` 里的 `ModClient`，发送该模组客户端发送的消息。`hold_keys` 能飞直升机背包和喷气背包。
- **后来查明**（Thaumic Tinkerer 2.12.36 的源码）：挡住飞行的不是这个键。护甲的开关由服务器按玩家保存，在被关掉之前一直是开的。开着时，长袍设置 `allowFlying`，也就是创造模式的那种飞行：客户端双击跳跃开始，之后由客户端自己操控。这两样身体都不做。
- **已写好，尚未在游戏里测试，也未发布**：
  - 这种飞行里客户端的那一半，凡是给予 `allowFlying` 的东西都适用，不需要按模组写代码：`hold_keys` 的 `fly` 连按两下跳跃来开始或结束飞行，跳跃上升、潜行下降，碰到地面时结束。
  - 寻路里的飞行，作为和走路、梯子、电梯并列的一种步骤：bot 能飞时，go_to 和所有要走路的任务都可以把一部分路飞过去。它沿直线飞，瞄准能到达的最远一步，仿照 Baritone 的鞘翅飞行（[NAV_DESIGN.md](NAV_DESIGN.md)）。在游戏里飞过之前，这项飞行不算完成：起飞、在停下和转弯前减速、落地、从空中重新规划路线、途中失去飞行资格。
  - 下表中顺序 1 的键（Thaumic Tinkerer 的开关、AE2 Fluid Crafting 的七个键、Wireless Crafting Terminal 的打开键）。终端键打开的界面和使用物品时一样，所以在第 3 项完成之前用处不大。

#### 哪些模组的键，按什么顺序

来自对一台 2.9.3 服务器 219 个模组 jar 的扫描（2026-12-23）：读取 class 文件里构造按键绑定的调用，名称取自各 jar 的 `en_US.lang`。共找到 57 个 jar 里的 159 个绑定。有 5 个绑定的 id 是运行时拼出来的，没有名字（NEI、AE2、ForgeMultipart、Translocator、GTNHLib 的同步按键）。只存在于客户端的模组不在服务器的 jar 里，没有计入；bot 也用不上它们。

下面的顺序是我们读名字后的判断，不是扫描的结果。扫描目前还分不清哪些按键会到达服务器：只看轮询按键的那个类里有没有发送，会标出 33 个 jar，却漏掉 Thaumic Tinkerer、IC2 和 GraviSuite，它们的消息是在再往下一层调用里发出的。沿着整个 jar 的调用链追下去才能确定，并能指出 `ModClient` 要发送的消息；这一步还没做。

| 顺序 | 模组：按键 | 原因 |
|---|---|---|
| 1 | Thaumic Tinkerer：Toggle Awakened Armor。AE2 Fluid Crafting：Open Wireless Universal Terminal，以及它的 Crafting、Level、Interface、Pattern、Processing Pattern 终端的同类键；Toggle Restock。Wireless Crafting Terminal：Open Wireless Crafting Terminal | 报告 `f5` 和 `f4`。终端键可能是通向第 3 项最短的路 |
| 2 | Draconic Evolution：Toggle Creative Flight、Toggle Magnet、Toggle Night Vision、Tool & Armor Config GUI、Change Tool Config Profile、Place Item in world。EnderIO 玄钢装备：滑翔翼、速度、跳跃、步行辅助、夜视、护目镜、磁铁、yeta 扳手模式、旅行权杖。Thaumcraft：Change Wand Focus、Activate Hover Harness、Misc Wand Toggle。Thaumic Boots：它的六个开关。GraviSuite：Gravi Fly Key。IC2：Mode Switch、Boost、ALT。CoFH：Empower/Quell Item、Cycle Item Mode。Witching Gadgets：它的激活键。Thaumic Horizons：它的四个开关。Electro-Magic Tools：Unequip。Tinkers' Construct：它的四个护甲键。Automagy：Wand Focus: Crafting | 玩家为了移动或干活而切换的穿戴装备和工具模式 |
| 3 | Better Builder's Wands、Matter Manipulator、LittleTiles、Crafting Tweaks、Botania（洛基之戒）、Railcraft（机车）、Baubles Expanded（饰品栏）、Backpack（打开）、OpenBlocks、Galacticraft（飞船物品栏、传感器护目镜）、Battlegear（special）、BogoSorter（整理、dropoff）、ServerUtilities（垃圾桶） | 等 bot 用到这些东西时才值得做 |
| 不计划 | 只属于客户端的指南、叠加层和界面：GuideNH、NEI、Waila、InGameInfoXML、Visual Prospecting、freecam、HoloInventory、Navigator、TaskNH、Mobs Info、Nutrition、OpenComputers（材料花费、粘贴）、GregTech 的能量护目镜界面、Hodgepodge、Salis Arcana | 服务器上什么都不变，或者打开的是只有客户端才有的界面 |

现在已经能按的：Adventure Backpack 和 Cosmetic Armor。BetterQuesting 的键会告诉模型它只打开客户端界面。

### 2. 把物品丢在地上

- **需求**（`f3`）：主人说“把终端丢下来”，bot 没有办法做到。`give_items` 只能抛给指定玩家，也没有丢弃键。
- **现状**：`GiveTask` 朝玩家抛物品。
- **缺少**：一个工具，把背包里选定的物品丢在 bot 站的地方（和丢弃键一样），并报告物品最后落在哪里。写进 `containers` 手册。

### 3. 拿在手里的 ME 终端

- **需求**（`f4`）：已绑定的 `ae2fc:wireless_ultra_terminal` 打开后是 `ContainerCraftingTerm`，一共 51 个槽，只列出 15 个（查看元件、合成格、产物）。网络的物品列表和搜索方式都没有。bot 改用有线终端，成功了。
- **现状**：`MeNetworks` 为线缆上的终端面板（`appeng.*` 的普通、合成、样板终端）读取列表并点击。它是从方块的某一面找到终端的。
- **缺少**：只要打开的界面是 ME 监控类容器，不管怎么打开的，都提供同样的列表和点击，让无线终端（AE2 自己的和 AE2 Fluid Crafting 的）和有线终端一样可用。需要容器坐标的工具要有办法表示“我带着的终端”。

### 4. 其他离开地面的办法

- **需求**（维护者，2026-12-23）：Tinkers' Construct 的史莱姆弹弓和史莱姆靴，以及 Adventure Backpack 以外的喷气背包。
- **现状**：Adventure Backpack 的直升机背包和煤喷气背包可以穿上、开关，并用 `hold_keys` 飞，已在游戏里测试（`wear` 手册）。寻路不操控它们。
- **史莱姆弹弓**（读的是 Tinkers' Construct 1.14.126-GTNH）：站在地上看着一个方块按住右键，松开时把玩家朝远离那个方块的方向弹出去，按得越久越用力（1.8 秒蓄满）。`use_item` 会一直举着物品，直到游戏自己结束这次使用；它不能在选定的时刻松手，也不能保持选定的瞄准方向。**缺少**：看着给定的点按住使用给定的时间，然后松开。弓也需要同样的动作。
- **史莱姆靴**：玩家穿着它落地时，服务器自己会把人弹起来，潜行可以停下，所以身体应该不需要做什么。尚未在游戏里试过。寻路不知道穿着它摔下去没有伤害。
- 整合包里的**其他喷气背包**：IC2 的、GraviSuite 的（连同重力胸甲）、GalaxySpace 的、ProjectRed 的。都还没有做任何事，它们各自怎样接收按键也还没读。它们的键在第 1 项表格的顺序 2 里；其中凡是给予 `allowFlying` 的，只要它的键能按，就能用第 1 项的飞行来飞。

## 之后

### 5. 样板和接口

- **需求**（管理员）：“告诉它把合成 x 需要的全部做好”：通过样板终端和接口终端，编码该合成需要的样板，并放到网络会用到的地方。
- **现状**：通过终端存取物品；产线规划器知道配方树。
- **缺少**：样板终端的动作（设置配方、写入空白样板），接口终端的动作（有哪些接口、各自放了哪些样板、放入或取出一个），以及请求网络合成。一个合成需要哪些样板，仍由模型决定。

### 6. OpenComputers：做到和外部助手一样好

- **需求**（管理员）：他们在自己的电脑上用聊天助手给 OpenComputers 写程序，助手有模组源码的本地仓库，用 SFTP 上传文件并读日志。bot 只能在游戏里操作。
- **现状**：bot 在电脑上打字、读屏幕（`Computers`，`computers` 手册）。
- **先要弄清**：bot 实际缺什么。候选：阅读它所编程对象模组的源码和文档；不靠打字就把长程序放进电脑（OpenComputers 的硬盘默认 4 MB，大仓库放不下）。

## 架设服务器

### 7. 还没有人加入时的面板

- **需求**（管理员）：全新安装后，管理员设置了 `panelHost`，启动服务器，发现面板端口没有打开。队长的大脑在第一个玩家加入时才启动，日志里没有说。
- **缺少**：服务器启动时在日志里说明这一点（已写好，尚未发布）。未决：从第一次启动起就随服务器启动队长的大脑，因为管理员想在加入前先填好模型设置。

### 8. 用 DeepSeek 不必找隐藏开关

- **需求**（管理员）：请求带工具时，DeepSeek 的 API 要求把之前每一轮的 `reasoning_content` 都传回去，否则返回 400（其文档，2026-12-23 查阅）。大脑总是带工具，而 OpenAI 兼容类型的 `replayReasoning` 默认关闭。
- **缺少**：对已知需要它的服务自动打开，或者在该选项的说明和安装指南里点名 DeepSeek。未验证：之前的助手消息没有可传回的推理内容时（历史来自别的模型，或来自打开该选项之前），DeepSeek 会如何回答。
