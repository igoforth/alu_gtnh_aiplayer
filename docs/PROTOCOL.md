# 身体 ↔ 大脑 通信协议（bridge，版本 4）

身体是服务端 mod（`mod/`），大脑是后台服务（`brain/`）。两者只通过本协议交互。
协议只增不改：新增方法、字段、事件不升版本号；删除或改变含义才升。
双方都必须忽略不认识的字段和事件。

## 传输

- TCP，mod 监听，默认 `127.0.0.1:25590`（mod 配置 `config/aiplayer/aiplayer.json` 的 `bridgePort`；测试实例用 25591）。
- 每条消息是一行 UTF-8 JSON，以 `\n` 结束。单行上限 4 MiB。
- 最多 12 个客户端同时连接（各个大脑、调试脚本）。事件广播给所有已认证客户端。
- 连接后 5 秒内必须完成 `hello`，在那之前只能发一行、不超过 4 KiB。
- 客户端发得比服务器处理得快时会被压住（每个连接最多 64 条待处理请求），不会丢请求。
- 请求在执行它的那个服务器 tick 里得到回答，只有一个例外：会等待的方法（`computer.wait`）在之后的 tick 才回答，排在它后面发出的请求会先得到回答。响应要按 `id` 对应请求，不要按顺序。
- 口令：mod 首次启动生成，写在 `config/aiplayer/bridge-token.txt`（仅属主可读）。mod 自己启动的大脑进程不用它，各有一个只存在内存里的随机口令，见下面的“角色”。

## 消息形状

```jsonc
// 客户端 → mod：请求
{"id": 7, "method": "bot.status", "params": {"bot": "Alu"}}
// mod → 客户端：响应（id 对应）
{"id": 7, "ok": true, "result": { ... }}
{"id": 7, "ok": false, "error": {"code": "not_found", "message": "no such bot: Alu"}}
// mod → 客户端：事件（无 id）
{"event": "chat", "seq": 131, "time": 1794300000000, "data": { ... }}
```

错误码：`unauthorized` `bad_request` `unknown_method` `not_found` `offline` `denied` `too_large` `internal`，以及几个动作专用的：`busy`（有任务在跑、或配方索引还没建好，稍后再试）、`block_busy`（其他机器人或真实玩家占着这个方块，且请求要求不等待或 `screen.open` 未给 `waitMs`）、`machine_busy`（不带 `override:true` 的 `process` 遇到自动供料机器，或带 `failIfBusy:true` 时机器正在跑别的配方/输入格有其他物品）、`invalid`（界面没接受这次操作）、`out_of_reach`（够不着那个方块或那一面，先走过去）、`no_material`（身上没有要用的物品），以及电脑用的 `not_installed`、`no_screen`、`no_keyboard`、`not_running`、`io_error`（见"OpenComputers 电脑"）。

一行（请求或响应）最长 4 MiB。响应超过时 mod 不发它，改回 `too_large`，请求方缩小范围（区域、`limit`、分页）再问；客户端收到超长的行会断开连接。

请求在服务器主线程的下一刻执行，响应通常在 50ms 内返回。耗时的事一律是“任务”（见下），请求只负责启动。

## 握手

连接后第一条请求必须是 `hello`，否则返回 `unauthorized` 并断开。

```jsonc
{"id":1,"method":"hello","params":{"token":"…","client":"brain/0.1.0","lastSeq":120,"serverEpoch":"k3j9…"}}
→ {"protocol":4,"modVersion":"0.1.0","mcVersion":"1.7.10","serverEpoch":"k3j9…","seq":131,"packVersion":"2.9.3","role":"tool","managed":false}
```

- `serverEpoch`：服务器每次启动随机生成。`seq` 在一个 epoch 内从 1 递增；响应里的 `seq` 是已经发出的最后一个事件的序号。
- 补发（缓冲最近 1000 条事件），在 `hello` 响应之后立刻发出：
  - 客户端带了 `serverEpoch` 且与当前一致：补发 `seq > lastSeq` 的事件。
  - 带了但不一致（服务器重启过）：补发这次启动以来缓冲里的全部事件。客户端应把 lastSeq 归零。
  - 没带（全新客户端）：不补发。
- `protocol` 现在是 4。从 4 起：
  - **方块排队**：凡是有界面的方块（箱子、抽屉、终端、工作台、机器；多方块按主机统一计，覆盖全部总线和仓）在各机器人与真实玩家之间按先来后到排队使用（真实玩家永不被拦，开着界面时算占用者）。任务默认排队等待（进度带 `progress.turn`），带 `failIfBusy:true` 则立刻以 `block_busy` 失败；对方块的 `screen.open` 接受 `waitMs`（未轮到时返回 `{open:false, waiting:AwaitedTurn}`）和 `failIfBusy`，被占用且未给 `waitMs` 时回 `block_busy`。
  - **`process` 忙机检查、`override` 与收货时尽力恢复电路**：不带 `override:true` 时，`process` 遇到自动供料的机器立刻回 `machine_busy`，遇到正在跑别的配方或输入格有其他物品的机器默认等待（带 `failIfBusy:true` 则立刻回 `machine_busy`）；`override:true` 在轮到自己时按原样直接投料（绝不插队）。编程电路不再在 `collect:false` 后由后台远程恢复（不再新发 `machine.circuit` 事件），改为机器人收货时尽力恢复。
  - **混合版本（v3 ↔ v4）**：版本不一致时大脑仅记警告、照常连接。v3 大脑连 v4 身体时忽略新增字段（`turns`、`feeds`、`progress.turn`、`busy`、`lapsed`），任务默认获得排队等待，被占方块上的 `screen.open` 因未传 `waitMs` 会收到 `block_busy`，自动供料机器上的 `process` 会收到 `machine_busy` 直到升级并传 `override`。v4 大脑连 v3 身体时忽略缺失的 `turns`/`feeds`，传出的 `failIfBusy`/`override`/`waitMs` 被 v3 忽略，v3 发来的旧 `machine.circuit` 事件仍正常显示。
- 从 3 起，`process` 任务只有要求时才收货：参数 `leave` 没有了，换成 `collect`（默认 false）。所以两个都不带的任务现在机器一开工就结束，而以前是等做完并取回产物。旧大脑连新身体：`leave` 被忽略；它带着 `leave:true` 发的任务和以前一样，不带的则机器一开工就结束，结果是它认识的 `leave` 那种（`left:true`），产物留在机器里等 `withdraw`。新大脑连旧身体：`collect`、`expectFluids` 被忽略，每个 `process` 都像旧的默认那样等并收货（产物格和输出总线转送到的箱子；不装流体、不捡掉落物），所以慢一些，结果里没有 `left`；两种结果大脑都排得出来。别的含义都没变。
- 从 2 起，ME 网络的个数只算网络自己的存储：存储总线对着的箱子、抽屉、桶和经接口读到的别的网络各算各的存放点（见 `world.stock`、`world.containers` 的 `own`、`readBy`）。新大脑连旧身体：没有 `own`，终端列的全算网络的，和以前一样可能重复算。旧大脑连新身体：终端的个数变小，存储总线对着的东西单独报出来，加起来就是真实总数。版本不一致时大脑只在日志里警告，照常连接。
- `packVersion`，可以没有：服务器跑的 GTNH 整合包版本（`"2.9.3"`），取自整合包核心 mod（NewHorizonsCoreMod）的配置；没有这个 mod 或者它没写版本时不带（它的占位值 `2.9.x` 算没有）。新增字段，没有升版本号：旧身体不发，旧客户端忽略。托管的大脑同时从 `AIPLAYER_PACK_VERSION` 得到同一个值。字段名对照核心 mod 2.9.108 的类核对过；尚未进游戏测试。
- `worldId` 和 `worldName`，可以没有：服务器载入的是哪个世界（存档）。`worldId` 是 mod 存在存档里的一个 UUID，在 `<世界存档>/aiplayer/world-id`：服务器第一次带着这个存档启动时生成，存档的文件夹改名、搬走或从备份恢复时它都跟着存档，另一个存档是另一个 id（文件里不是 UUID 时会重新写一个新的）。`worldName` 是存档文件夹的名字（`level-name`），只和 `worldId` 一起发。id 读不出也写不进时两项都不带。`server.info` 带同样的两项。新增字段，没有升版本号：旧身体都不发，旧客户端忽略。托管的大脑同时从 `AIPLAYER_WORLD_ID` 和 `AIPLAYER_WORLD_NAME` 得到同样的值。大脑把属于一个世界的东西放在以这个 id 命名的文件夹里（`docs/BRAIN_SPEC.md` 的“世界”一节）；没拿到 id 的大脑和以前一样，把所有文件直接放在数据目录里。2026-12-23 加入；尚未进游戏测试。
- 托管模式（mod 自己启动大脑）用的，都可以没有：`role` 是 mod 按连接带来的口令认定的身份：mod 启动的大脑是 `"leader"` 或 `"member"`，用口令文件连上的（调试脚本、单独运行的大脑）是 `"tool"`；`managed:true` 表示这个客户端是 mod 启动的；`identity` 是它启动时用的那个已存身份。托管模式之前的身体这几项都不发，不认识它们的客户端直接忽略。

### 角色

客户端 `hello` 用的口令决定它的角色，`hello` 的结果里写明：

| `role` | 口令 | `managed` | `identity` |
|---|---|---|---|
| `leader` | mod 发给队长的大脑进程的，这个进程由 mod 启动 | `true` | 这个大脑的身份 id |
| `member` | mod 发给队长叫来的 bot 的大脑进程的 | `true` | 这个大脑的身份 id |
| `tool` | 口令文件里的 | `false` | 不带 |

- mod 发的口令，在 mod 不再管那个进程时作废。之后用它 `hello` 返回 `unauthorized`，用过它的连接被断开。
- 方法可以只对某些角色开放，别的角色调用返回 `denied`。本文档里的方法，条目里没写角色的，三种角色都能调。
- 这几个字段是新增的，没有升版本号。旧身体不发它们：客户端把没有 `role` 当作 `tool`，没有 `managed` 当作 `false`。旧客户端忽略它们，照旧用口令文件连接。

## 通用数据

- 方块坐标是整数 `x y z`，维度是整数 `dim`（主世界 0）。x、z 超出 ±3000 万或 y 明显不是高度时返回 `bad_request`。`world.*` 方法省略 `dim` 时：带了 `bot` 就用它所在的维度，否则主世界。
- 实体位置 `pos` 是小数；`block` 是脚所在格子的整数坐标。
- 方块：`{"id":"minecraft:stone","meta":0}`。物品：`{"id":"minecraft:dirt","meta":0,"count":64,"name":"Dirt"}`。
  `name` 是服务器语言（英文）下的显示名，只给人和模型看，不用于匹配。工具的展示 `meta` 继续兼容为0；原生耐久物品另带 `rawDamage`/`maxDamage` 保留真实状态（GregTech 和匠魂 Tinkers' Construct 工具的磨损记在它们自己的数据里，另带 `wearUsed`/`wearMax`，按它们自己的点数），不从取整后的耐久百分比反推配方匹配。物品原生流体接口可读时另带 `fluidContainer:{amount,capacity,fluid?,name?}`：这一只容器真实内容（空的 amount 0），鼠标、背包、界面格子均有；不带不代表空。
- 物品筛选 `ItemFilter`：`{"id":"minecraft:dirt"}`（任意 meta）或带 `"meta":0`，可带 `"count":N`。

## 方法

### 服务器与世界（只读，不会加载或生成区块）

| 方法 | 参数 | 结果 |
|---|---|---|
| `server.info` | – | `{tick, tps, tickMs, worldTime, dayTime, isDay, raining, difficulty, players:[{name,uuid,dim,pos,isBot}], bots:[name], worldId?, worldName?}`（后两项同 `hello`） |
| `world.player` | `{name}` | 一个在线玩家（真人或 bot）站在哪、朝哪看、指着什么：`{name, isBot}` 加上下面的 PlayerView。不在线返回 `not_found` |
| `world.block` | `{dim?,x,y,z, detail?=false, path?}` | `{id,meta,name,air,solid,liquid,replaceable,hardness,tileEntity,inventory,covers?,tanks?,parts?,orientation?,wiring?,sign?,turns?,feeds?}`；区块没加载时只有 `{loaded:false}`。`sign` 是告示牌的四行字，空行也在内。`parts`（`[{type?,id?,meta?,name,side?,facing?,signal?}]`）列出 `ForgeMultipart:block` 一格里的各个子部件（ProjectRed 线缆和逻辑门、微方块盖板），`name` 也汇总这些子部件的名字而不是占位名 `tile.codechicken/multipart.name`。`turns`（`BlockTurns`，被占/有人等/超时时带）和 `feeds`（`Feed[]`，被管道/导管/漏斗/供料覆盖板供料时带）见下面“方块排队与供料”；`world.containers`、`world.machines` 同样带 `turns`（`world.machines` 也带 `feeds`）。`covers`、`tanks` 见下面“覆盖板和流体罐”。**`detail:true` 把这个方块自己知道的全部给出来**，见下面“一个方块的全部数据” |
| `world.wiring` | `{dim?,x,y,z, kind?, limit?=1024}`（limit 最多 4096） | 这个方块所在的网络（线缆、管道、导管），沿真实的连接走；见下文“线缆、管道和导管的网络” |
| `world.blocks` | `{dim?,x1,y1,z1,x2,y2,z2}`，每边最多 64 格 | 一个范围里的全部方块，画图用，见下 |
| `world.scan` | `{dim?,x1,z1,x2,z2}`，最多 64×64 列 | 见下 |
| `world.find` | `{blocks:[id…], radius?(≤48), limit?(≤64)}` + 中心 | `{matches:[{x,y,z,id,meta,dist}], total}`，由近到远 |
| `world.containers` | `{radius?(≤32), offset?=0, limit?=40(≤100), kinds?=60(≤2000), kindsOffset?=0, match?, areas?}` + 中心 | `{containers:[Container…], total, offset, kindsOffset, match?}`，由近到远。**`total` 是范围里的总数，`containers` 只是从 `offset` 起的一页**，要看全就翻页。每个容器的种类从第 `kindsOffset` 种起列 `kinds` 种，所以一个容器的种类可以翻页，超过 2000 种也行。给了 `match`（用空格分开的词，最多 8 个）时只列每个词都能找到的种类：不分大小写，在物品的 id、`id/meta`、服务器上的名字（英文）或矿物词典名里找；这时每个容器带 `matched`（找到多少种）和 `kinds`（一共多少种），`moreKinds` 只在找到的里面数。回答里会带回 `kindsOffset` 和 `match` 的词：不认识它们的旧身体两个都忽略、也都不带回，调用方这时要全部种类，自己翻页和匹配。Container 见下 |
| `world.stacks` | `{dim?,x,y,z}`（那个方块的物品栏）\| `{player}`（那个玩家手里拿的）\| `{bot}`（bot 自己的背包，格子号同 `bot.status`）；`slots?:[n…]`（≤16）、`path?` | 单组物品自己带的数据（它存档里的 tag，写法同 `world.block` 的 `saved`）：`{where:"container"\|"inventory"\|"held", slots, stacks:[…], dataCut?}`。不带 `slots`：只列带数据的那几组，每组 `{…Item, slot, dataChars}`，不带数据本身。带 `slots`：问到的每一格一项，`{slot, empty:true}` 或 `{…Item, slot, customName?, attackDamage?, enchantDamage?, data?}`（`customName`：有人给这一组起的名字；`attackDamage`：物品自己的加成，同提示框里写的，`enchantDamage`：附魔对普通目标加的伤害，为零或物品自己算伤害（如匠魂工具）时都不带；`data` 里、以及 `world.block` 的 `saved` 里，附魔 `{id,lvl}` 还带它的 `name`，如 "Sharpness V"；这一组没有数据就没有 `data`；`path` 只取其中一部分，找不到时带 `pathNotFound`）。整个回答共用一份额度（12 层、200 项、60,000 字符）。`player` 总是只给手里那一组。那里没有物品栏、没有这个玩家：`not_found` |
| `world.drawers` | `{dim?,x,y,z, below?, offset?=0, limit?=200(≤500)}` | 一个抽屉管理器管着的全部抽屉（给的位置是普通抽屉时只有它自己），逐格列出，见下 |
| `world.entities` | `{radius?(≤64), offset?=0, limit?=80(≤100)}` + 中心 | `{entities:[Entity…], total, offset, more}`。按距离、同距按 UUID 排；一页之外的数量在 `more`，不静默截断 |
| `world.entity` | `{uuid, dim?, bot?, detail?=false, path?}` | 一个已加载的 Entity。找不到是 `not_found`，不加载区块。`detail/path` 读非玩家实体自己的存档状态，限额/显式省略/路径语法同 `world.block`；玩家只给公开观察，不暴露私人存档 |

“中心”是 `{x,y,z}`，或者 `{bot}`（用该 bot 站的位置）。

Entity 保留旧字段 `type,name,pos,dist,item?`，新增 `uuid`（稳定身份）、`dim`、`entityId`（仅当前运行期诊断用，不作持久目标）、`kind`（游戏的实体注册名，玩家为 `Player`）、`motion`、`state`。`pos/motion` 保留原始小数精度。`state` 有 `alive,burning,inWater,onGround,sneaking,invisible`；活物还有 `health,maxHealth,child`，动物还有 `inLove`，驯服动物有 `tamed,sitting,ownerUuid?`，羊有 `sheared,woolColor,woolMeta`（如红色 `red`、14）；骑乘有 `riding/rider` UUID。不认识的 mod 状态可精查 `detail/path`，省略处会明说。列表是每次查询时的实况，不是冻结的快照：动物移动会改变分页顺序；跨页合并按 UUID 去重，再动作时重新核对目标。 活物的 `state` 还有以下几项，游戏里有才给：`targets`（它在冲谁来：玩家的名字，或另一个生物的种类）、`attackDamage`（它打一下在难度和护甲换算前的伤害），快要爆炸的苦力怕还有 `swelling`。

Container：

```jsonc
{
  "x":-509,"y":69,"z":90, "id":"IronChest:BlockIronChest", "name":"Compressed Chest",
  "kind":"drawers",              // 没有：普通容器；"drawers"：抽屉；"drawer_controller"：抽屉管理器；"machine"：GregTech 机器；"me_terminal"：ME 终端（见下）；"me_network"：经接口读到的网络；"deep_storage"：大容量存储（见下“几处算一处”）
  "slots":243, "usedSlots":28,
  "items":[Item…],               // 按物品合并，最多列 kinds 种（默认 60）；还有没列的时带 "moreKinds":n。某一种里有几组自己带数据（tag）时带 "dataSlots":[格子…]（最多 8 个，其余计入 "moreDataSlots"）：world.stacks 按格子读。要把一个大箱子看全：以它为中心、radius 0、kinds 给大
  "covers":[Cover…],             // 它各个面上的覆盖板，以及能装东西的覆盖板里装着什么；没有就不带。见“覆盖板和流体罐”
  "attached":[                   // 紧挨着它、会自己往里送或往外抽东西的方块；没有就不带这个字段
    {"x":-516,"y":71,"z":85,"name":"Brass Item Pipe","kind":"item pipe"}   // kind：hopper、item pipe、fluid pipe、pipe（其他 mod 的管道类）
  ],
  "controller":{"x":-511,"y":71,"z":86},  // 抽屉：管着它的抽屉管理器（在查询范围内才认得出）
  "machineSlots":{"inputs":9,"inputsUsed":1,"outputs":1,"outputsUsed":0,"circuit":24}   // GregTech 单方块机器；总线是 {"slots":4,"slotsUsed":0}
}
```

- `machineSlots`：GregTech 单方块机器、总线自己的格子。机器整个物品栏的 `slots` 还算上了玩家不放东西的格子（编程电路的设置、显示用的、电池格、特殊格），说明不了能放几样原料：进阶组装机 II 的 `slots` 是 16，原料格是 9。`circuit` 是现在的编程电路号（0 没有），它是设置，不占原料格。

- 抽屉（Storage Drawers）的 `count` 是抽屉里真实的数量（可以上万），`slots` 是抽屉格数。
- 抽屉管理器自己不装东西：`items` 为空，`drawers` 是它管着几个抽屉方块，`slots`/`usedSlots` 是这些抽屉合计的格数。它管的东西用 `world.drawers` 看。
- 带 `attached` 的箱子多半是自动化的一环（进货口、出货口），往里放的东西可能马上被抽走。
- **ME 终端**（Applied Energistics 2，`kind:"me_terminal"`）：电缆某个面上的终端部件（终端、合成终端、样板终端）。它不是物品栏，但照容器列出来，列的是它那个 ME 网络里存着的物品：

  ```jsonc
  {"x":12,"y":64,"z":-4, "id":"appliedenergistics2:tile.BlockCableBus", "name":"ME Terminal", "kind":"me_terminal",
   "side":"south",                 // 终端在这个方块的哪个面上；一个方块几个面都有终端时给的是侧面的那个
   "online":true,                  // false：黑的（网络没电、这个终端没有频道、还没并进网络），items 是空的，不代表网络是空的
   "network":"0:10,64,0",          // 哪个网络（维度:网络里一个方块的位置）。同一个网络的终端这一项相同；网络变了形状它会变，只用来在一批结果里认同一个网络
   "kinds":812,                    // 网络里存着多少种物品（按 id、meta 合并以后）
   "items":[Item…],                // 数量多的在前，真实数量（可以上亿），最多 kinds 参数那么多种，没列的在 moreKinds
   "sameNetworkAs":{"x":10,"y":64,"z":-4}   // 这个网络的东西已经列在那个位置的终端上了：这里 items 是空的。范围里同一个网络只有离中心最近的终端带着 items，
  }                                         // 翻页不影响这一点（按范围里的全部终端定，不按这一页），所以把各页的 items 加起来不会把一个网络算两遍
  ```

- **几处算一处**（protocol 2）：
  - ME 终端 `items` 里每样带 `own` 时，`own` 是网络自己存储里的个数（存储元件，加上没有方块读得到的部分）；其余的在存储总线对着的方块或别的网络里，它们各有各的条目。没有 `own` 时全算自己的。
  - `readBy`：存储总线对着这个方块的网络（名字）；它的东西在那些网络的终端里也看得到、取得出。`outOfRange:true`：这个方块不在查询范围里，是因为某个网络读到它才列出来的。
  - `kind:"me_network"`：经接口读到的网络，它的终端不在这份答案里；`x,y,z` 是读它的那个网络（`through`）的终端，在那里取。`moreNetworks:true`：经接口读到的网络太多，没有一一列出。
  - `kind:"deep_storage"`：只装一种东西的大容量存储（JABBA 桶、GregTech 超级箱/量子箱），`count` 是真实存量，`capacity` 是一共能装多少。
  - `shared`：几个方块打开的是同一个物品栏（末影箱、连起来的 JABBA 末影桶），键相同的只算一次。`dim`：在别的世界里（量子桥跨世界读到的）。`slaveOf`：抽屉管理器的从属方块连着的那个管理器。

  没有 `slots`、`usedSlots`、`attached`、`covers`。只列存着的；网络能合成的、正在合成的不算。流体不列。ME 驱动器、ME 箱子、ME 接口是普通物品栏，照普通容器列（驱动器里是存储元件本身）。没装这个 mod、或者它的版本和身体编译时对的不一样（GTNH 2.9.0 的 rv3-beta-1095）时，终端不被认出来，别的照常。

**界面上的控件**（`screen.look` 等结果里的 `controls`，没有就不带）。界面上除了格子，还有开关、数字、选项、能再打开的面板（页签）、流体格、按钮。用 ModularUI 2 做的界面（GregTech 的单方块机器、覆盖板等），服务端给玩家能改的每一样东西都留着一个有名字的处理器；这里把它们原样列出来，并照玩家的客户端那样去操作。**名字是界面自己起的**（`fluidAutoOutput`、`cover_panel_west`、`powerSwitch`……），身体不知道任何一个界面是干什么的。别的做法的界面没有这一项，只能点格子。

```jsonc
"controls":[
  {"panel":"basicmachine.fluidextractor.tier.02","key":"fluidAutoOutput:0","kind":"switch","value":false},
  {"panel":"…","key":"powerfail:0","kind":"switch","value":false,"readOnly":true},          // 只显示、不收玩家的改动
  {"panel":"…","key":"cover_panel_west","kind":"panel","open":false},                       // 能再打开的面板；打开后它的格子出现在 slots 里
  {"panel":"…","key":"auto_sync:…:3","kind":"fluid","fluid":"molten.steel","name":"Molten Steel","amount":288,"capacity":32000,"fills":false,"drains":true},
  {"panel":"…","key":"…","kind":"choice","value":"X","options":["X","Y"]},                  // 还有 number、text、button、value（只是显示）、other
  {"panel":"basicmachine.assembler.tier.02","key":"auto_sync:basicmachine.assembler.tier.02:2","kind":"circuit","value":24,"range":"0 (none) or 1-24"},
]
```

- 非虚拟流体控件带 `cursorFillableMb` 时：鼠标上一只容器原生 `IFluidContainerItem.fill(...,false)` 接受槽内当前流体的 mB；在容器和流体副本上探测，真 NBT/罐不变。0 不表示槽本身不能用，结合物品 `fluidContainer` 核对是否异液或满容器。操作仍是原来的 `screen.press`，没有额外传液方法。
- `circuit` 是 GregTech 的编程电路设置（玩家点它弹出一个小窗口选号）：`value` 是现在的号，0 是没有。`screen.set {key, value}` 给 0–24 就设成那个号，和玩家在小窗口里点一样，不用电路物品。实测：进阶组装机 24 → 5 → 0 → 24。界面另外列着的 `ghostCircuitIndex`（只读文字）是从 0 数的序号，比号小 1。

- `item` 是界面自己留着的格子，不是容器的格子（ModularUI 2 的幻影物品格）：`{kind:"item", item?:Item}`，`item` 是它显示的东西。`screen.press` 用鼠标上拿着的东西点它，和玩家点它一样：过滤格留下那件物品的一份副本；GregTech 维护仓在鼠标上拿着它要的工具时被这一下修好。默认左键；`button:1` 和 `shift` 由界面自己解释。
- `key` 可以写全（`fluidAutoOutput:0`），也可以只写冒号前的名字（不重名时）；`panel` 只在重名时需要。
- 实测：流体提取机 `screen.press {key:"fluidAutoOutput"}` 之后，它罐里的 288 mB 熔融钢几秒内进了隔壁的固化器；固化器 `screen.press {key:"cover_panel_west"}` 之后格子从 40 个变成 49 个，多出来的 9 个就是西面覆盖板里的东西。
- 这些改的是机器的设置，和玩家点那个按钮是一回事。
- **只画在 mod 客户端里的按钮**也在 `controls` 里：有的 mod 的界面是原版那种做法，按钮只存在于它的客户端，点了由客户端给服务器发它自己的消息。身体替 bot 做那个客户端的事（见下面“mod 的客户端”），所以这些按钮同样列出来、同样用 `screen.press` 按：`{"key":"equip","kind":"button","label":"Shoulder Copter Pack"}`，`label` 是鼠标移上去时它写的话（英文）。除了它们，还有匠魂模具加工台的 `stencil:<编号>`、史蒂夫的矿车（Steve's Carts）矿车装配机的 `assemble`，以及装饰盔甲界面的四个 `hideArmor:<位置>`（它们是带 `value` 的 `kind:"switch"`）（都见“mod 的客户端”）。探险背包（Adventure Backpack）的：三样背在背上的东西的界面——从手里打开的有 `equip`（背到背上），从背上打开的有 `unequip`（卸下来）。按了以后界面关上，和客户端点完就关一样；`unequip` 是这个 mod 自己隔 0.2 秒才把东西放回背包。

`world.block.orientation` 是已识别的原生朝向事实，目前抽屉为 `{front,source,placement}`：front由tile的Dir读取，不把block meta当朝向，也不写Dir绕过正常放置。

**一个方块的全部数据**（`world.block` 带 `detail:true` 或 `path`）。不按方块的种类做任何假设：凡是存着东西的方块（里面有什么、怎么设置的、正在干什么），存档时都把自己的全部状态写成一棵树，这里把那棵树原样给出来；会对扫描器“自报家门”的方块再把那几行话给出来。所以没见过的机器、没人为它写过读取代码的状态（输出仓锁定了哪种流体、机器的各种开关、覆盖板的设置……）都在这里。

```jsonc
{ …world.block 原有的字段…,
  "class":"gregtech.api.metatileentity.BaseMetaTileEntity",
  "says":[ "Output Hatch", "Stored Fluid: No Fluid", "0 L 16,000 L", "Locked to fluid.gas_gas" ],   // 它对扫描器说的话（GregTech 的机器有；别的没有就不带）
  "saved":{ "lockedFluidName":"gas_gas", "mMode":9, "mFacing":5, "Inventory":[], … },           // 它存档里的全部数据
  "savedCut":true,           // saved 里有被省略的部分（太深、列表太长、总量太大），省略处写着怎么要
  "stackDataOmitted":true    // 里面每组物品自己带的数据（那一组的 "tag"）被省略了，原位写明：见下
}
```

- `saved` 的键是方块自己起的内部名字（`mMode`、`lockedFluidName`、`gt.covers`……），值是原样的。物品在存档里是一个只在本服有意义的数字编号，这里换成了看得懂的 `{item, meta, count, name, …其余原样}`。
- 默认给到 6 层深、每个列表 40 项、一共约 4 万字符；超出的地方写着“ask for this path”。`path` 指定只看其中一部分并放宽限制（12 层、200 项、6 万字符），写法如 `gt.covers`、`Inventory[3].tag`（键名里本身带点的照写；列表用 `[n]`）。路径不存在时带 `pathNotFound:true` 并给出顶层。
- 不带 `path` 时，里面每组物品自己带的数据（它的 `tag`：工具的部件和属性、附魔、数据棒里存的东西）不给：整体数据说的是这个方块，而一箱工具光这些就有几千字符。这时 `tag` 是一句说明，回答带 `stackDataOmitted:true`。带 `path` 时不因此省略；`world.stacks` 按格子读同样的数据。比这早的大脑看到的是 tag 位置上的那句话，仍然可以按 path 要。
- 没有自己数据的方块（普通方块）只有原有字段，外加一句说明。
- 这是读，不是动；怎么操作它仍然是界面和右键那一套。

**线缆、管道、导管和电路的网络**（`world.wiring`，以及 `world.block` 里的 `wiring`）。相邻的两段只有在接上的地方才是一个网络，这是各个模组按面记录的；身体只读它，不改任何东西。能读的有：格雷科技线缆、管道与长距离流体/物品管道（`BlockLongDistancePipe` 和 `MTELongDistancePipelineBase` 端点）、EnderIO 导管（一个导管束里每种导管各算一段）、ME 线缆、OpenComputers 线缆与直接贴合的单节点组件（`Case`、`Screen`、`Keyboard`、`PowerConverter`、`Adapter`、`NetSplitter` 等；遇到 `PowerDistributor`、`Relay`、`Rack` 这类多插头隔离块会作为端点停下，直接从隔离块起步则分别走查各个接上的面）、红石电路（`Redstone circuit`：ProjectRed 红石线与逻辑门——包括同一格内的内转角和跨 ForgeMultipart 方块棱的外转角连接、原版红石粉/比较器/中继器/红石火把、ExtraUtilities 计时器，带 0..15 的 `signal:{min,max}`）、ProjectRed 集束线缆和电力线、原版漏斗与 OpenBlocks 真空漏斗（物品链路与液态经验输出）、BuildCraft 管道、物流管道、IC2 线缆、神秘时代源质管道、星系的铝线和氧气管；模组没装，或者是身体不认识的版本，就不读。

- 方块格含网络的一段或多段时（包括 `BlockLongDistancePipe`、`BlockTimer`、红石粉和中继器这类没有方块实体的方块），`world.block` 给出 `wiring:[{kind, name, joined:[面…], notes?:{面:文字}, parts?:{面:名字}, detail?, idle?}]`：`kind` 是网络的种类（只有同一种的段才会相接，如 `"GregTech cable"`、`"EnderIO item conduit"`），`joined` 是接上的面，`notes` 是关于某个连接的说明（EnderIO 导管对方块的模式、格雷科技流体管道被禁用的输入），`parts` 是这一段自己面上的设备（线缆上的 ME 终端），`detail` 是这一段自身的状态或角色（逻辑门朝向与输入输出、比较器模式、多方块屏幕尺寸、长距离管道连接状态），`idle` 表示网络现在没有给这一段供能、频道或处于锁定/禁用状态。
- `world.wiring` 给出 `{x,y,z, piece}`；方块不是身体能读的一段时 `piece:false`，所在区块没加载时只有 `{x,y,z, loaded:false}`。否则有 `networks:[…]`，方块里每一段一个（`kind` 只保留种类或名字包含它的段，其余的列在 `notTraced`），每个是 `{kind, pieces, whole, names:[{name,count}], min, max, branches, idle?, signal?, devices?, ends?, notJoined?, open?, loose?, deadEnds?, notes?, beyond?, unloaded?}`：
  - `devices`：`{x,y,z,name,note?}`，作为网络的一段走过的有源设备（ProjectRed 逻辑门、比较器、中继器、计时器、OpenComputers 组件、漏斗、长距离管道端点）。
  - `ends`：网络接到的、不属于它自己的东西：方块是 `{x,y,z,name,face,note?}`（`face`：网络从那个方块的哪个面接入），那个位置的段自己面上的设备是 `{x,y,z,name,onFace}`。
  - `notJoined`：`{a,b,side,reachedAnotherWay?,why?}`，同一种的两段相邻（`b` 在 `a` 的 `side` 面）却没接上。`reachedAnotherWay`：这次还是沿别的段走到了 `b`；没走到而且没走完整时不给。只沿着段走，所以经过设备（ME 控制器、中继器）相连的两段线路是两次走查。只有这两段自己给得出原因时才有 `why`（颜色、等级、关闭的面、堵头、只有一边接着）。
  - `open`：`{x,y,z,side,next}`，一段的某个面没有接上旁边的方块，而这一段自己说可以接。只覆盖说得出这一点的模组（格雷科技、EnderIO、ME、OpenComputers）。
  - `loose`：`{x,y,z,side,next?}`，一段的某个面设成了连接，那里却没有能接的方块：空气，或普通方块（`next`：它的名字）。只针对会保留人手设下的连接的段（格雷科技：用工具打开的管道或线缆端口，或旁边的方块被拆掉后留下的）；别的模组按旁边有什么来算连接，不会出现这种面。
  - `deadEnds`：只接着另一段、别的什么都没接的段。`branches`：接着三段或更多段的段数。
  - `whole:false`：走到 `limit` 段就停了（`beyond`：接下来本该走的段；`limit` 是整个结果里所有网络共用的额度），或者某一段有一面挨着没加载的区块（`unloaded`：这些位置，不论那一面接没接上）；那之后的端点和缺口不在结果里。
  - 每个列表最多 24 项；`<列表>NotListed` 是其余的数量。
- 比这旧的身体没有 `world.wiring`（`unknown_method`），`world.block` 里也没有 `wiring`；比这旧的大脑会忽略这个字段。

**覆盖板和流体罐**（`world.block`、`world.containers` 的每个容器、`world.machines` 的每台机器都带，没有就不带这个字段）：

```jsonc
"covers":[                       // GregTech 机器、管道各个面上的覆盖板
  {"side":"west",                // 在哪个面：down / up / north / south / west / east
   "id":"gregtech:gt.metaitem.01","meta":32380,"name":"Basic Item Holder",   // 它是哪件物品
   "screen":true,                // 蹲着右键这个面会打开它自己的界面
   "slots":9,"usedSlots":9,      // 能装东西的覆盖板（槽位扩展）才有下面这几项
   "items":[Item…], "moreKinds":0}
],
"tanks":[                        // 任何装流体的方块（机器的罐、储罐、超级缸……）里现在有什么
  {"fluid":"chlorine","name":"Chlorine","amount":67000,"capacity":4000000},
  {"amount":0,"capacity":32000}  // 空的罐只有容量
]
```

- 覆盖板里的东西**不在机器自己的格子里**：机器的 `items`/`slots` 不含它们。`world.stock` 会把它们算进去，那个存放点带 `kind:"cover"`、`cover`（覆盖板的名字）、`side`。
- 存取覆盖板里的东西和玩家一样：蹲着右键那个面，打开的是覆盖板自己的界面。`deposit`/`withdraw` 的 `container` 写成 `{x,y,z,side:"west",sneak:true}`；自己点界面用 `screen.open` 的 `side`、`sneak`。
- `tanks` 是方块自己报的（Forge 的流体接口），从各个面问一遍、同一个罐只列一次。有的机器有的罐不对外报，那就不在这里。

`world.drawers` 结果：

```jsonc
{
  "controller":{"x":-511,"y":71,"z":86},   // 给的是管理器时才有
  "drawers":120,                            // 抽屉方块数
  "slotsTotal":353, "slotsUsed":166,        // 全部格数、有货的格数（不受 below 和翻页影响）
  "slots":[
    {"x":-515,"y":70,"z":86,"slot":0,"id":"gregtech:gt.metaitem.01","meta":11054,"name":"Silver Ingot","count":4,"room":2044,
     "front":"south","hit":{"x":0.25,"y":0.75,"z":1.0}},   // 玩家点这一格时点的面和位置，可以原样交给 use 任务的 side / hit
    {"x":-516,"y":69,"z":91,"slot":0,"empty":true}        // 没指定物品的空格
  ],
  "total":54, "offset":0                    // 符合条件的格数；slots 是其中从 offset 起的一页
}
```

`below` 给了就只列“有货而且数量少于它”的格。`x,y,z,slot` 就是 `withdraw` 从抽屉取货时要找的那一格所在的方块。

`world.blocks` 结果：

```jsonc
{
  "x":-600,"y":63,"z":80,            // 范围的最小角
  "sx":32,"sy":27,"sz":32,           // 各边格数
  "palette":[{"id":"minecraft:air","meta":0}, {"id":"chisel:nucrete","meta":7}, …],   // 0 号永远是空气
  "runs":[0,1520, 1,64, 0,3, …],     // 调色板下标和连续个数交替；顺序是 x 最快，其次 z，最后 y（下标 = (y*sz + z)*sx + x）
  "unloaded":0                        // 没加载的区块里的格数；这些格在调色板里是 {"id":"?"}
}
```

PlayerView（`world.player` 的结果，也是 `chat`、`whisper` 事件里的 `speaker`）：

```jsonc
{
  "dim":0, "pos":{"x":-512.4,"y":69.0,"z":93.7}, "block":{"x":-513,"y":69,"z":93},
  "yaw":-171.2, "pitch":12.5,        // 原版的角度：yaw 0 朝南（+z），90 朝西，±180 朝北，-90 朝东；pitch 正数是低头
  "facing":"north",                  // north/south/east/west；抬头或低头超过 60 度时是 up/down
  "lookingAt":{"x":-509,"y":69,"z":90,"id":"IronChest:BlockIronChest","meta":3,"name":"Compressed Chest",
               "kind":"container","side":"west","dist":4.2},   // 准星指着的方块，48 格内；什么都没指着就没有这个字段
  "ahead":[                          // 面前 12 格内、视野中央约 100 度里的容器，最正对、最近的在前，最多 6 个
    {"x":-509,"y":69,"z":90,"id":"…","meta":3,"name":"Compressed Chest","kind":"container","dist":4.2},
    {"x":-517,"y":71,"z":85,"id":"…","meta":3,"name":"Compressed Chest","kind":"container","dist":7.9,
     "attached":[{"x":-516,"y":71,"z":85,"name":"Brass Item Pipe","kind":"item pipe"}]}
  ],
  "held":{"id":"minecraft:iron_sword","meta":0,"count":1,"name":"Iron Sword","durability":1,
          "customName":"Awakened Angon","attackDamage":6,"enchantDamage":3.75,"data":true},   // 手里拿的那一组，旁人看得到的样子；空手是 null
  "armor":[{…Item, "place":"head","armorPoints":2}],  // 身上穿的护甲，从脚往上，只列穿着的（"place"：feet/legs/chest/head）；没穿是 []
  "armorShown":[{…Item, "place":"legs"}]             // 没穿盔甲的位置上画着的装饰件；没有就不带
}
```

`kind` 是 `container`、`drawers`、`drawer_controller`、`machine`、`me_terminal`（ME 终端所在的电缆），都不是就不带。人说“这个”“我面前的”时，先看 `lookingAt`，再看 `ahead`。`held` 和 `armor` 带着物品自己的数值（有才带：`attackDamage`、`enchantDamage`、`armorPoints`、`customName`），这一组自己带数据时有 `data:true`，用带 `player` 的 `world.stacks` 读；比这早的身体两个字段都不给。`world.entity` 和 `world.entities` 的每一项对任何活物同样带 `held` 和 `armor`，只在它拿着或穿着东西时才有。装了装饰盔甲（Cosmetic Armor）这个 mod 时，玩家的护甲还写着旁人看到的和穿着的不一样的地方：`armor` 里的一件，它那个位置被隐藏（露出皮肤）时有 `hidden:true`，被一件装饰件代替画出来时有 `shownAs:{…Item}`；`armorShown` 列出没穿盔甲的位置上画着的装饰件（防护只来自 `armor`）。这些是从这个 mod 在服务器上自己的记录里读的，没有这个 mod 就不带。大脑在一句话下面给模型看 `speaker` 的位置、维度和准星指着的方块（有 `lookingAt` 时），其余的在需要时用 `world.player` 读。

`world.scan` 结果：

```jsonc
{
  "x1":100,"z1":200,"x2":115,"z2":215,      // 已规范化为 x1≤x2, z1≤z2
  "heights":[[64,64,65,…],…],               // heights[z-z1][x-x1] = 该列地表的 y；没有则 -1
  "tops":[[0,0,1,…],…],                     // 同形状，值是 palette 下标
  "palette":["minecraft:grass","minecraft:water",…],
  "liquidPalette":[1],                      // palette 里哪些下标是液体
  "stats":{"minY":63,"maxY":71,"modeY":64,"meanY":64.8,"columns":256,"unloaded":0},
  "liquidColumns":12,                       // 顶部是液体的列数
  "tileEntities":[{"x":104,"y":65,"z":207,"id":"minecraft:chest"}]   // 区域内全高度的带数据方块，最多 64 个
}
```

地表指最高的、会挡住人的方块或液体。树叶、花草、薄雪不算；树干算，所以树在高度网格里是一根尖刺。

### bot 生命周期

| 方法 | 参数 | 结果 |
|---|---|---|
| `bot.list` | – | `{bots:[{name,online,dim?,block?,task?}]}`，含已创建但离线的 |
| `bot.spawn` | `{name, dim?,x?,y?,z?, skin?:{value,signature}}` | `BotStatus`。不给坐标时用上次下线的位置，从没上过线则在出生点。服务器开了白名单时自动把它加进白名单。`skin` 必须同时有 value 和 signature。新建的 bot 是一个自己的玩家：随机的 UUID，任何登录名都对不上它（用的是删掉的 bot 的名字时，就又是那个 bot 的玩家）。名字和在这个服务器玩过的真人重名时返回 `denied`（不验正版的服务器上名字决定谁登录进来，那个人回来时会碰上一个和他同名的 bot） |
| `bot.profile` | `{bot, name?, skin?:{value,signature}\|null}` | `BotStatus`。改它的玩家名、皮肤或两样都改，它还是同一个玩家：UUID 不变，所以背包、位置、home 都还是它的。`skin:null` 是去掉皮肤，不带 `skin` 是不动；两样至少给一样。见下面“改名字、换皮肤” |
| `bot.despawn` | `{bot}` | `{}`。背包和位置存入玩家存档，任务被中断 |
| `bot.remove` | `{bot}` | `{}`。忘掉一个离线的 bot（玩家存档不删，以后同名的 bot 又是那个玩家，接着用） |
| `bot.status` | `{bot}` | `BotStatus` |
| `bot.configure` | `{bot, settings:{invulnerable?,hunger?,defends?}}` | `{settings}` |
| `bot.chat` | `{bot, message}` | `{lines, droppedLines?, cutChars?}`：排进去了几行；队列满了没排进去的行数；超过 1000 字被截掉的字数。以该玩家身份在公共聊天说话，超过 100 字自动分行（尽量在标点或空格后面断开，不把一句话从中间切开），约每秒一行；一次最多 1000 字，排队最多 20 行，超出的丢弃。每一行开头的 `/` 和空白都会被去掉，聊天内容不会被当成指令 |
| `bot.command` | `{bot, command}` | `{output:[string]}`。以该玩家身份执行指令（不带 `/`，连斜杠最多 100 字符，超出返回 `bad_request`）。`output` 是执行当下服务器回给它的消息；之后才到的走 `bot.message` 事件。指令必须以 mod 配置 `allowedCommands` 里某一项的全部单词开头，否则 `denied`。短时间内说话和指令加起来超过大约 8 条也返回 `denied`（再多会被服务器当刷屏踢掉），等几秒再试 |
| `bot.tell` | `{bot, to, message}` | `{output:[string]}`。用服务器自己的 `/tell` 私聊另一个 bot，直接交给指令系统：一条消息最多 4000 字符，保留换行，不计入聊天行的节奏。只在 bot 之间用，因为不需要哪个客户端来显示：`to` 不是另一个 bot 返回 `not_found`，那个 bot 不在游戏里返回 `offline`，`allowedCommands` 里没有 `tell` 返回 `denied`，超过 4000 返回 `too_large`。对方收到带 `isBot:true` 的 `whisper` 事件。没有这个方法的旧身体返回 `unknown_method`，大脑改发普通私聊。还没在游戏里测过 |
| `bot.look` | `{bot, x,y,z}` | `{}` |
| `bot.attend` | `{bot, player}` | `{}`。那个玩家或 bot 正在对这个 bot 说话：看得见对方时，它会看向对方 12 秒；见“看向说话的人”。名字不属于任何在线玩家不算错误 |
| `bot.snapshot` | `{bot, radius?=12}`，radius为0–31 | 只读第一人称快照，见下；不改变站位或朝向（转向说话者的 bot 会先看回原来的方向，见“看向说话的人”），不加载缺失区块 |
| `bot.drop` | `{bot, items:[ItemFilter]\|all:true}` | `{dropped:n}`，丢在面前 |
| `bot.teams` | `{bot, action?:"join"\|"status", team?}` | GTNH 三套队伍的状态查询及邀请接受（`{joined?, notes?, claims, gtnhTeam, questParty}`）：ServerUtilities（`/team`，区块领地）、GTNH Teams（`/gtnhteam`，共用售货机队伍钱包与矿脉）和 BetterQuesting 任务书队伍（`betterquesting:party_action`，共用任务进度与售货机交易解锁）。玩家也可在游戏里执行 `/aiteam` 一次完成邀请和入队 |
| `bot.probe` | `{bot, x,y,z}` | `world.block` 的内容，加 `{canDig, digTicks, toolSlot, inReach, needs, candidates:[{slot,item,harvest,strength,ticks,level?,classes?,excluded?}], shearing?, protection?}`：它现在能不能挖这个方块、用哪件工具、要多久，见下；`protection` 是服务器自己的保护不让它动这一格（见“任务”下面的“服务器自己的保护”），这时工具挖得动也一样 |

`bot.snapshot` 在同一服务端tick线程handler里读取实际眼位/视线与方块：`{version:1,bot,dim,tick,time,capturedAt,captureDurationMs?,camera:{eye:{x,y,z},look:{x,y,z},yaw,pitch},blocks:WorldBlocks}`。`eye/look`保留原始数值，`tick`是世界总tick、`time`是世界时间、`capturedAt`是服务器毫秒时间戳。`captureDurationMs`仅计算采集handler内部耗时，不含等tick、网络及响应JSON序列化。范围以眼睛所在格为中心，宽度为`2*radius+1`，高度裁在0–255；最大radius31来自world.blocks每边64格的约束。`blocks`沿用palette/runs/unloaded，保留GT扩展metadata，未知格为`?`。不包含实体、动态TE或客户端渲染结果；大脑另外把快照渲染成图，图代表采集时刻。

`bot.probe` 的 `needs` 是这个方块自己说要什么工具（Forge 的 `getHarvestTool(meta)`、`getHarvestLevel(meta)`）：`{tool?, level?, toolRequired}`。`tool` 是工具类别的名字（`pickaxe`、`axe`、`shovel`，GregTech 的 `wrench`、`cutter`……），`level` 是最低等级；方块不说类别时没有这两项，能不能挖由每件工具自己判断（原版工具按方块的材质）。`toolRequired:false` 是方块材质不要求工具，不保证掉自身或一定掉东西：掉落仍由方块和所用工具决定。读不出来时带 `unreadable:true`。
`candidates` 是空手和身上每件不能叠放的东西各自对这一格的结果：`harvest` 是游戏判定有无采掘资格（Forge 的 `canHarvestBlock`，再要求有进度），不是掉落表，也不是“必定有物品掉落”，`strength` 是每 tick 挖掉的比例（0 是一点进度都没有：这个整合包把原版的铁镐这类工具关掉了，就是这样），`ticks` 是要多久（-1 挖不动）；`level` 是这件工具对 `needs.tool` 那一类自报的等级（`getHarvestLevel(stack, 类别)`，-1 是不算这一类；**GregTech 的工具对任何类别都报自己的等级**，挖不挖得动看 `harvest`），`classes` 是它自认是哪几类工具、各几级（GregTech 的工具不报）。
`shearing` 仅在方块声明 Forge `IShearable` 时出现：`{item:"minecraft:shears", shearable:bool}`，是它的 `isShearable` 对一把原版剪刀的回答；方法出错时省略 `shearable`、带 `unreadable:true`。没有这一项不代表别的模组工具一定不能剪。查询不调用 `onSheared` 或 `getDrops`，不抽一次随机掉落冒充完整掉落表。实际剪要用 `use` 的 `left:true`、指定剪刀；自动挖掘按速度选工具，植物可能仍选空手。
实测（`tools/check-harvest.py`，测试服）：BOP 亚麻 `foliage/3` 和原版树叶都报可用剪刀；查询不改方块或背包；自动挖亚麻不回收亚麻植株，拿剪刀左键得到植株，剪树叶得到树叶。BOP 植物普通掉落有随机性，具体规则见 terrain 手册，不把某次没掉东西判为程序错误。
实测（测试服）：钢管道方块（`gregtech:gt.blockcasings2` 13）`needs` 是 `wrench` 2 级；铁镐 `classes {pickaxe:3}`、`level -1`、挖不动；没有材料数据的扳手（`/give` 出来的）`level 0`、挖不动；钢扳手 `level 3`、25 tick。石头是 `pickaxe` 0 级，铁镐 `level 3` 但 `strength 0`。

`allowedCommands` 默认：`home`、`sethome`、`delhome`、`homes`、`spawn`、`back`、`tell`、`msg`、`w`、`tpa`、`tpaccept`、`team join`、`gtnhteam accept`、`gtnhteam deny`、`gtnhteam info`、`chunks claim`、`chunks unclaim`、`chunks load`、`chunks unload`、`chunks info`。`chunks` 这几条是 ServerUtilities 的指令：每条只管 bot 脚下的那个区块，算在它所在的队伍名下；`chunks unclaim_all` 和 `chunks unload_all` 不在列表里。还没有 bot 在游戏里实际执行过。
一项可以是几个词：`team join` 只放行 `team join …`，不放行 `team leave`。`gtnhteam` 这几条是 GTNH Teams（GTNHLib）的指令：答复邀请、查看 bot 所在的队伍；邀请、退出、改名、升降职、踢人、合并、解散都不在列表里。还没有 bot 在游戏里实际执行过。`home` 任务也受这个列表约束。
在这台服务器（ServerUtilities）上实测：`sethome 名字` 回 `Home '名字' set!`；`home list` 回 `Alu: 1 / 99: 名字, …`；不存在的 home 回 `Unknown Home: '名字'!`。

对已经在线的 bot 再 `bot.spawn` 返回 `bad_request`；先看 `bot.status` 的 `online`。

**改名字、换皮肤**（`bot.profile`）。bot 是哪个玩家看 UUID，UUID 和 bot 一起存在身体的存档里（世界目录的 `aiplayer/bots.json`）；名字只是它叫什么。身体开始存 UUID 之前存下的 bot 沿用它一直用的那个，也就是它名字的离线 UUID，所以也还是同一个玩家。
- 拒绝时什么都不改：名字或皮肤不合法（`bad_request`，规则同 `bot.spawn`）；没有这个 bot（`not_found`）；名字是另一个 bot 的、是一个在线玩家的、或者有真人用这个名字在这里玩过（`denied`）。只改自己名字的大小写也算改名。
- 离线时只改下次上线要用的。在线时它下线再立刻上线、站在原地，这样游戏里的人看得到新名字和皮肤（游戏会公告“Lua (formerly known as Alu) joined the game”）。它的任务以 `interrupted` 失败（“the bot went offline: rejoining as …”）、队列被取消；之后再给它活。要的和它现在的一样（同一个名字、同一个皮肤、去掉它本来就没有的皮肤）什么都不改，也不重新上线。
- 在线时改，响应之前依次有这些事件：被中断、被取消的任务的 `task.update`；`bot.despawned {bot:<旧名字>, reason, rejoin:true}`，`rejoin` 说的是它马上回来（凡是会因为 bot 被弄下线而做点什么的，都该略过这一条）；欢迎语，作为 `bot.message`；`bot.spawned {bot:<新名字>, was:<旧名字>}`，只有名字变了才带 `was`。重新上线没成功时，响应里带 `rejoinError`（为什么），它是离线的，随后还有一条不带 `rejoin` 的 `bot.despawned`。
- 白名单按 UUID 记玩家：它有条目的话，条目里的名字换成新的。bot 的设置、它盯着的电路（`machine.circuit` 里是新名字）、身体的存档都跟着它。
- 主线程：离线时只是记账；在线时花的和 `bot.despawn` 加 `bot.spawn` 一样（玩家存档写一次、读一次）。
- 跟着 UUID 的就跟着它：原版的玩家存档（背包、盔甲、位置、经验），和别的 mod 按 UUID 记的东西，比如 ServerUtilities 的 home。有几个 mod 按名字存自己的玩家文件（GTNH 上，在 `playerdata/` 里：Baubles 的 `<名字>.baub`、Thaumcraft 的 `<名字>.thaum`、暮色森林的 `<名字>.tf`）；换了名字这些从空的开始，旧文件留在旧名字下面。
- 新旧混着跑。新大脑连旧身体会得到 `unknown_method`：这时改名只改大脑自己的设置，下一次 `bot.spawn` 用新名字建一个新玩家，旧的那个留在游戏里；皮肤只能跟着下一次 `bot.spawn` 过去（旧身体记着给过它的皮肤，不带 `skin` 的 `bot.spawn` 去不掉它）。旧大脑连新身体从不调 `bot.profile`；要是别的客户端改了它那个 bot 的名字，它用旧名字发的请求会得到 `not_found`。新身体照旧读旧身体写的存档（每个 bot 都是它名字的离线玩家）。退回旧身体会丢东西：它不认存下的 UUID，把每个 bot 都当成它现在名字的离线玩家，下一次存档还会把 UUID 丢掉，所以新身体建的、改过名的 bot 会变成另一个玩家（它的存档还在世界里，按它的 UUID 存着）。

上线时服务器和其他 mod 会给它发十来行欢迎语，这些都作为 `bot.message` 事件出现。`bot.command` 的回显除了在响应里，也会各作为一条 `bot.message` 事件发出。

`BotStatus`：

```jsonc
{
  "name":"Alu","uuid":"…","online":true,"dim":0,
  "pos":{"x":10.5,"y":64.0,"z":-3.5},"block":{"x":10,"y":64,"z":-4},
  "yaw":90.0,"pitch":0.0,"onGround":true,"sprinting":false,"inWater":false,   // sprinting：正在疾跑（平直路段自动跑，见配置 sprint）
  "canFly":true,"flying":true,   // canFly：游戏允许它开始创造模式的那种飞行（就是那个模式，或者穿戴、携带的东西给的）；flying：它正在这样飞。为 false 时不出现
  "health":20.0,"maxHealth":20.0,"food":20,"xpLevel":0,
  "effects":[{"name":"Slowness","level":2,"seconds":45}],   // 现在身上的效果（药水，以及模组加在玩家身上的）；没有时不给
  "walkSpeed":0.7,                 // 走路速度相对于没有任何影响的玩家的比例（1 就是一样快），总是给。旧一些的身体在等于 1 时不给，更旧的两项都不给
  "heldSlot":0,"held":Item|null,
  "inventory":[{"slot":0,"id":"…","meta":0,"count":1,"name":"…","durability":0.83}],  // slot 0–8 快捷栏，9–35 背包；durability 是剩余比例，仅工具有
  "armor":[Item|null ×4],
  "worn":[Worn],                   // 穿在盔甲格以外的东西，没有就不带；见下
  "aboveGround":10.04,             // 脚离下面第一个挡得住人的方块（或液面）多高；站在地上是 0；下面 256 格内什么都没有、或没加载时不带
  "motion":{"x":0.0,"y":0.18,"z":0.0},   // 上一个 tick 实际移动了多少（格/tick，一秒 20 tick）
  "freeSlots":20,
  "task":TaskInfo|null,"queue":[TaskInfo],
  "settings":{"invulnerable":true,"hunger":false,"defends":true},
  "threat":{"state":"fight","threats":[{"uuid":"…","kind":"Zombie","health":20,"maxHealth":20,"distance":3.2}],"weighing":{…},"seconds":4,"task":"t7"},   // 只在有生物冲它来时才有，见“冲着 bot 来的生物”；state 是 fight、evade、cornered，或 wary（身体还没被接管）；more?：列出的 8 个之外还有几个
  "skin":true                      // 它有皮肤：在线时，签过名的 textures 在它玩家的 profile 里，别人看到的就是这个；离线时，记着一个下次上线用。没有皮肤时不带
}
```

离线的 bot 只有 `name uuid online settings task queue`。

Worn：穿在盔甲格以外的一件东西。有的 mod 把玩家穿的东西放在自己的格子里（探险背包 mod 背上那一格：背包、直升机背包、煤喷气背包，一次一件）。

```jsonc
{"slot":"back", "id":"adventurebackpack:copterPack","meta":0,"count":1,"name":"Copter Pack",
 "tanks":[{"fluid":"fuel","name":"Fuel","amount":15806,"capacity":16000}],   // 它画给玩家看的那几个罐（屏幕角上的液位），同 world.block 的 tanks
 "data":{"wearableData":{"status":2,"fuelTank":{"FluidName":"fuel","Amount":15806},"inventory":[],"tickCounter":1}},  // 它自己存的数据（NBT），原样
 "dataCut":true}                  // data 里有截掉的部分（最多 5 层、每个列表 12 项、约 3000 字符）时才有
```

`data` 的键是那个 mod 起的名字，值原样；身体不解释（探险背包的直升机背包：`wearableData.status` 0 关、1 普通、2 悬停，是这个 mod 的代码里的意思）。

**看向说话的人**（2026 年 12 月 26 日加入；尚未在游戏里测试）。有玩家或 bot 私聊它、或在公共聊天里对它说话时，bot 会转向对方，从对方最后一句起持续 12 秒。私聊身体自己知道。公共聊天里的一句话是对谁说的只有大脑知道，规则和唤醒它的规则相同（话里有 bot 的名字或别名，或 bot 正在等这个人的回复；别的 bot 说的话也算，虽然不会唤醒谁），这时大脑调用 `bot.attend`。bot 自己说话时也会转向说话的对象，持续 5 秒：它私聊的那个 bot，它用 `tell`、`msg` 或 `w` 发消息的玩家，以及它在公共聊天里发言时最近听到的那个人（一分钟以内）。只有看得见对方时才转：同一维度、32 格以内，并且从眼睛到眼睛的直线上只有空气和透光的方块（玻璃、树叶、栅栏）。每 5 tick 重新检查一次视线，所以对方走进视野时它会转过去，离开视野时它会转开。

- **队列里没有任务时**，整个视角转向对方，谈话结束后转回原来的方向。
- **有任务在执行时**，视角留在干活需要的方向上，只有头转过去，最多偏离身体朝向 60°：注意力被分散的 bot 看起来就是这样。别的玩家看到的是头；状态里的 `yaw`、准星以及任务用视角做的一切都不变。
- `bot.look` 和 `bot.snapshot` 会先把视角放回 bot 转向说话者之前的方向，之后 5 秒内说话的人只能得到它的头。

### mod 的客户端

有的 mod 让玩家做的事有一半在客户端里：按它加的键、右键它的某些物品、点它界面上画的按钮、按住跳时它做的事。客户端算完，再给服务器发它自己的消息。bot 没有客户端，身体替它做客户端的那一半：照那个 mod 客户端的代码做，发它自己的消息，交给服务器上这个 mod 的处理代码，和真客户端发来的一样。做了什么由那个 mod 决定，身体只报看得见的变化。

做全了的是探险背包（Adventure Backpack）：

- 它的两个键：`keys.adventureBackpack.openInventory`（打开背上那件的界面；手里拿着背包时打开手里那个；它的界面开着时再按是关上）和 `keys.adventureBackpack.toggleActions`（穿着直升机背包时蹲着按是开关、不蹲按是普通和悬停之间切换；煤喷气背包蹲着按是开关；背包不蹲按是工具循环的开关、蹲着按是夜视的开关；手里拿着软管时换它接的罐）。
- 右键它的三样东西（在空中）：客户端向服务器要这件东西的界面。`screen.open {item}`、`use` 任务、`deposit`/`withdraw` 的随身包都走这条路，所以这三样从手里能打开界面，背包能当随身的包用。
- 界面上的 `equip` / `unequip` 按钮（见上面“界面上的控件”）。
- 按住跳：直升机背包开着、有油时把人往上提（它客户端里的 `elevate`，紧接在这个 mod 自己每 tick 的悬停、慢落之后）；煤喷气背包开着、有蒸汽时告诉服务器“正按着跳”，往上推的是它服务器这边的代码。按住跳是 `hold` 任务。
- 它的客户端打印的几句话（`CopterPack: Normal Mode.` 这类，配置 Chat Spam 开着时）当成 bot 收到的消息：进 `bot.message` 事件，也在 `bot.key` 的 `said` 里。

另有两个 mod 各只有一个按钮：

- 匠魂（Tinkers' Construct）：模具加工台的 `stencil:<编号>` 形状按钮（见下面 `screen.open`）。
- 史蒂夫的矿车（Steve's Carts）：矿车装配机的 `{"key":"assemble","kind":"button","label":"Assemble cart"}`（里面放着要改装的矿车时 `label` 是 `Modify cart`）。`screen.press` 做的就是界面上点那一下做的事：这个 mod 的 0 号包、不带数据，交给打开着的那台装配机。装配机有错误时不理这一下，所以身体先读它的错误，有就以 `invalid` 失败，带上装配机自己的那几句话（没有车体、模块互相不搭、产物格里还有一辆车）；已经在装配、或者按完没有开始，也是 `invalid`。开始时不查燃料：没燃料会开始了却停着不动。身体不替它放模块和燃料，也不等矿车做好。照 StevesCarts 2.3.15 的字节码写的，还没在游戏里跑过。
- EnderIO：导管束某一侧的界面（`ExternalConnectionContainer`）。导管束里每根在这一侧接着方块的导管各有 `{"key":"<kind>.mode","kind":"choice","value":…,"options":["in and out","in","out","off"]}`，会往外抽东西的导管另有 `{"key":"<kind>.redstone","kind":"choice","options":["always","with a signal","without a signal","never"]}`；`<kind>` 是 `power`、`item`、`fluid`、`redstone`、`gas`、`me` 或 `oc`。`screen.set` 发的是导管自己的消息（`PacketConnectionMode`、`PacketExtractMode`），服务器只收开着这个界面的玩家发来的。过滤器是界面里的格子；信号颜色和频道不列。还没有在游戏里跑过。
- 售货机（Vending Machine）：在机器的界面上，除了它自己留着的钱包数额（`coinAmount_<type>`）、`walletMode`（对机器人锁定为 `TEAM` 且 `readOnly:true`——机器人只用共用的队伍钱包，不设个人钱包）和弹出开关之外，还有：`search`（文本；缩小列表）、`trade`（选项：对这个玩家开放的每一笔交易，每条是 `n: 货物 for 价钱`，结尾是 `[can buy]`、`[cannot pay]` 或 `[not now: …]`；最多列 40 条，`more` 是其余的条数；用编号或整行来设）、`buy`（按钮），买过之后还有 `lastBuy`（文本，只读：成没成）。`buy` 把点一下交易时客户端发的请求（`NetTradeRequestSync`）交给机器，只对开着界面的那台机器、并且这个玩家是它的使用者时才发，而且只在交易开放、付得起时才发；机器要过一两个 tick 才处理，所以 `lastBuy` 要在之后的 `screen.look` 里看。货物掉进机器的输出格。把硬币放进机器的输入格就进了队伍钱包。还没有在游戏里跑过。

装饰盔甲（Cosmetic Armor Reworked，`cosmeticarmorreworked`）有一个键和四个开关：

- 它的键 `cos.key.openCosArmorInventory`（Open Cosmetic Armor Inventory；它画在背包界面上的那个按钮做的是同一件事）：客户端发 `PacketOpenCosArmorInventory`，服务器打开装饰盔甲界面（`ContainerCosArmor`），`bot.key` 在 `screen` 里给出。这个界面开着时再按是关上。界面的格子：2×2 合成格和它的产物（0–4）、穿着的盔甲（5–8，从头到脚）、四个装饰格（9–12，从头到脚）、背包（13–48）。放在装饰格里的那件画在玩家身上，代替那个位置穿着的盔甲，不提供任何防护。
- 装饰格旁边的四个切换按钮：`{"key":"hideArmor:head","kind":"switch","value":false}`，`chest`、`legs`、`feet` 同样。`value:true` 是这个 mod 在那个位置不画盔甲、露出皮肤，不管穿着什么、装饰格里放着什么。`screen.press` 像点那一下一样翻转它（`PacketSetSkinArmor`，带格子号和新状态，交给这个 mod 的处理器，由它记到发送者自己的记录里）；`screen.set` 给 true/false，只在状态不同时才按。`value` 每次都从这个 mod 的记录里读，按了而 mod 没有接受就以 `invalid` 失败。这个 mod 在玩家的下一 tick 告诉所有客户端，状态存在世界的 `playerdata/<uuid>.cosarmor` 里。
- 别人于是看到什么，在 `world.player`、`world.entity`、`world.entities` 里（`hidden`、`shownAs`、`armorShown`，见 `world.player`）。

这个 mod 用的是它自己的频道，身体做的就是那个频道在服务器上的处理器对客户端来的包做的事：包从客户端写的字节里读出它的字段，然后以 bot 为发送者调用它自己的服务器端处理。照 CosmeticArmorReworked 1.0.7-GTNH 的源码写的，还没在游戏里跑过。

还有任务书（BetterQuesting）：它的界面整个只在客户端里画，按钮发的消息见下面“任务书的按钮”。

**游戏自己的界面**：游戏自己有六个界面，玩家在上面要输入或选择格子以外的东西，由客户端发游戏自己的包。身体照那个客户端做（`VanillaClient`），把它们列在打开的界面的 `controls` 里，用 `screen.press` 和 `screen.set` 操作：

| 界面 | 控件 | 发什么、什么时候发 |
|---|---|---|
| 铁砧（`ContainerRepair`） | `name`（文字，最多 30 个字符）、`cost` 和 `yourLevels`（只显示） | 设 `name` 时发 `MC\|ItemName`；第一格里换了一组东西时也发（客户端会把那件东西的名字填进文字框并马上告诉服务器；什么都不说的话，服务器会把物品已有的名字去掉） |
| 附魔台（`ContainerEnchantment`） | `enchant1`–`enchant3`（按钮，标着各要多少级）、`yourLevels` | 按下时发 `C11PacketEnchantItem`；那一项没有东西可附或等级不够是 `invalid` |
| 信标（`ContainerBeacon`） | `levels`（只显示）、`primary` 和 `secondary`（选项，是金字塔层数允许的那些；第二个是 `none`、生命恢复，或第一个效果再来一次，写作“… II”）、`confirm`（按钮） | 按 `confirm` 之前什么都不发；按下时发带这两个效果的 `MC\|Beacon`，从付费格里拿走一个，界面像客户端那样关掉。没选第一个效果或付费格是空的为 `invalid` |
| 村民（`ContainerMerchant`，用 `screen.open {entity}` 打开） | `trade`（选项：每一项交易写作 `n: 它要的 → 它给的`，用完了的带 `(locked)`） | 设 `trade`（给交易的编号或那一行）时发 `MC\|TrSel`；结果格随后按两个输入格里的东西显示这项交易 |
| 告示牌编辑界面（`SignEditor`，`drawn`） | `line1`–`line4`（文字，每行最多 15 个字符） | 界面关掉时发带四行字的 `C12PacketUpdateSign`。服务器只在告示牌放下的那一刻、只对放它的玩家打开一次这个界面：`screen.open` 把告示牌作为 `item`、连同要放它的方块一起给，界面就留着；用别的办法放下的告示牌，编辑界面会被空着关掉 |
| 书与笔（`BookEditor`，`drawn`，对着空中用这本书打开） | `page1`…`pageN` 和最后一页后面的一个空页（文字，每页最多 256 个字符，最多 50 页）、`title`（文字，最多 16 个字符）、`sign`（按钮） | 改过页的话，界面关掉时发带全部页的 `MC\|BEdit`；`sign` 发带各页和标题的 `MC\|BSign`，书变成成书，界面关掉 |

两个 `drawn` 界面在服务器上没有容器：身体像客户端一样把设进去的东西留着，直到界面关掉；任务开始或打开别的界面时身体会把它关掉，和任何开着没关的界面一样（见下）。文字只收游戏的文字框收的字符（没有格式符号和控制字符）；太长的值是 `bad_request`，什么都不发。

**只在客户端里画的界面**：有的界面服务器上根本没有（不是容器，没有格子），客户端自己画、自己处理点击，点了再给服务器发 mod 自己的消息。身体不替 bot 画这种界面，所以它打不开；它的按钮做的事由专门的方法做。现在有的只有任务书：

```jsonc
{"screen":"the quest book (BetterQuesting)", "item":{"id":"questbook:ItemQuestBook"},   // 客户端里右键它打开
 "key":"key.betterquesting.quests", "keyName":"Open Quests",                            // 客户端里按它打开
 "instead":["quest.submit","quest.check","quest.choose","quest.claim"]}                  // 做它的按钮做的事的方法
```

- `bot.keys` 的 `clientOnly` 列出有键的；`bot.key` 按这个键是 `bad_request`，消息说它只在客户端里打开什么、用哪些方法。
- `screen.open {item}` 拿着这件东西右键以后没有界面时，结果是 `{open:false, clientOnly:{screen, instead, text}}`：这个界面不会出现，不用再等。

| 方法 | 参数 | 结果 |
|---|---|---|
| `bot.keys` | – | `{keys:[{key, name, category}], clientOnly?}`：身体按得了的键。`key` 是游戏自己给这个键起的名字，`name`、`category` 是游戏“控制”设置里它的名字和分组（英文）。`clientOnly` 是客户端里有、却只打开一个服务器上没有的界面的键（见下面“只在客户端里画的界面”），按不了 |
| `bot.key` | `{bot, key, sneak?=false}` | 像玩家那样按一下这个键；`sneak` 是按着 Shift 按。结果 `{key, screen?, changed?, said?}`：`screen` 是按完以后开着的界面（同 `screen.look`；按之前开着、按完关了的，是 `{open:false}`），`changed` 是穿着的东西自己存的数据里变了的值 `[{slot, key, was?, now?}]`（`key` 是 `data` 里的路径，空串是那件东西本身换了；最多 30 个），`said` 是这一下让游戏对它说的话。什么都没变时只有 `key`。只在没有任务在跑时可用（否则 `busy`：一个键可能打开界面）；没有这个键是 `bad_request`，消息里列出有哪些 |

实测（测试服）：直升机背包 16 个柴油单元灌满 16000 mB；蹲着按 toggleActions `status` 0 → 1、说 `CopterPack: Normal Mode.`，再按（不蹲）1 → 2、`Hover Mode.`；悬停时 `hold {jump:true, y:104}` 56 tick 从 y 94 升到 104.04 并停在那里；`hold {toward}` 向西 29 格（最快 0.7 格/tick），松手后又滑了 7.7 格；`hold {sneak:true, y:86}` 61 tick 落地；蹲着按 toggleActions 关机。按住跳时不做客户端的那一半（把身体里的 `elevate` 去掉），同样的 `hold {jump:true}` 100 tick 一格也没升。

**地图路径点（Share Where I am）**：JourneyMap 路径点的 Share 按钮、分享或指出一个位置的那几个键，背后是这个 mod。它的客户端把路径点发给服务器，服务器转给每个客户端，客户端在聊天里打印出来（`[JourneyMap] <玩家> shared a waypoint:`，然后是名字、坐标和 `[Save]` `[Edit]` `[Toggle]`，再是灰色的一行备注），玩家点了就存进他的地图。bot 分享时发的是同一条消息；玩家发来的在进来的路上被读到，作为 `waypoint` 事件报出来。有没有人存了路径点看不出来；玩家自己的路径点在他分享之前读不到。这个 mod 只按名字去找：没有它时 `waypoint.share` 是 `not_found`，也不会有 `waypoint` 事件。

| 方法 | 参数 | 结果 |
|---|---|---|
| `waypoint.share` | `{bot, name, x,y,z, dim?, color?=0xFFFFFF, note?}` | `{name, x,y,z, dim, note?}`：发出去的内容。以这个 bot 的身份把这个位置分享给所有在线玩家。`dim` 默认是 bot 所在的维度；`name` 截到 64 个字符、`note` 截到 200 个，都压成一行、去掉格式码；`y` 不在 0–255 或 `name` 为空是 `bad_request` |
| `plan.share` | `{bot, name, data}` | `{name, chars}`：发出去的内容。以这个 bot 的身份把一份产线规划分享给所有在线玩家，走的是 Not Enough Items 的聊天物品链接，和客户端 mod GTNH Planner 的 Share in chat 一样：装了 planner 的客户端打印 `<bot> shared the plan [name]`，点一下就打开这份规划；其他客户端看到的是 NEI 自己的链接，指向一张以规划命名的纸。`data` 是 planner 自己的规划文本（它的存档，gzip 后 base64），原样转交，不读；`name` 截到 64 个字符并压成一行。这个服务器的 NEI 不能链接 payload 时是 `not_found`，`data` 超过 28000 个字符是 `too_large`，`name` 或 `data` 为空是 `bad_request`。有没有人打开，看不出来。之前的身体回 `unknown_method`。还没在游戏里测过 |

还没有在游戏里实测：照 Share Where I am 2.1.11 和 JourneyMap 5.2.24 的源码写的。

**设置**：`defends`（默认开）：bot 自己处理冲它来的生物，见“冲着 bot 来的生物”。`invulnerable`（默认开）不受伤害，怪物也不把它当目标（关着时，创造模式下的机器人仍然不受伤害，和该模式下的任何玩家一样）；`hunger`（默认关）关着时饱食度不下降。
进食用 `use` 任务（把食物拿在手里右键）；打开 `hunger` 后没人让它吃它就会饿死。

**死亡**：和玩家一样。发 `bot.death`，当前任务以 `interrupted` 失败、队列清空；约 1.5 秒后自动重生（发带 `respawn` 的 `bot.spawned`），位置和掉落物按服务器规则。死亡到重生之间 `bot.status` 的 `health` 是 0。

**冲着 bot 来的生物**（2026 年 12 月 26 日加入；尚未在游戏里测试）。会受伤的 bot 会自己处理冲它来的生物，排在任务之前。“冲它来”是指：游戏里那个生物的目标是这个 bot 并且它够得着 bot，或者它在最近 10 秒内伤到过 bot，或者它是一只在 7 格内正在膨胀的苦力怕。只算 24 格以内的生物。会射或会扔的（`IRangedAttackMob`、烈焰人、手里拿弓的）在 16 格以内并且看得见 bot 时算够得着。其他生物必须在 8 格以内、或者最近 3 秒内朝 bot 移动过，并且游戏自己给这个生物做的寻路（每秒看一次）能找到一条通到 bot 的路（蜘蛛也一样；末影人和不按普通生物方式走路的视为有路）：站在远处不动的、掉在坑里的、隔着墙又绕不过来的，不去管它。2.5 格以内的一律算。只是在附近不算，玩家从来不算。

反射不会占着用不上的身体：bot 既够不着又躲不开的生物，以及占了身体 10 秒却没打中一下、也没走出 2 格的情况，那些生物会被放过 10 秒（除非有一个来到 2.5 格以内），任务照常运行。怪物不会把 `invulnerable` 的 bot 当目标，所以对这样的 bot，这套东西只在 `attack` 任务里运行。bot 的 `defends` 设置（默认开；新 bot 取服务器的 `defaultDefends`）可以关掉自动的那部分。反射正在做什么在 `bot.status` 的 `threat` 里。

- **掂量。**每 5 tick 身体算一次：bot 用身上最好的武器杀掉它们全部要多久（每 10 tick 算一次完整的命中；对方每点护甲减 4%），以及它们杀掉 bot 要多久（每个生物的攻击伤害按世界难度换算、减去 bot 的护甲，每 20 tick 一下；弓箭手每 40 tick）。一个生物实际打掉过 bot 多少，就用那个数代替估计。苦力怕在 30 tick 的引信内能被杀掉就算无害，否则算一次爆炸。生物不报伤害又还没打中过时按 4 算，并用 `theirHitsGuessed` 说明。`margin` 是第二个时间除以第一个。
- **打**：margin 在 1.5 以上时开打，降到 1.0 才停：把武器拿到手里，走过去（几格空地直接走，否则按规划的路线），每当游戏会算这一下时用普通的攻击包打。
- **撤**：其余情况，以及生命值 8 或更低时不管 margin（直到回到 14）：找一条离它们全部 24 格远的路，不挖也不垫方块，能绕就离它们 4 格以上。
- **被逼到角落**：没有这样的路，或者试了 3 秒最近的那个仍在 6 格内而且没有变远时，bot 不管 margin 打 5 秒，然后再找出路。
- 一个姿态至少保持 1 秒。最后一个走掉或死掉 1 秒后结束。
- **任务。**这期间 bot 的任务不运行。正在跑的任务放下手里占着的东西，回到队列最前面，之后按它的参数从头开始（`resumed`，和 bot 掉线回来一样）。`attack` 和 `home` 任务这期间照常运行；带 `ignoreThreats:true` 的任务则会让自动反射在它运行期间让出身体（若先前已发出威胁状态则发 `clear`，任务结束后立即重新扫描）。

**被踢或被顶号**：变为离线并保持离线（发 `bot.despawned`，`reason` 是踢人理由），需要再次 `bot.spawn`。

**服务器重启**：重启前在线的 bot 在服务器启动约 2 秒后自动上线，没做完的任务从头重新开始。
区域任务因此只是接着做；但 `withdraw` 会再取一份，`haul` 重启时拿在手上的那一趟货会留在 bot 身上不再送达。

### 物品、配方、库存（只读）

配方数据都在服务器上：合成台配方、GregTech 各机器的配方、熔炉配方。服务器启动后约 20 秒建好索引，在那之前这几个方法返回 `busy`，过几秒再试。
物品名是服务器上的英文显示名（例如 `Electric Motor (LV)`、`Copter Pack`）。

| 方法 | 参数 | 结果 |
|---|---|---|
| `item.search` | `{query, limit?=12(≤40)}` | `{items:[{id,meta,name, recipes:{crafting,machine,smelting}, ores?:[矿辞名]}]}`。名字或 id 里包含 query 的每个词，最像的排前面 |
| `recipe.find` | `{id, meta?=0, bot?, crafting?=4, machines?=8, machine?}` | 这个物品怎么做，见下。`machine` 给了就只列名字里含它的机器的配方 |
| `world.machines` | `{radius?=32(≤64), name?, limit?=30(≤60)}` + 中心 | 附近的 GregTech 加工机器（单方块的，和多方块机器的主机），由近到远：`{machines:[{x,y,z,name,id,meta,recipes,tier,inputSlots,outputSlots,active,progress?,maxProgress?,storedEU,inputVoltage,steam?,storedSteam?,powerfail?,ventBlocked?,ventSide?,switchedOff?,shutdownReason?,autoOutput?,dist}], total}`。单方块蒸汽机器带 `steam:true` 和 `storedSteam`（mB）；单方块因缺电/缺蒸汽卡顿或多方块因 `power_loss` 自停时带 `powerfail:true`；单方块蒸汽机器排气口被堵时带 `ventBlocked:true`（及 `ventSide`）；多方块自停时 `shutdownReason` 给出机器界面上的英文原因（如 `"Shut down due to power loss."`）。`autoOutput` 是单方块机器界面上的自动输出开着时（两个开关都关着不带）：`{items, fluids, side?, to?:{x,y,z,name}, outputFaceIsFront?}`，开着的那几样做出来就从输出面 `side` 推给挨着的 `to`，不留在产物格；`outputFaceIsFront` 时输出面就是它的正面，什么都推不出去。`recipes` 是它跑哪种配方，`recipeKey` 是这种配方在配方册里的页（`handlers.json` 的 `key`），`circuit` 是它现在设的编程电路（没设不带）（和 `recipe.find` 里的 `machine` 同名，如 `Lathe`）；`id`+`meta` 是这台机器作为物品时的那一对，和配方册 `handlers.json` 里每个配方页的 `machines` 可以直接比对；电力机器 `storedEU` 为 0 就是没电；`name` 给了就只列名字或 `recipes` 里含它的 |
| `recipe.overclock` | `{eut,ticks,recipeKey,machine?:{x,y,z},tier?,bot?,dim?}`（machine/tier 二选一） | 只读安装 GT 的 NEI 超频预测，见下 |
| `world.stock` | `{items:[{id,meta?} \| {ore}], radius?=32(≤64), areas?}` + 中心 | 这些东西存在哪：`{items:[{id,meta?\|ore, total, places:[{x,y,z,container,kind?,cover?,side?,network?,through?,shared?,readBy?,dim?,moreNetworks?,count,items?}], morePlaces?}], containersLookedInto}`。查的是半径内已加载区块里的所有箱子、抽屉（真实数量）和其他带物品栏的方块，以及亮着的 ME 终端后面的网络（记在离中心最近的那个终端上：`kind:"me_terminal"`，`side` 是终端在哪个面，`network` 同 `world.containers`；`count` 只算网络自己的存储，存储总线对着的箱子、抽屉、桶和经接口读到的网络各是各的存放点，见上“几处算一处”；`containersLookedInto` 里一个网络算一个）；每样最多列 6 处普通的，数量多的在前，另加别的答案也可能报的全部（`me:`、`shared`、带 `readBy` 的、范围之外的），它们不会折进 `morePlaces`。几次查询要合起来时，每次都带同一份 `areas`（合起来盖住的盒子 `{x1,y1,z1,x2,y2,z2}` 列表）：在其中一块里、却不在这次范围里的方块留给把它放在范围里的那一次；合起来时每个键留第一个，重复的个数从 `total` 里减掉。按矿辞名或不带 meta 查时，每处带 `items`：具体是哪几种（id、meta、名字、数量），可以直接拿去 `withdraw` |
| `order.offers` | `{dim?,x,y,z, side?, match?, offset?=0, limit?=40(≤100)}` | 一个网络在它接单的地方能给什么：`{kind, total, offers:[{…Item, count, craftable}], more?, arrives}`；见下文“向网络下单”。那里没有接单的东西，或者眼下读不了：`not_found` |
| `order.status` | `{dim?,x,y,z, side?}` | 那个网络正在做什么：`{kind, tracked, note?, cpus?, arrives}`；见下文“向网络下单” |

新增 `recipe.tradeRules {id,meta?=0}`：从安装的售货机 `TradeDatabase` 只读匹配商品的原生静态规则，返回 `{source,scope,trades:[{group,cooldownSeconds,maxTrades,products,inputs,nonConsumedItems,currency,requirements}],unavailable?}`。冷却是现实秒，maxTrades=-1表示无总次数限制；币值是原生货币单位，不一定是高面额硬币个数。requirements中BQ条件另带精确字符串questId。它不查询当前玩家资格、钱包、剩余额度或当前冷却，也不执行交易。大脑把该handler的NEI other解释为商品，find_recipes给`uses`时的机器/catalyst用途独立放在data.performedBy，原料用途筛选/分页不变。

`recipe.overclock`：保留 `{baseEut,baseTicks}`，成功另带 `{eut,ticks,overclocks,scope,source,machine?}`，不能算时带 `unavailable`，不回猜测数值。`machine` 使用已加载 GT 基础电力机器自身的 standard `EUOverclockDescriber`；`recipeKey` 必须与机器配方页相符。`tier` 是显式选用的标准电力单机 1A 模型，不代表任意该等级机器。调用安装的 `EUOverclockDescriber.createCalculator / OverclockCalculator`（与 NEI 路径相同），不改机器。只接受确知不读取配方特殊元数据的标准 describer；特殊 describer、多方块的炉温/并行/电流/速度能耗倍率/超频模式未知时不计算。预测不保证配方实际能运行。`world.machines` 的单机正运行时可另带 `currentEUt`（机器自己的 mEUt）；`maxProgress` 是该轮实际 ticks。

`recipe.find` 的结果：

```jsonc
{
  "item":{"id":"adventurebackpack:backpackComponent","meta":6,"name":"Copter Blades"},
  "crafting":[{
    "index":0,              // craft 任务的 recipe 参数
    "gives":1,              // 做一次出几个
    "grid":"3x3",           // "2x2" 的不需要工作台
    "ingredients":[
      {"count":4,"name":"Shaft (Refined Iron)","id":"IC2:itemRecipePart","meta":12,"have":0},
      {"count":3,"name":"Steel Screw (any screwSteel)","ore":"screwSteel","example":{"id":"gregtech:gt.metaitem.01","meta":27305},"have":0},
      {"count":1,"name":"Single Use Screwdriver (any craftingToolScrewdriver)","ore":"craftingToolScrewdriver","example":{…},"alternatives":6,"tool":true,"have":0}
    ]
  }],
  "machines":[{
    "machine":"Lathe","tier":"LV","eut":16,"seconds":2.5,
    "inputs":[{"id":"…","meta":0,"name":"Steel Bolt","count":1}],     // notConsumed:true 的要放在机器里但不消耗（编程电路、模具）
    "fluidInputs":[{"name":"Molten Steel","mb":18}],
    "outputs":[{"id":"…","meta":0,"name":"Steel Screw","count":1}],
    "fluidOutputs":[…]
  }],
  "machineRecipeCounts":{"Lathe":1,"Fluid Solidifier":3},   // 每种机器有几条配方；默认每种机器最多列 2 条
  "smeltedFrom":[{"id":"…","meta":0,"name":"…","count":1}],
  "total":{"crafting":1,"machines":4,"smelting":0}
}
```

- `ingredients` 里一项要么是一种确定的物品（`id`、`meta`；没有 `meta` 表示任何变体都行），要么是一个矿辞名（`ore`，任何登记在这个名字下的物品都行，`example` 是其中一种）。
- `tool:true` 是矿辞登记的合成工具提示，不保证不消耗或耐久够用。`containerItem:true`（给了 bot 且身上匹配物声明有合成返还时）表示可能返还东西；可能是磨损工具、不同物品（满桶变空桶），也可能耗尽消失。不会为查询调用真正消耗/返还物品的钩子。
- `have` 是给了 `bot` 时它身上现有的数量。
- 有些 mod 自己的配方类型读不出原料，标 `unreadable:true`；这种配方 `craft` 做不了。
- `tier` 是按 `eut` 算出的最低机器等级。

多方块机器在 `world.machines` 里是它的主机，字段不同：

```jsonc
{
  "x":-569,"y":69,"z":41, "name":"Electric Blast Furnace", "id":"gregtech:gt.blockmachines","meta":1000,
  "kind":"multiblock",
  "formed":true,                      // 结构完整。false 时下面的总线和仓都是空的，用不了
  "recipes":"Blast Furnace", "recipeKey":"gt.recipe.blastfurnace",
  "inputVoltage":1024, "tier":"EV",   // 能源仓合计能给的电压和对应的等级；配方的 eut 不能超过它
  "heat":3801,                        // 只有高炉一类有：线圈给的炉温，配方的 special 不能超过它
  "active":false, "progress":40, "maxProgress":200, "switchedOff":true, "powerfail":true,
  "shutdownReason":"Shut down due to power loss.",
  "idleReason":"Shut down due to power loss.", // 没在干活时，机器自己界面上说的原因（英文）；自停原因、结构不完整、有维护问题也写在这里
  "inputBuses":[ {"x":-568,"y":69,"z":41,"name":"Input Bus (LV)","kind":"input bus","slots":4,"usedSlots":4,"circuit":2,
                  "attached":[{"x":-568,"y":69,"z":42,"name":"Hopper","kind":"hopper"}]} ],
  "outputBuses":[ {"x":-570,"y":69,"z":41,"name":"Output Bus (LV)","kind":"output bus","slots":4,"usedSlots":0,
                   "passesTo":[{"x":-570,"y":69,"z":42,"name":"Chest"}]} ],   // 输出总线不留东西时，东西会到这些箱子里
  "inputHatches":[ {"x":-570,"y":69,"z":40,"name":"Input Hatch (LV)","kind":"input hatch","capacity":16000,
                    "fluid":"argon","fluidName":"Argon","amount":16000} ],
  "outputHatches":[ … ],
  "dist":12.4
}
```

- 总线和仓也是容器：`deposit` / `withdraw` 可以直接对着它们的位置用，和对着箱子一样走它自己的界面。
- `attached` 说明这个口有漏斗或管道在自动喂料、抽料：输入总线可能一直是满的，输出总线里的东西可能留不住。

### 向网络下单

有些网络会按要求制作或送来东西。每一种是同一套步骤的一个实现（`act/OrderDesk`）：读它能给什么、拿它的报价、开始下单。某一种做不了的步骤，它的回答里会说明。`kind` 说的是哪一种：

| `kind` | 接单的地方 | 报价 | 送到哪（`arrives.where`） | 能看到的订单 | 可选项 |
|---|---|---|---|---|---|
| `me_terminal` | Applied Energistics 2 的终端部件（普通、合成、样板）；一个方块上有几个时用 `side` 选 | 从库存取什么、途中做什么、缺什么；字节数；CPU | `network`：网络自己的存储 | 每个合成 CPU | `cpu`：CPU 的名字 |
| `logistics_request_pipe` | Logistics Pipes 的请求物流管道（含 Mk2） | 用什么、缺什么 | `inventory`（`into`：贴着管道的容器）或 `ground` | 没有 | 没有 |
| `logistics_request_table` | Logistics Pipes 的请求台 | 用什么、缺什么 | `table`：它自己的格子 | 没有 | 没有 |

- `order.offers` 和 `order.status` 什么都不打开，也不改动任何东西。`offers` 先列能做的，再按库存多少；`count` 是库存（可以超过 2³¹），`craftable` 是网络能不能再做。ME 网络还会列出它的流体，每条是 `{fluid, name, count, craftable}`，`fluid` 是注册名，`count` 以 mB 计；`order` 任务用 `fluid` 代替 `item`，`count` 以 mB 计。`match` 只留显示名或 id 含它的条目。
- `order.status`：看不到订单的那种网络是 `tracked:false` 加一条 `note`。`me_terminal` 给 `cpus:[{name, busy, storage, coProcessors, making?, remaining?, of?, suspended?, by?}]`。
- `order` 任务做的就是玩家在那个方块前做的事：打开它（普通请求管道只对机器人带着的扳手打开；模组在这一步问它的安全站），指明物品，给出数量，读报价，开始。Logistics Pipes 的服务端不检查请求是不是来自站在管道前的玩家，所以由身体来检查。ME 的报价只在它的界面开着时存在，而且要算若干 tick，所以报价和开始是同一趟；`quoteOnly:true` 到报价为止。
- 结果（任务失败或取消时也有）：`{desk:{kind,x,y,z,side?}, item?, inStock?, quote?:{uses, crafts?, missing, bytes?, error?, cpus?:[{name,busy,storage,coProcessors,canTake}]}, placed, cpu?, arrives}`。报价里流体写成 `{fluid, name, count}`（mB），既不是物品也不是流体的东西（源质）写成 `{name, count, notAnItem:true}`。
- 任务的错误码：`missing_ingredients`（网络缺东西：`quote.missing`；Logistics Pipes 里没接上网络的管道也是这个样子）、`not_craftable` / `not_offered`（网络没有办法做它）、`no_cpu`、`not_started`（报价之后库存或 CPU 变了）、`no_power`、`no_tool`（普通请求管道没有扳手）、`timeout`（报价算了一分钟以上）、`denied`、`out_of_reach`、`invalid`。
- `cancel_order` 任务在那种网络允许玩家撤单的地方撤单。`me_terminal`：在合成状态界面停掉 `cpu` 指名的那个合成 CPU 的作业；结果 `{desk, cpu, cancelled, was?, remaining?}`；作业已经做出来的东西留在网络里。Logistics Pipes 的单撤不了：`invalid`。
- 这个任务不做的：等货、取货、订源质、通过 Logistics Pipes 订流体、Project Red 的请求管道。
- 旧的身体既没有这两个方法（`unknown_method`），也没有这个任务（`bad_request`：未知任务类型）。

### 界面（通用）

玩家用任何带界面的东西都是同一套动作：打开、看格子、点、关。存取、加工、合成这些任务是走某一类界面的现成办法；下面四个方法是它们底下那层，给没有现成任务的界面用。它们不认界面是哪个 mod 的，点了会怎样由界面自己决定。只在 bot 没有任务在跑时可用（否则 `busy`）。

| 方法 | 参数 | 结果 |
|---|---|---|
| `screen.open` | `{bot, x?,y?,z?, entity?:{uuid,dim}, item?:{id,meta?}, side?, hit?:{x,y,z}, sneak?=false, walkMs?, waitMs?, failIfBusy?=false}`（位置、实体、物品至少给一个；物品可以和前两个之一一起给） | 给了 `entity`：右键那个实体（手里拿着 `item`，不给就是空手），返回打开的界面（村民的交易）；用的是和 `use` 任务一样的 `C02PacketUseEntity`，够得着的距离按生存客户端算，实体没加载或已死是 `not_found`，`dim` 不是 bot 所在的维度是 `wrong_dimension`；不能同时给 `x/y/z`、`side`、`hit`。更早的身体不认识 `entity`：因为缺位置而回 `bad_request`，给了 `item` 时则是对着空中用那件物品。其余情况：右键打开方块的界面，或把身上那件东西拿到手里右键打开它的界面（那件东西的界面只在客户端里画时，结果带 `clientOnly`，见“只在客户端里画的界面”）。对够不着或看不见的方块或实体给 `walkMs > 0`（每片最多 8 秒；大脑按 4 秒一片最多走 90 秒，40 tick / 2 秒不再续问就停下）时，空闲的身体会不挖方块、不垫脚地走到够得着且看得见的位置（给了 `side` 时走到那个面的前方），`walkMs` 到时仍在路上返回 `{open:false, walking:{x,y,z}}`，没有路线则以 `unreachable` / `stuck` 失败；不给 `walkMs` 时够不着直接回 `out_of_reach`。对方块坐标（`x/y/z`），别人占着且 `failIfBusy:true`（或未给 `waitMs`/为 0）时在动身前就以 `block_busy` 失败；走到跟前后，`waitMs > 0` 最多等 `waitMs` 毫秒轮到自己，未轮到返回 `{open:false, waiting:AwaitedTurn}`。若该方块之前有机器人的批次占位已超时，打开结果带 `lapsed:{bot, ticks}`。`side`（点哪个面）、`hit`（点面上的哪一点，各 0–1）、`sneak`（蹲着点）和 `use` 任务的同名参数一个意思：有的方块点不同的面、蹲不蹲，打开的界面不一样（蹲着右键机器上有覆盖板的那个面，打开的是覆盖板的界面）。拿着东西右键时，有些 mod 的物品是在客户端里才去要界面的，身体照它的客户端做（见“mod 的客户端”）。结果同 `screen.look`。被拒绝是 `denied`（消息里写着是什么：服务器的出生点保护连范围一起写，领地这类别的 mod 只说被拒绝了），身上没有那件东西是 `no_material` |
| `screen.look` | `{bot}` | `{open, screen?, slotCount?, slots?:[Slot…], cursor?:Item, drawn?}`。`drawn:true` 是只由游戏客户端自己画的界面（见“游戏自己的界面”）：有 `controls`，没有格子。有的界面点开后过一小会儿才出现，那时 `open:false`，稍后再看 |
| `screen.click` | `{bot, slot, button?=0, shift?=false}` | 点一个格子：`button` 0 左键、1 右键，`shift` 是按着 Shift 点。和游戏自己的界面发的点击完全一样。结果是点完之后的 `screen.look` |
| `screen.press` | `{bot, key, panel?, button?=0, shift?=false}` | 按一下界面上格子以外的东西（见下面“界面上的控件”）：开关翻过来；面板打开（已经开着就关上）；按钮做它的事；流体格照鼠标上拿着的容器装或倒（`button` 0 左键、1 右键）。结果同 `screen.look`。界面没有这个控件、或者它只是显示用的，照实拒绝 |
| `screen.set` | `{bot, key, panel?, value, typed?}` | 把一个开关、数字、文字或选项设成 `value`。`typed` 是这个值原样写出来的样子（`value` 变成数字后看不出原样时才给），游戏自己的文字框用它而不用 `value`（告示牌上的一行 `007` 不是数字 7）；更早的身体不理会它。只读的控件 `denied`。只画在 mod 客户端里的开关（见“mod 的客户端”）不在 `value` 上时就按一下 |
| `screen.close` | `{bot}` | 关掉；鼠标上还拿着的东西放回背包（放不下的掉在脚边）。返回 `{open:false, cursor?}`，`cursor` 是原来在鼠标上的那件东西 `{id,meta,name,count,dropped?}`，`dropped` 是没放下的个数；关掉的是客户端自己画的界面时，还带关掉它做成了什么：`sign:{x,y,z,text?:[4 行]}`（从告示牌上读回的），或 `book:{written, pages?, notHeld?}` |

**开着没关的界面**，在 bot 开始做一件玩家得先关掉界面才能做的事时会自己关上。身体关它的方式和 `screen.close` 完全一样（告示牌的字、书的各页写下去，鼠标上的东西回背包或掉在脚边），关掉了什么跟着引起它的那件事一起说，写成 `closedScreen:{screen, cursor?:{id,meta,name,count,dropped?}, sign?, book?}`：
- 任务开始时（除了 `wait`：玩家开着界面也能等）：在任务信息的 `closedScreen` 里。任务在 `task.start` 当时就要开始的，界面在这次调用里关掉，`closedScreen` 带 `atRequest:true`，所以 `task.start` 的回答里就有；排队的任务轮到它时才关，写在它的 `task.update` 里。
- `screen.open`：原来开着的界面为新界面关掉；结果里带 `closedScreen`。
- `bot.drop`、`bot.look`、`computer.input`、`computer.drop`、`quest.submit`、`quest.check`、`quest.choose`、`quest.claim`：结果里带 `closedScreen`。这几个或 `screen.open` 在关掉界面之后被拒绝时，错误消息末尾带 `; the screen that was open (<screen>) was closed first`。
- 不会关界面的：所有只读的（`world.*`、`bot.status`、`bot.probe`、`bot.snapshot`、`screen.look`、`recipe.*`、`item.search`、`quest.lines/search/progress/get`、`order.offers/status`、`computer.state/screen/read/list`、`task.list`），界面自己的点击（`screen.click/press/set`），`task.cancel`、`bot.configure`、`bot.attend`、`waypoint.share`、`plan.share`，以及走聊天栏的（`bot.chat`、`bot.tell`、`bot.command`）：说话不受客户端的限制，对话线说话时干活线可能正开着界面。`bot.key` 就是按键本身：开着界面时按键做的是游戏在界面上对它做的事（有的会关掉界面）。
- 这是不升版本加的：旧身体在任务开始时只关两个 `drawn` 界面，不发 `closedScreen`，容器界面会在任务期间一直开着（下一个打开的界面顶掉它，游戏把鼠标上的东西丢在地上）。

Slot：`{slot, own?, item?:Item, x?, y?, class?, takesNothing?, takes?, accepts?, ghost?, index?, role?}`。界面自己的格子带 `x`、`y`：界面把它画在哪（从界面左上角数的像素），玩家靠位置认格子；自己摆格子的界面（GregTech 的）没有这两项。`class` 是这一格在代码里的种类（类名，如 `SlotPattern`、`SlotOnlyTake`），普通的格子不带。实测（匠魂的部件加工台）：0、1 号 `SlotPattern`（x 40，y 27 / 45），2、3 号材料格（x 58），4–7 号 `SlotOnlyTake`（x 102、120）。GregTech 机器、总线的界面上，机器自己的格子带 `index`（在机器物品栏里是第几格）和 `role`：`input` 原料格、`output` 产物格、`special` 特殊格（有的配方要读的模具、数据棒）、`battery` 电池格、`circuit` 编程电路。实测（测试服进阶组装机）：界面 0 号是特殊格（机器第 3 格）、1 号电池格（第 1 格）、2–10 号原料格（第 5–13 格）、11 号产物格（第 14 格）；编程电路不在格子里，是一个 `circuit` 控件。`slot` 是点击用的编号；`own:true` 是 bot 自己背包里的格子（自己的空格不列）；`takesNothing:true` 是放不进东西的格子，也就是机器出产物的地方；`takes:[{id,meta,name}]` 是只收某些东西的空格子（燃料格、只收装流体的单元和桶的格子、工具格、模具格）收 bot 身上的哪几种（鼠标上拿着的也算；最多 8 种，可能一种都没有）；一种都没有时 `accepts:[{id,meta,name}]` 是游戏的物品表里它收的几样（最多 4 样，各取 meta 0），看得出是哪一类东西；圆石、bot 身上的东西、几样代表（煤、空桶、水桶、铁镐、空单元）和物品表里的每一种都不收的才算 `takesNothing`；`ghost:true` 是只显示、里面没有真东西的格子（编程电路的设置）。

物品与方块位置可同时给：拿着item，按side/hit/sneak点该方块，保留正常打开的界面；只给item时是在空气中使用。原use任务仍自动关屏，不偷换其含义。匠魂模具加工台的原生形状选择作为现有controls暴露，screen.press发送原生StencilTable选择消息，不直接写产物或槽位。

点方块时点的是机器人从它站的地方看得见的一点（沿视线遇到的第一个方块就是它），和玩家点准星所指的东西一样：`side` 和 `hit` 限定是哪一点。机器人和每一个这样的点之间都隔着方块时：`out_of_reach`。`deposit`、`withdraw`、`haul`、`process`、`craft` 任务守同一条规则，并且会走到看得见某个面的地方（抽屉的正面、终端所在的面、`side` 指定的面）；从机器人能站的任何地方都看不见任何一个面的方块，按到不了失败。

常用的点法：按着 Shift 点自己的一格，东西会进界面里“该去的地方”（机器的原料格、熔炉的燃料格）；按着 Shift 点界面里的一格，东西回到背包；左键点一格是拿起或放下一整组，右键是拿一半或放一个。

### OpenComputers 电脑

OpenComputers 这个 mod 的电脑，按玩家的用法来用：坐在它的键盘前。一台电脑用一个方块位置来指：机箱、屏幕（多块拼成的屏幕里任意一块）或键盘；从其中任何一个，身体都能找到那台机器、屏幕上的文字和屏幕上接着的键盘。看不改变任何东西，直接读服务器自己的对象，所以不需要 bot 在旁边。凡是会改变电脑的，都是屏幕的界面替一个打开了它的玩家发出的东西（按键、粘贴、把文件拖到屏幕上），以 bot 这个玩家的身份、经 mod 自己的收包代码所调的那几个入口交给屏幕，所以 mod 的规矩和对玩家一样生效。这个 mod 是可选的，只在编译时引用（1.12.72-GTNH）；没装，或者装的版本对不上这些调用，这里每个方法都回 `not_installed`。早于这些方法的身体回 `unknown_method`。这些都还没有在游戏里测过。

没有开机的方法：空手潜行右键机箱就开机，现有的 `use` 任务（`sneak:true`）已经能做。

| 方法 | 参数 | 结果 |
|---|---|---|
| `computer.state` | `{x,y,z, dim?\|bot?}` | `{block:"computer"\|"screen"\|"keyboard", computer, at?:{x,y,z}, running, paused?, error?, uptime?, components?:[{name,address}], energy?:{stored,capacity}, users?:[name], filesystems?:[{address, label?, readOnly, used, total, mount?, root?}], screen?:{x,y,z, blocks?, width, height, on, keyboard, keyboards?:[{x,y,z}]}, screens?}`。`computer:false`：这块屏幕或键盘没有连着任何电脑。`at` 是机箱在哪。`error` 是它上次为什么停下，mod 自己的原话（常是 `gui.Error.NoEnergy` 这样的语言键）；下次开机时 mod 会清掉它。`uptime` 单位是秒。`energy` 是电脑取电的那个网络的缓存。`screen` 是它显示用的那块：它看得到的屏幕里第一块带键盘的，没有就第一块（有好几块时 `screens` 是数目）；`x,y,z` 是多块屏幕起始的那一块，`width`/`height` 是文字格的大小（字符）。文件系统见下面"路径" |
| `computer.screen` | `{x,y,z, dim?\|bot?}` | `{block, computer, at?, running, paused?, error?, uptime?, hasScreen, on?, keyboard?, width?, height?, lines?:[string], unreadable?}`。`lines` 是一行一行的文字格，行尾空格去掉，末尾的空行丢掉。程序在自己的线程里改分辨率；读的时候一再撞上，就给 `unreadable:true`、没有行（再问一次）。不报颜色和光标 |
| `computer.read` | `{x,y,z, dim?\|bot?, path, fs?, offset?=0, limit?=32768(≤65536)}` | `{path, fs, size, offset, bytes, text, utf8?, eof, next?}`：文件从第 `offset` 字节起的 `limit` 字节，按 UTF-8 解码。会停在一个字符中间的那一段在它之前停下；`bytes` 是 `text` 有多少字节，`next` 是下一段的偏移（`eof` 时没有）。`utf8:false`：这些字节不是合法的 UTF-8，`text` 里有替换字符。没有这个文件：`not_found`；是目录：`bad_request`；读失败：`io_error` |
| `computer.list` | `{x,y,z, dim?\|bot?, path, fs?, offset?=0, limit?=100(≤200)}` | `{path, fs, entries:[{name, dir?, size?}], total, offset, more}`，按名字排序；`total` 是目录里的总数，`entries` 是其中一页，`more` 是这一页之后还有多少 |
| `computer.wait` | `{x,y,z, dim?\|bot?, path, fs?, size?, timeoutMs?=0(≤60000)}` | `{reason:"found"\|"stopped"\|"unloaded"\|"timeout", waited, running?, error?, size?}`，只回答一次，在其中某一条最先成立的那个 tick。见下面"等待" |
| `computer.input` | `{bot, x,y,z, text?, paste?, keys?:[name…](≤64), walkMs?}`（text、paste、keys 至少一样） | `{sent:{text?, paste?, pasteSignals?, keys?}, signals, queue}`（`walkMs > 0` 且仍在路上时为 `{walking:{x,y,z}}`）。按这个顺序发：`text` 一个键一个键地敲，`paste` 作为一次剪贴板粘贴，然后是 `keys`。见下面"输入" |
| `computer.drop` | `{bot, x,y,z, name, content, walkMs?}` | `{name, bytes}`（`walkMs > 0` 且仍在路上时为 `{walking:{x,y,z}}`）。把一个文件拖到屏幕上，和在屏幕界面上把文件拖进游戏窗口一样。见下面"拖入的文件" |

**路径。** 路径是电脑自己的绝对路径，和 OpenOS 里显示的一样；`.` 和 `..` 会被化简，不会爬到根以上。`/tmp/…` 是电脑的临时文件系统；`/mnt/<name>/…` 是地址以 `<name>`（三个字符以上）开头的那块盘；`/dev` 和 `/mnt` 本身只存在于运行着的系统里（`not_found`）；其余都在 OpenOS 挂在 `/` 的那块盘上。那是哪块盘，从 EEPROM 的数据里读，BIOS 把它启动用的地址存在那里；那里写的不是任何一块盘、而盘只有一块时，就是那一块，有好几块时不知道（哪块都没有 `root`，`/tmp` 和 `/mnt` 之外的路径回 `not_found`，要求给 `fs`）。`fs`（`filesystems` 里某个地址的开头）直接指定盘；这时 `path` 是那块盘上的路径。`filesystems` 里的 `mount`：临时文件系统是 `/tmp`，盘是 `/mnt/<地址头三个字符>`，两块盘头三个字符相同时没有（OpenOS 会给其中一块更长的名字，是哪块这里不知道）。在电脑上手动做的挂载、链接、`/dev` 下的虚拟文件，身体都不知道。文件是经电脑活着的文件系统对象读的，拿的是它自己的调用拿的那把锁，句柄读完就关；程序写了还没刷出去的内容还不在盘上。

**等待。** `computer.wait` 等电脑上的一个文件，客户端不用一遍遍来问。身体在请求到达时找一次电脑和盘（这时会报 `computer.read` 的那些错误），之后每个服务器 tick 看一眼；这一眼在进程内完成，只读已经找到的对象。回答 `found`：`path` 是一个文件了（给了 `size` 时：恰好那么多字节的文件），带它的 `size`；`stopped`：机器不在运行了，或者从请求以来重启过，带 `running` 和 mod 的 `error`（如果有）；`unloaded`：电脑所在的区块或维度不再加载（机器连同它的文件停在那里，直到再被加载）；`timeout`：过了 `timeoutMs`（最多 60,000；要等更久的客户端再问一次），文件在但大小不同时带 `size`。`waited` 是毫秒。一台服务器上同时最多有 16 个请求在等；再多一个回答 `too_large`。客户端断开后它的等待被丢弃。早于这个方法的身体回答 `unknown_method`：改用 `computer.read` 去看。

**输入。** 和玩家一样要满足：bot 没有任务在跑（`busy`）；屏幕上接着键盘（`no_keyboard`；没有键盘屏幕界面打不开），这个位置能找到一块屏幕（`no_screen`）；bot 够得着屏幕的某一块或某个键盘，并且站在 mod 允许的离键盘、离屏幕 8 格之内（给 `walkMs > 0` 时，每片最多 8 秒，空闲的身体会先走到键盘旁，仍在路上回 `{walking:{x,y,z}}`，没有路线则回 `unreachable`/`stuck`；不给 `walkMs` 时回 `out_of_reach`）；电脑开着（`not_running`：关着的机器不收信号，所以什么都不发）；电脑没有用户名单，或者 bot 在名单上，或者是管理员（`denied`）。bot 会转向那个方块，它原先开着的界面会关上。

- `text`：每个字符是一个键按下再抬起，键码按美式键盘（LWJGL 的编号），需要 Shift 的字符按着 Shift；换行是回车（键码 28），制表符是 Tab，美式键盘上没有的字符按输入法的方式发，键码 0。别的控制字符和基本平面以外的字符是 `bad_request`。
- `paste`：一次剪贴板粘贴，最多到 mod 的上限（默认 65,536 个字符；超过是 `too_large`）。键盘把它变成每行一个 `clipboard` 信号。
- `keys`：按顺序按的键名。键名是 `enter`、`tab`、`backspace`、`escape`、`space`、`up`、`down`、`left`、`right`、`home`、`end`、`pageup`、`pagedown`、`insert`、`delete`、`f1`–`f12`、`plus` 或单个字符，前面可以任意组合 `ctrl+`、`alt+`、`shift+`（`ctrl+c`、`ctrl+alt+c`、`ctrl+d`）。修饰键按写的顺序按下、倒序抬起；按着 Control 时字母以它的控制字符到达（Ctrl+C 是 3）。不认识的键名是 `bad_request`，什么都不发。
- `signals` 是这一次产生多少个信号（每个键的按下、抬起各一个，粘贴的每一行一个），`queue` 是电脑能排多少个（GTNH 的配置里是 1,024）。一次调用的信号比队列还多是 `too_large`；信号到的时候队列已经满了，电脑会一声不响地丢掉。

**结果说的是交给了键盘什么，不是电脑拿它做了什么。** mod 不给回音：队列满了、程序没在听、键盘属于另一台电脑，输入都会无声地丢掉。效果要从 `computer.screen` 或从盘上读。

**拖入的文件。** 条件和输入一样。`content` 是文本，按 UTF-8 发，最多到 mod 的上限（默认 65,536 字节；`too_large`）。mod 把这次拖放变成一个 `drop_file` 信号，之后怎样由电脑上跑着的系统决定。OpenOS（它的 `boot/95_drop_file.lua`）把 `name` 按前台进程的工作目录解析，建好路上的目录，删掉已有的同名文件，把内容原样写进去；写不了时只在电脑的屏幕上说。`name` 必须是相对的，由 `/` 连起来的普通段组成（不以 `/` 开头，没有 `.` 和 `..`），最多 128 个字符；别的都是 `bad_request`。OpenOS 自己会接受绝对的名字，但游戏客户端给拖入的文件起的名字是它的文件名，或者它在拖入的文件夹里的路径，所以身体不发别的。mod 对一个玩家每秒 16 次拖放的限制，身体不计数。

### 任务书

服务器上的任务书（BetterQuesting）：章节、每个任务的说明和要求、某个玩家的进度。下面四个方法只查；bot 替自己按任务书上的按钮见“任务书的按钮”。服务器没装任务书时这些方法返回 `not_found`（消息里有 `no quest book`）。
任务书的内容对所有人都一样，也都在客户端包里，大脑可以自己存一份（见 `docs/PACKDATA.md`）；那样只需要 `quest.progress`。
`player` 是玩家名（在线的，或任务书见过的）；给了才有进度相关的字段。任务 id 是任务书自己的编号：老任务是一小段十六进制数（如 `47`），新任务是完整的 UUID。

| 方法 | 参数 | 结果 |
|---|---|---|
| `quest.lines` | `{player?}` | `{lines:[{name, quests, complete?, available?}], quests}`，按任务书里章节的顺序 |
| `quest.search` | `{query?, line?, state?, player?, limit?=20(≤60)}` | `{quests:[{id, name, line?, state?}], total}`。`query` 的每个词都要出现在标题或说明里（标题里出现的排前面）；`line` 是章节名的一部分；`state` 是 `available`（已解锁未完成）、`complete`、`locked` 之一，需要 `player` |
| `quest.get` | `{id, player?}` | 见下 |
| `quest.progress` | `{player}` | `{player, completed:[id…], unclaimed:[id…], repeatable:[id…], known?}`。`completed` 是这个玩家已完成的全部任务；`unclaimed` 是其中有奖励还没领的；`repeatable`（2026 年 12 月 27 日加）是其中可以重复做、正等着再做一次的：这种任务到了时间，任务书仍把它记作已完成，但把“已领取”去掉并重置它的子任务，所以在子任务重新做完之前没有东西可领。这之前的身体把它们列在 `unclaimed` 里。对排在它们后面的任务，它们仍算已完成。其他任务方法给这种任务的 `state` 是 `available, repeatable (done before)`，章节的计数把它算在 `available` 里。任务书没见过这个玩家时这几个都是空数组，并带 `known:false` |

```jsonc
{
  "id":"47","name":"Basic Crafting: Motors","line":"Tier 0.5 - Steam",
  "description":"Motors are little devices that …",      // 最多 3000 字
  "state":"complete, reward unclaimed",                  // available | locked | complete | complete, reward unclaimed
  "requires":[{"id":"43","name":"Wired, Weird?!","complete":true}],
  "tasks":[
    {"type":"crafting","complete":true,"items":[{"id":"gregtech:gt.metaitem.01","meta":32600,"count":2,"name":"Electric Motor (LV)"}]},
    {"type":"optional_retrieval","complete":false,"consumed":false,"items":[…]}
    // 其他类型可能带 fluids:[{fluid,mb}]、target+count（猎杀）、location:{x,y,z,dim}
  ],
  "rewards":[{"type":"item","items":[{"id":"…","meta":0,"count":15,"name":"…"}]}]
}
```

任务书里的文字是英文。`tasks`、`rewards` 的顺序就是任务书自己的顺序（和客户端包里的任务文件、大脑的本地资料一样）；下面的按钮方法说“第几个”就是这个顺序，从 0 数。

给了 `player` 时还有这个玩家的：

- 每个子任务的 `complete`；`optional:true`（可做可不做，不影响完成）；`progress`：子任务自己记着的数——每样物品（或流体）一个数，和 `items`（或 `fluids`）一一对应，是交了几个 / 数到几个；猎杀、经验这类是一个数；打勾、到某地这类不计数的没有。
- 挑一样的奖励（`type:"choice"`）的 `chosen`：他现在选的是 `items` 里的第几样（从 0 数），没选不带。
- `buttons:{submit, claim}`（玩家在线时）：任务界面上“检测/提交”“领取”两个按钮在他的客户端里能不能按，用的是任务书自己的判断（`canSubmit`；有奖励且 `canClaim`）。
- `party:{name, members, claimForAll, humans, rewardShares}`（他在任务书的队伍里时）：队伍里打勾、交东西算全队；`claimForAll` 是服务器设置（questbook.cfg 的 syncQuestRewards），为真时一个人领了全队都算领过（`rewardShares:1`）；为假时 `humans` 是队里的真人成员数，`rewardShares`（`max(1, humans)`）是全队在每个任务上的总领奖名额（每个真人成员一份，全员均为机器人的队伍也保底共用 1 份名额）。

### 任务书的按钮

任务书的界面只在客户端里画（见“只在客户端里画的界面”）。玩家在里面能做的四件事，每件是客户端给服务器发一条任务书自己的消息（BQ_NET_CHAN 通道，NBT 压缩后切片）。身体替 bot 做客户端那一半：照任务书客户端的代码拼出同样的消息，交给服务器上这个通道的处理代码，和真客户端发来的一样。**只动 bot 自己的进度**（它在队伍里时，任务书照它的规矩算到全队）。只在没有任务在跑时可用（否则 `busy`）。

| 方法 | 参数 | 客户端里是哪一下 | 发的消息 |
|---|---|---|---|
| `quest.submit` | `{bot, id}` | 任务界面的“检测/提交”（Detect/Submit） | `betterquesting:quest_action`，action 1 |
| `quest.check` | `{bot, id, task}` | 勾选框子任务的那个框 | `bq_standard:task_checkbox` |
| `quest.choose` | `{bot, id, reward, choice}` | 挑一样的奖励里点其中一样 | `bq_standard:choice_reward` |
| `quest.claim` | `{bot, id}` | 任务界面的“领取”（Claim） | `betterquesting:quest_action`，action 0 |

`task`、`reward`、`choice` 是 `quest.get` 里的第几个，从 0 数。任务书自己存的编号不一定是 0、1、2……（这个整合包里有 375 处不连着，比如 47b 的三个奖励存的是 1、3、4），身体照位置换成它存的编号再发。不是勾选框的 `task`、不是挑一样的 `reward`、超出范围的是 `bad_request`。

结果（`QuestPressResult`）只报看得见的变化：

```jsonc
{
  "pressed":true,
  "quest":{"id":"2","name":"Sticks 'n Stones","state":"available","was":"locked"},   // 现在的状态，同 quest.get；was 只在变了时有
  "tasks":[                                   // submit、check：每个子任务现在的样子，task 从 0 数
    {"task":0,"type":"retrieval","complete":true,"was":false,"progress":[9,5],"progressWas":[0,0]},
    {"task":1,"type":"retrieval","complete":true,"was":false,"progress":[2],"progressWas":[0]}
  ],
  "tasksDone":true,                           // 子任务都满足了、任务还没标完成：任务书下一次查这个玩家时标（每 3 秒一次）
  "lost":[{"id":"minecraft:log","meta":0,"name":"Oak Wood","count":2}],      // 背包（连盔甲格）少了的：交上去被收走的
  "gained":[Item…], "dropped":[Item…],        // 多了的；背包放不下、掉在脚边的
  "xp":{"levelWas":0,"level":1,"pointsWas":0,"points":7},
  "alsoComplete":[{"id":"60","name":"…"}],    // claim：奖励顺带完成的别的任务
  "chosen":{"reward":0,"choice":1,"item":Item},   // choose
  "said":["…"],                               // 这一下让游戏对它说的话（命令奖励这类）
  "party":{…},                                // 在队伍里时，同 quest.get
  "note":"…",                                 // 要知道的：任务还锁着（检测不看、打的勾留着解锁后算）、选择只在内存里
  "freeSlots":28
}
```

- **按钮在客户端里是灰的**时身体不发消息，结果是 `{pressed:false, button, why, quest, choices?}`，`why` 用任务书自己的判断：提交——任务已完成（奖励领没领）；领取——没有奖励、还没完成（还锁着的连前置一起写；子任务都满足了、等任务书下一次查的也写明）、已经领过、挑一样的还没挑（`choices` 列出没挑的那个奖励的选项）；勾选框——已经勾上了。
- **提交**：任务书只看已经解锁的任务。要收走东西的子任务（retrieval、fluid 带 `consumed:true`）只在按这一下时从背包里拿走（这个整合包里有 103 个，没有一个是自动收的）；不收走的那种，背包一变任务书就自己数（玩家没按也会完成），按这一下也会再数一遍。还锁着的照样按得下（客户端里这个按钮亮着），什么都不看，`note` 写明。
- **打勾**：服务器不看任务解没解锁（客户端开了查看模式就能打开没解锁的任务去点，这台服务器显示查看模式按钮），所以照收；任务还锁着时 `note` 写明勾留着、解锁后算。
- **挑一样**：选择只存在服务器内存里（任务书不把它写进存档），服务器重启以后、还没领的要重新选。`note` 写着这句。
- **领取**：东西进背包，放不下的掉在脚边（`dropped`）；命令奖励在下一刻执行，看得见的只有它说的话。
- 子任务满足以后，“完成”要等任务书下一次查这个玩家（每 3 秒一次）才标上；结果带 `tasksDone` 时，过几秒再 `quest.get` 看。
- 实测（测试服）：“木棍与石头”（2）身上 9 个沙砾、7 个原木，前置“你的第一个夜晚”（0）没完成时提交：`state:"locked"`、什么都没数，`note` 写着差 0；0 完成以后等 8 秒什么都没变（要收走的那 2 个原木没人收），提交：收走 2 个原木，两个子任务 `[9,5]`、`[2]`，3 秒内标成完成；领取得到 1 个火把、5 个硬币。存档里它的这条进度和正式服上三个真玩家用任务书做完的一模一样（`data` `[9,5]`、`[2]`，`claimed:1`）。勾选框：“GT6 型导线和线缆”（47b）勾上、3 秒内完成；不选就领：灰的，`choices` 列出两样；选第 2 样（橡胶末，任务书里这个奖励存的编号是 1）再领，得到 8 个橡胶末、豌豆汤、10 个硬币。没解锁的“准备出发！”（f）打勾照收，前置一完成它就完成了。“继续焊接！”（a6b，两个子任务存的编号是 1、2）勾第 1 个（从 0 数）、“TecTech 多方块机器”（a7a，勾选框存的编号是 1）勾第 0 个，都勾上了。背包满时领“终于，有点像样的燃料了！”（1b）的桶：桶掉在脚边，`dropped` 里有它。

### 图纸

图纸是 Schematica 的 `.schematic` 文件，放在服务器的 `config/aiplayer/schematics/` 里（随时可以放进去，不用重启），名字就是去掉后缀的文件名。
图纸里的方块按文件自带的注册名对应，所以在别的存档上画的图纸也能用。摆放时不旋转、不镜像，`x y z` 是图纸最小角落在世界里的位置（和 Schematica 里显示的原点一致）。

| 方法 | 参数 | 结果 |
|---|---|---|
| `blueprint.list` | – | `{blueprints:[{name, size:{x,y,z}, blocks} \| {name, error}], folder}` |
| `blueprint.check` | `{name, x,y,z, bot?\|dim?, layers?=true}` + 下面的范围和方块选项 | 把世界和图纸逐格对比，见下。只读，不动任何东西 |
| `blueprint.read` | `{name, from?:{x,y,z}, to?:{x,y,z}, cells?=true}` | 图纸本身的内容，和世界无关。`{name, size:{x,y,z}, blocks, materials:[{id, meta, name, count, item?, byHand?}], x,y,z, sx,sy,sz, palette:[…], runs:[…]}`。`materials` 永远是整张图纸的材料，多的在前：`id`/`meta` 是方块；放它用的物品和方块不同名时带 `item:{id,meta}`；身体不放、留给人的带 `byHand`（原因）。`palette` + `runs` 和 `world.blocks` 同一种写法（下标 = (y*sz + z)*sx + x，`palette[0]` 是空），是 `from`..`to` 这个盒子里的格子；两个角都是**图纸内部**的位置，从最低角的 0 数起，两头都含，不给就是整张。一次最多 262144 格，超了 `too_large`，分块读。`cells:false` 只要材料、不要格子 |
| `blueprint.put` | `{name, data}`，`data` 是文件内容的 base64，最大 2 MiB | `{name, size, blocks}`。同名覆盖；不是能用的图纸时 `bad_request` 并说明原因 |
| `blueprint.remove` | `{name}` | `{removed:bool}` |

`blueprint.check` 和 `blueprint` 任务共用的选项：

- `x1,x2` / `y1,y2` / `z1,z2`：只处理图纸的一部分（世界坐标，成对给）。大图纸靠它分块，楼层靠 `y1,y2` 分层。
- `only:[方块id]`：只管图纸里的这几种方块，这时图纸里空着的格子不处理。`skip:[方块id]`：图纸里的这几种不管。
- `clear:[方块id]`：挡路时允许挖掉的方块。两个词代表一类：`"natural"` 是配置的天然方块（泥土、草方块、沙子、沙砾、雪、树叶……），`"plants"` 是所有长出来的东西（花、灌木、树叶、没有内容的作物）。不给 `clear` 就什么都不挖。

`blueprint.check` 的结果：

```jsonc
{
  "name":"02_Workshop_v3","origin":{"x":-592,"y":63,"z":80},
  "box":{"x1":-592,"y1":63,"z1":80,"x2":-561,"y2":89,"z2":111},   // 实际对比的范围
  "cells":5294,        // 范围内图纸上有方块的格子数
  "done":10,           // 已经和图纸一样
  "toPlace":3823,      // 现在空着，bot 能放
  "byHand":0,          // 现在空着，但得由人来放（见 byHandBlocks）
  "blocked":1461,      // 图纸上有方块的位置被别的方块占着
  "extra":2581,        // 图纸上是空的位置有方块
  "willRemove":4019,   // blocked 和 extra 里，clear 允许挖、也确实挖得动的
  "unloaded":0,        // 所在区块没加载、看不到的格子（为 0 时省略）；不为 0 时结果不完整，让 bot 走近些
  "materials":[{"id":"chisel:nucrete","meta":7,"name":"Structural Concrete","need":1874,"have":0}],  // 要放的方块；have 只在给了 bot 时有；放它用的物品 meta 不同时带 item:{id,meta}（have 数的是它）
  "byHandBlocks":[{"id":"minecraft:chest","meta":3,"name":"Chest","count":2,"why":"it holds contents or settings"}],
  "blockedBy":[{"id":"minecraft:dirt","name":"Dirt","count":1196,"removable":1196,"natural":true}],
  "extraBlocks":[{"id":"gregtech:gt.blockmachines","name":"…","count":14,"removable":0,"holdsData":14}],
  "layers":[[63,1024,0,0,1024,0], …]     // 每层 [y, 图纸方块数, done, toPlace, blocked, extra]
}
```

`blockedBy` / `extraBlocks` 按世界里的方块种类统计：`removable` 是按现在的 `clear` 会被挖掉的个数，`holdsData` 是带数据（机器、箱子）谁也不会动的个数。列表各最多 30 种，没有时省略。

**bot 能放的**是普通建筑方块及其变体，和朝向取决于怎么放的方块（楼梯、原木、台阶的上下半、火把、梯子这类）：后者照图纸里那一格的 meta 放，见“任务”下面的“放成指定的 meta”；材料表里放它用的物品和方块的 meta 不同时带 `item`（朝南的楼梯用的是普通的楼梯物品 0，上半台阶用的是普通的台阶物品）。不放、算作 `byHand` 的：带内容或设置的（箱子、抽屉、GT 管道和机器），没有放它的物品的，放它的物品不是普通方块物品的（门、告示牌），方块类自己另写了放法、身体预料不到的，以及哪种点法都放不出这个 meta 的。以前楼梯、原木都算 `byHand`；上半台阶不算，可要的物品是根本没有的 `stone_slab` 8，取不到。

### 任务

任务是 bot 在游戏里花时间做的事。每个 bot 同一时刻只执行一个任务，其余排队（最多 32 个）。
任务状态和队列随世界存档保存，服务器重启后自动继续。

| 方法 | 参数 | 结果 |
|---|---|---|
| `task.start` | `{bot, task:{type,…}, mode?:"replace"\|"append"}` | `{task:TaskInfo, replaced:[id]}`。`replace`（默认）取消当前任务和队列后立即开始，`replaced` 是被它取消的任务；`append` 排到队尾（当前任务失败时，排在后面的任务也会一并取消）。响应里的任务状态总是 `queued`，它在下一刻才开始（届时发 `task.update`）。被取消任务的 `task.update` 事件先于这个响应到达 |
| `task.cancel` | `{bot, id?}` | `{canceled:n, ids:[id]}`。不给 id 则取消当前任务和整个队列 |
| `task.list` | `{bot}` | `{active:TaskInfo\|null, queue:[TaskInfo], recent:[TaskInfo]}`，recent 是最近结束的 10 个，新的在前 |

`TaskInfo`：

```jsonc
{
  "id":"t42","type":"flatten","params":{…},
  "state":"queued|running|done|failed|canceled",
  "progress":{"done":120,"total":400,"phase":"clearing","note":"layer y=70","turn":{"x":12,"y":64,"z":-4,"dim":0,"place":1,"holder":{"bot":"Beta","how":"task","ticks":80},"ahead":[],"ticks":20}}, // 仅在等待方块排队时带
  "createdAt":…, "startedAt":…, "finishedAt":…,          // epoch ms
  "closedScreen":{"screen":"ContainerChest","atRequest":true}, // 只在 bot 开着界面、身体为开始这个任务把它关掉时才有（见“开着没关的界面”）
  "resumed":true,                                         // 只在它按参数重新开始时才有（服务器重启、机器人离线）：result 从那时算起。重启后留下来的任务等 5 秒才开始第一个
  "result":{…},                                           // 已经做成的部分；运行中、失败、取消时也有
  "error":{"code":"no_tool","message":"…","detail":{…}}   // failed 时
}
```

任务失败码：

| code | 含义 | detail | 大脑通常怎么办 |
|---|---|---|---|
| `unreachable` | 走不到目标，或目标比步行上限（配置 `maxTravel`，默认 256 格）还远；`goto` 的目标站不住、或不垫方块上不去（见“走路的结果”） | 可能有 `x y z`；`goto` 见“走路的结果” | 太远就先 `home` 传送到附近；否则换目标或问人 |
| `stuck` | 多次尝试后仍无进展 | 走路时：`at`、`blocked`、`blockedTimes`、`serverMoves`、`inWater`（见“走路的结果”） | 看清在哪里、被什么挡住，再换条路或换个目标，或问人 |
| `no_tool` | 没有能挖这种方块的工具。消息写着它要什么（工具类别和等级，同 `bot.probe` 的 `needs`）和身上每件工具为什么不行 | `block`、`x y z`、`needs` | 找工具或问人 |
| `no_material` | 要放的方块不够 | `missing`，`item` 或 `items` | 去取或问人 |
| `inventory_full` | 背包满且没有指定卸货箱 | | 去存东西再重启任务 |
| `container_full` | 目标箱子放不下 | | 换箱子或问人 |
| `denied` | 被服务器的出生点保护、领地或其他 mod 拒绝（挖不动、放不下、点不动、箱子打不开），或指令不在允许列表里 | 可能有 `block`、`x y z`；服务器自己的保护拒绝的带 `protection` | 问人 |
| `invalid` | 参数不合法，或服务器拒绝了指令 | | 修正参数 |
| `interrupted` | bot 下线、死亡，或被带到了别的维度 | | – |
| `internal` | mod 内部出错 | | 报告给人 |
| `busy` | 配方索引还在建（服务器刚启动） | | 过几秒再试 |
| `block_busy` | 其他机器人或真实玩家占着该方块且给了 `failIfBusy:true` | `turn`（`AwaitedTurn`） | 换别的容器/机器/工作台，或去掉 `failIfBusy` 排队 |
| `machine_busy` | 不带 `override:true` 的 `process` 遇到自动供料，或带 `failIfBusy:true` 时机器正在跑别的配方/输入格有其他物品 | `busy`（原因及 `feeds`） | 换机器、不带 `failIfBusy` 等待，或有意为之时给 `override:true` |

**方块排队与供料**（协议 4）：
- `BlockTurns`（有内容时附在 `world.block`、`world.containers`、`world.machines` 上）：`{holder?:{bot?, player?, how:"task"|"screen"|"batch", ticks}, players?:[name], waiting?:[{bot, ticks}], lapsed?:{bot, ticks}}`。
- `AwaitedTurn`（在 `progress.turn`、`screen.open` 的 `waiting` 和 `block_busy` 错误详情里）：`{x, y, z, dim, place, holder:{bot?, player?, how, ticks}, ahead:[name], ticks}`。排队的机器人停止询问满 40 tick（2 秒）即离队。
- `Feed`（附在 `world.block` 与 `world.machines` 的 `feeds` 上）：`{x?, y?, z?, face, id, name, cover?:true, setting?}`——开放输入面（未被仅导出覆盖板挡住）所接的管道/导管/漏斗，或任意面（包括正面/输出面）上处于允许输入模式（含导出且允许输入、导入且允许输出等混合模式）的供料覆盖板（传送带、泵、机械臂、物品调节器）。
- `failIfBusy?:boolean`（默认 `false`）适用于所有使用方块的任务（`deposit`、`withdraw`、`haul`、`order`、`cancel_order`、`craft`、`process`，以及带 `supply`/`dropoff` 的 `flatten`/`clear`/`fill`/`dig`/`place`/`blueprint`）。

区域类任务（`dig` `place` `clear` `fill` `flatten`）是可重入的：失败后用同样参数再启动，只做还没做完的部分。

任务类型：

`goto`、`collect`及六种区域施工（dig/place/clear/fill/flatten/blueprint）支持通用 `dig?`、`climb?`、`maxDrop?`、`maxWalk?`：dig只管额外挖路，不取消任务明确指定的挖掘；climb管垫脚；maxDrop为0–40的单次规划落差；maxWalk（1–256）限制单段规划路线走过的最大格数，超出时拒绝绕远并以 `unreachable` 失败。身体省略参数保持旧调用的允许挖/垫、不限单次步数与无敌40格、非无敌3格落差；大脑明确传false/false/3。施工补料、卸货、拾物及收尾走路也沿用所选约束。共享Navigator单段接近最多90游戏秒移动与30游戏秒规划，空路径无进展和空中无法步行会如实退出；不规划自动飞行。

走到干活的地方去的任务类型（`goto_player`、`follow`、`give`、`deposit`、`withdraw`、`haul`、`craft`、`process`、`use`）也接受同样含义的 `dig?=true`：走路时能不能挖开挡路的天然方块。`dig:false` 而只有挖路才到得了时以 `unreachable` 失败，消息里带着这趟路的许可（`dig=false`）。省略时身体保持旧调用的行为，也就是会挖；大脑总是明确传：走到容器、机器、工作台或点击处的任务传 `false`，`go_to_player` 和 `follow_player` 传模型选的（不给就是 `false`）。原来只有 `goto`、`collect` 和区域任务能被告知不挖（意见簿 f11：一个往抽屉存东西的 `deposit` 在路上挖了草方块、沙砾和泥土，其中有别人房子地板下的泥土）。

| type | 参数 | 行为 |
|---|---|---|
| `goto` | `{x,z, y?, range?=1, yRange?, dig?=true, climb?=true, maxDrop?, maxWalk?, fly?=true, takeBack?=false, ignoreThreats?=false, dim?}` | 走到离目标水平 range 格以内。给了 `y`（脚的高度）时，脚和 `y` 的高度差不超过 `yRange`；不给 `yRange` 时是 2（range 大于 2 时至多 4）。不给 `y` 则以该处地面为准。`climb:false` 时不垫方块往上爬；`takeBack:true` 时到了以后把这次垫的、站着够得着的方块挖掉。见下“走路的结果” |
| `goto_player` | `{player, range?=2, dig?=true, climb?=true}` | 走到某玩家身边；5 分钟追不上以 `stuck` 失败。`climb` 同 `goto`；`climb:false` 而垫块才走得到时以 `unreachable` 失败，消息和 `detail.climbingBlocksWouldTake` 同 `goto` |
| `follow` | `{player, distance?=3, dig?=true, climb?=true}` | 一直跟着，直到被取消。对方离线、在别的维度或暂时走不到时原地等，`progress.note` 写着为什么（走不到时是 `cannot reach <名字> right now: ` 加原因；`climb:false` 而垫块才跟得上时原因同 `goto` 的那句） |
| `home` | `{name}` | 执行 `/home name` 并等传送完成 |
| `dig` | `{blocks:[{x,y,z}], ignoreThreats?=false}`，≤256 | 逐个挖掉，由近到远。点名的方块里装着东西（箱子、抽屉、机器）也照样挖，像玩家挖一样，里面的东西掉出来；区域类任务（`clear` `flatten` 和图纸的清障）碰到装着东西的方块是跳过的（`has contents`） |
| `place` | `{blocks:[{x,y,z,item,meta?,blockMeta?,against?,look?}], supply?}`，≤256 | 逐个放置，由低到高，材料从背包拿。给了 `meta` 就只用这个 meta 的物品放（用完了去 `supply` 取这一种，取不到以 `no_material` 停下）；不给是这个 id 的哪种都行，背包里先找到哪种用哪种，可能混着放（`fill` 同）。`blockMeta`（0–15）是放下去以后那一格方块的 meta（`world.block` 读到的那个）：楼梯朝哪边升、原木横竖、台阶上半下半。给了就照它放，见下面“放成指定的 meta”；给了 `blockMeta` 不给 `meta` 时用哪种物品由身体挑（能放出这个 meta 的那种：云杉原木横放 `blockMeta` 5 用的是物品 `log` 1） |
| `clear` | `{x1,y1,z1,x2,y2,z2, dropoff?, overflow?}`，体积 ≤ 32768 | 把盒子里所有方块挖掉，一层一层从上往下 |
| `fill` | `{x1,y1,z1,x2,y2,z2, item, meta?, blockMeta?, against?, look?, shape?:"solid"\|"hollow"\|"walls", supply?}` | 在盒子里的空位放方块，由低到高。`hollow` 只放六个面，`walls` 只放四周。`blockMeta` 是每一块放下去以后的 meta，同 `place`（一整排朝向相同的楼梯、横放的原木）；给了它不给 `meta` 时用哪种物品由身体挑（在第一格判断），哪种都放不出这个 meta 时以 `invalid` 失败。实测：一排五格原木 `blockMeta 4`（东西向），西头有一块石头，五格都是 /4；不照 `blockMeta` 放的话五格都是竖着的 /0 |
| `flatten` | `{x1,z1,x2,z2, y, fill?=true, fillItems?:[id], maxFillDepth?=3, dropoff?, supply?, overflow?}`，≤64×64 | 把区域整成地面顶层在 y 的平地：挖掉 y 以上的一切，再把 y 及以下的坑由低到高填上 |
| `deposit` | `{container:{x,y,z, side?, sneak?, slots?:[n]}, items?:[ItemFilter], keep?:[id]}` | 走过去把物品放进箱子。`container` 里带 `side` / `sneak` 时，不是普通地右键它，而是点那个面（蹲着或不蹲）打开界面，打开的是什么界面就往什么界面里放（覆盖板里的格子就这样存取）；`withdraw` 同。不给 items 则放入除工具、食物和 keep 以外的全部。带 `slots`（打开的界面里的格子编号，和 `screen.state` 给的一样）时只往这几个格子里放，用点击放，格子满着而里面的东西还在变时任务就等着（连续 240 刻没有变化就不再等）：放进去就被送走的格子（Logistics Pipes 请求台的分拣格）、机器的输入格。全部放完后，同样等这些格子空下来。还有东西没放而等到头了，以 `container_full` 失败；结果里的 `leftInSlots` 列出结束时格子里留着的东西。界面里没有的格子编号：`invalid` |
| `withdraw` | `{container:{x,y,z, side?, sneak?}, items:[ItemFilter], fromInputs?=false}` | 走过去按请求数量取物。默认取已识别产物槽或普通仓储槽；`fromInputs:true`才明确取机器输入。不能因空限制槽拒绝圆石就把它认作输出；读原生槽声明、实际接受情况，角色不明则保守拒绝并说明可用screen选槽，不默默取走待加工输入。不可回填输出槽若原生最小整/半组超过所需数则不取，返回pickupLimited。在 GregTech 机器或总线上，以它自己的每个格子在那里的角色为准（输出总线的格子是输出，尽管手可以往里放东西）。结果里的 `passedOver` 是因为格子属于另一类而留在原处的所需物品数；如果因此一件都没取到，任务以 `invalid` 失败并说明是哪一类 |
| `order` | `{at:{x,y,z, side?}, item:{id,meta?} \| fluid, count, quoteOnly?=false, choices?, dig?}` | 走到网络接单的地方，在那里下一个单；见“向网络下单”。单一开始任务就结束，不等货到 |
| `cancel_order` | `{at:{x,y,z, side?}, cpu, dig?}` | 走到网络接单的地方，撤掉一个单；见“向网络下单” |
| `haul` | `{from:{x,y,z}, to:{x,y,z}, items?:[ItemFilter]}` | 在两个箱子之间来回搬，直到源箱子里符合条件的搬完或数量够。只搬这一趟取出来的东西，bot 自己的物品不动 |
| `collect` | `{x,y,z, radius?=8, dig?=true, climb?=true, maxDrop?, maxWalk?, ignoreThreats?=false}` | 捡起范围内的掉落物（包括水下）。`dig:false` 不挖任何路，包括旧垫脚；`climb:false` 不垫块。协议旧调用默认仍允许；大脑 `collect_items` 默认两者都是 false，能显式开启 |
| `give` | `{player, items:[ItemFilter]}` | 走到玩家面前，把物品扔给他 |
| `blueprint` | `{name, x,y,z, 范围和方块选项, supply?, dropoff?, overflow?}`，一次最多 64×64 列 | 照图纸建：先把挡路又允许挖的方块从上往下挖掉，再由低到高放方块。见“图纸” |
| `craft` | `{id, meta?=0, count?=1, recipe?=0, table?:{x,y,z}}`，或 `{grid:[9 格], gives?:{id,meta?,count?}, rounds?=1, table?}` | 手工合成：用身上的材料按配方摆好、取成品。第一种写法按服务器自己知道的配方：`count` 是想要的个数，`recipe` 是 `recipe.find` 里的 `index`。第二种写法由调用方把摆法说出来，见下 |
| `process` | `{machine:{x,y,z}, inputs:[{id,meta?,count}], circuit?, fluids?:[{id,meta?,count}], expect?:[{id,meta?,count}], bus?:{x,y,z}, collect?=false, wait?=180, expectFluids?:[fluid]}` | 用一台 GT 机器加工一批：把原料放进去、看到它开工；带 `collect:true` 时再等它做完，把产物取回来。`machine` 是单方块机器，或多方块机器的主机。`wait` 是收货的任务最多等多少秒（5–3600）。其余见下 |
| `use` | `{item?:{id,meta?}, on?:{x,y,z}, entity?:{uuid,dim}, approach?:"walk"\|"current", side?, hit?:{x,y,z}, times?=1(≤64), every?=4(1–40 tick), sneak?=false, left?=false}` | 右键一下，像玩家那样：手里拿着 `item`（不给就是空手，这时必须给 `on` 或 `entity`），对着空中（不给目标：吃、喝、穿戴、打开它自己的界面）、方块 `on` 或实体 `entity`（会先走过去）。可以指定点哪个面、点面上的哪一点、连点几下。见下 |
| `hold` | `{ticks(1–1200), jump?, sneak?, sprint?, jumpAtEdge?, fly?, toward?:{x,z}, range?=1, y?, above?}` | 按住几个键一段时间，像玩家那样：`jump` 跳（空格）、`sneak` 潜行（Shift）、`toward` 朝一个点按住前进（边走边转向它）：整数表示那一列方块，取它的中心；其他数就是那个点本身（比这旧的身体只接受整数）。不找路、不挖不放，前面有什么就撞上什么。按了会怎样由世界和身上穿的东西决定（穿着开着的直升机背包，按住跳是往上升、按住潜行是往下降）。给了 `toward` 时，`sprint` 按住疾跑键（和玩家一样的条件下才跑：向前、不饿、不在水里），`jumpAtEdge` 在身体还站得住的最后一 tick 按跳（下一步脚下就什么都没有了，不管边缘朝哪个方向），这样助跑和跳过缺口是一个任务。`fly`（true 或 false）先连按两下跳，像玩家开始或结束创造模式的那种飞行一样：只对可以飞的 bot 生效（`BotStatus` 的 `canFly`），不管是什么给的；不能飞时什么也不做。在地上时第一下是起跳，脚离地后飞行才开始。飞行中按住跳上升、按住潜行下降，每 tick 给速度加减 0.15 格，和客户端的做法一样；都不按就悬停，任务结束后也一样；碰到地面时飞行结束。不认识 `fly` 的旧身体会忽略它，结果里也没有 `flying`。到 `ticks`、脚到 `y`（从下往上升到它，或从上往下降到它）、离地高度到 `above`（同样两个方向；0 是落地）、或者离 `toward` 水平不到 `range` 格（最小 0.05）时松手结束。N tick 的任务，键正好按住 N tick：下一 tick 一开始、还没按任何键时结束，排在它后面的任务就在这同一 tick 开始，所以一个接一个的 hold 之间键不会松开（比这旧的身体要晚一 tick 才开始下一个任务，中间那一 tick 没有键按着）。`jumpAtEdge` 只看脚底下有什么；比这旧的身体把身旁的方块也当成地面，挨着方块时不跳。身体最后顶着身旁一个方块时，结果里有 `pushing:{x,y,z,id}`；头顶正上方有方块时（再升 0.05 就撞上）有 `headAgainst:{x,y,z,id}`；带着 `toward` 在地面上潜行、最后一 tick 因为前面地面到头而没有移动时有 `atEdge:true`（游戏不让潜行的玩家走下去）。见下 |
| `attack` | `{entities:[{uuid,dim}…](1–16，同一维度)}` | 按“冲着 bot 来的生物”的规则杀掉列出的生物：把身上最好的武器拿到手里，走过去逐个打到死。动手前先掂量这场架（连同其他正冲着 bot 来的生物），打不赢的不打：任务以 `outmatched` 失败，`detail` 里是掂量的结果（`margin`、`secondsToKillThem`、`secondsToBeKilled`、`health`、`hit`、`weapon`、`theirHitsGuessed?`）。玩家会被拒绝（`invalid`）。其他失败：`not_found`（没有一个加载着且活着）、`wrong_dimension`、`out_of_reach`（30 秒内找不到走到任何一个攻击距离内的路）、`denied`（服务器连续三次拒绝对其中一个的攻击）、`stuck`（5 分钟没打完）。反射占用身体期间照常运行 |
| `wait` | `{ticks}` | 原地等待 |

规则和边界：

- **挖**：走原版挖掘流程，时间、工具耐久、掉落都照算。自动选背包里最快的工具，但不用一次挖多格的工具（配置 `excludedTools`：匠魂锤、挖掘铲、伐木斧等），它们会波及任务范围之外。
- **只挖机器人看得见的方块**：在够得着的范围内，而且沿视线看向它的某个面时除了它自己没有别的东西挡着，和玩家挖准星所指的方块一样。同一项工作里挡在前面的方块先挖。游戏本来就允许被别的方块顶替的东西（雪层、高草）不管有没有点名也先挖；这些列在结果的 `clearedInFront:[{x,y,z,block}]` 里，不算进 `removed`。工作没点名的其他东西一概不挖：铁轨、火把、拉杆都不挖。否则机器人走到看得见它的地方。从哪里都看不见的方块（挡在它前面的方块不在这项工作里）按到不了跳过，原因里会说明。走路时为开路而挖的方块不受这条限制。
  没有合适工具时，一挖就碎的东西（雪、草）徒手挖，石头之类则以 `no_tool` 失败，消息写着方块要的工具类别和等级、身上每件工具为什么不行（不是这一类、等级不够、一点进度都没有），`detail.needs` 同 `bot.probe`。区域任务碰到这种方块跳过时，原因里也写着要的类别和等级。身上没有任何东西能在这个方块上挖出进度时，身体在下结论之前仍然像玩家那样先打它一下，因为有的方块对这一下本身有反应（OpenBlocks 的坟墓把里面的东西还给主人，之后徒手就能挖掉），打完再重新看一遍工具。
  不动带数据的方块（箱子、机器）、液体、基岩和紧挨岩浆的方块，记入 `result.skipped`。
- **放**：必须有相邻的方块可以依附，够得着，自己不能站在那一格。没处依附的记入 skipped。
- **贴着指定的邻格、朝指定的方向放**（`place` 每一格的 `against` 和 `look`，`fill` 整个盒子的同名参数；不和 `blockMeta` 一起给）：给朝向由放法决定、又不记在 meta 里的方块用。`against` 是点哪个邻格：这一格的 `below`、`above`、`north`、`south`、`west`、`east`。`look` 是点的时候脸朝哪边：`north`、`south`、`west`、`east`，离水平 70° 以上是 `up` / `down`（离 65° 那条线不到 5°、或者离两个方向的分界不到 10° 的都不算，这样没站在格子正中也能放出要的）。身体找一个站位：够得着那个面上的一点、那个面朝着眼睛、从那里看过去是这个方向；走过去，蹲着点。要点的邻格还没有的先放一放，别的方块放下以后再试；最后放弃的带着原因进 `skipped`。走之前身体先看能点到的那些站位：没有一个有地面（脚下是整块方块、格子里是半砖、或者是水），bot 又没有可以垫脚的方块或者不许垫，就不去找路，这一格马上带着原因进 `skipped`，原因里写着脚得在哪些高度（`nothing to stand on for it: the click on the block above it can only be made with the feet at y 70 to 74, and no place within reach at those heights has a floor; …`）；任务里别的格子还走得到时先做它们，因为它们放下的方块可能就是那块地面。结果里有 `cameOutAs`：`[{x,y,z, block:"id/meta", front?, connections?}]`，最多列 32 个这样放的方块（`cameOutAsNotListed` 是没列的个数）：`front` 是格雷科技机器正面所在的面，`connections` 是格雷科技管道、线缆接上的面。没有这些字段的旧身体会忽略它们、照老样子放；它的结果里没有 `cameOutAs`，可以据此分辨。
- **放成指定的 meta**（`place` 的 `blockMeta`、`blueprint` 里朝向由放法决定的方块）：游戏里决定的是方块自己的两段代码。先是 `onBlockPlaced`，看点的是哪个面、点在面上哪一点（原木顺着点的那个面的轴；台阶和楼梯点在侧面上半是倒的）——身体对任何方块都原样调它；再是 `onBlockPlacedBy`，看放的人：朝哪看（楼梯往远离人的方向升，熔炉、箱子正面朝人），活塞、发射器还看人站得多近多高——这一段身体认得原版的那些方块类，所以也认得继承它们的方块（各个 mod 的楼梯）。方块类自己另写了这一段的，身体预料不到：照平常的放法放，放完对照，不对就记在 `cameOutDifferent` 里（见结果）。
  - 玩家放的时候视线就是从眼睛到点的那一点的方向，所以身体先算出哪几种点法（点哪个邻格的哪个面、上半还是下半）能放出这个 meta，再走到一个站位：够得着、点的那个面朝着眼睛、从那里看过去的方向给这个 meta（离两个方向的分界至少 10 度）。站好以后转头、蹲着点。
  - 哪种点法都放不出来：记入 skipped，原因写着放出来会是哪几种（`no click gives /9 with minecraft:spruce_stairs:0: placed in this cell it comes out as /0, …, /7`）。能放出来、但要点的那个邻格没有方块：原因写着要点在哪（`to come out as /8 it has to be placed by clicking the upper half of the side of a block north, south, west or east of it; or the underside of the block above it; there is no such block there`），像没处依附一样，别的格放好以后再试一遍。找不到那样的站位：原因写着要朝哪看、站在哪边（`unreachable: found nowhere to stand that is in reach and gives /2 (looking south as it clicks, so standing north of the point it clicks)`）。那一格已经是同一种方块、meta 不对：不动它，记入 skipped。
  - 点同一种台阶的上表面（或上半台阶的下表面）在游戏里是把两块合成一个双台阶，这种点法不算。
  - 实测（测试服）：一条一格宽、两边是墙、下面悬空的梯道里，四级云杉木楼梯 `blockMeta 2`（往南升）四级都是 /2；平地上四级 /0、/1、/2、/3 各是各的；原木 /4 点了它西边那块石头的侧面；云杉原木 /5 不给 `meta` 用了 `log` 1；只有地面时上半台阶 /8、倒楼梯 /4 记着要点侧面上半或上面那块的底面。
- **服务器自己的保护**：原版服务器会不出声地丢掉玩家对它保护的方块的点击、挖掘和对着它的放置（没有事件，什么都不变，该开的界面也不开）。身体在每一次右键、挖、对着方块放之前先问服务器（`isBlockProtected`）；受保护就不点出去，这一下以 `denied` 收场：任务失败，`screen.open` 返回错误。消息写明是什么、多大范围，`error.detail.protection` 是同样的数：`{x,y,z, by:"spawn protection", spawn:{x,z}, range, x1,z1,x2,z2}`——被拒绝的那一格（放方块时是对着放的那一格），主世界里离出生点 `range` 格以内（x、z 两个方向里大的那个）、所有高度；服务器有 op 时，不是 op 的玩家在这里点、挖、放都被拒绝。`by` 是 `"the server"` 的，是服务器拒绝了、但不在出生点那一块里（别的 mod 改了规则）。实测（测试服 spawn-protection=1，出生点 (-136, 154)，范围 x -137..-135、z 153..155）：打开那里的部件加工台、空手右键、左键、挖、对着那里的方块放、往那里的箱子里放东西都以 `denied` 收场，都在 0.6 秒内；`fill` 跨进这块时外面的两格照放，碰到里面的那一格停下。
- **走路时**先找不改动地形的路；确实走不通才挖开或垫脚。挖开、垫脚只为一条能走到目标的完整的路：找不到完整的路时，不改地形的半截路照走（走近了再找），要改地形的半截路只有能近 8 格以上才走（原来会为了近一两格从门边挖下去、在别人的地基下打洞）。
- **走路时**，并且只在任务的 `dig` 允许挖路的情况下，只会自己挖开“天然方块”（mod 配置 `naturalBlocks`：泥土、草方块、沙子、沙砾、雪、树叶、花草等；不含石头和木头，因为人也拿它们盖房子）和任务指定要清掉的区域内的方块，不会为了抄近路拆别的东西，也不会挖掉本任务刚放下的方块。
  够不着高处时会用填充方块（配置 `fillerBlocks`：泥土、圆石等）垫脚往上搭；去箱子存取的路上不垫脚，免得把货用掉；`goto` 给 `climb:false` 时也不垫。
- **楼梯、梯子**：楼梯当作能站上去的方块，一级一级跳上去（真人一样，头顶要有空：从一级迈到下一级时，脚下这一级上方第三格不能有东西）。梯子和藤蔓能上下：进梯子格，朝它贴着的墙推着往上爬，到了旁边有地板的高度跨出去；从楼板的洞口下到梯子上，松手往下滑。只有梯子（下面悬空）的格子不算到达的地方。
  方块形状按游戏物理实际碰撞的盒子判断（`addCollisionBoxesToList`），不读方块的边界缓存：原版楼梯被任何东西做过一次射线检测（玩家指着它看、生物看人）以后，同一种楼梯的边界缓存就常常是一个八分之一块（有实体碰到楼梯时才暂时恢复），原来据此把楼梯当成站不上去的障碍，时好时坏（意见簿 f18/f19：门口的台阶被认错，进不了屋，从门边挖下去钻到了地基下面）。
- **捡物寻路**：目标是玩家拾取查询范围与掉落物碰撞盒相交（玩家身体横向扩 1 格、上下扩 0.5 格），不是地图点的高度容差。物品移动后重新找路；物品合并消失不算拾取，`pickedUpStacks` 只数游戏确认给这个玩家的拾取。捡物可以沿水柱上浮、松开跳键下沉；普通走路任务仍只找水面路线。非无敌玩家在水下剩余空气低于 80 tick 时以 `interrupted` 停下，消息写明仍在水下，没有自动返回水面；死亡仍按通常规则中断。
- **树**：够不着的树叶和上面的雪直接跳过（`foliage out of reach`）。
- **`dropoff` / `supply`** 是箱子坐标 `{x,y,z}` 或坐标数组：背包满时自动去 dropoff 卸货（留下工具、食物和一组垫脚方块），`clear` 和 `flatten` 结束时再卸一次；材料不够时自动去 supply 取。
- **`overflow`**：背包满又没给 dropoff 时，`"fail"`（默认）以 `inventory_full` 失败，`"leave"` 继续挖、把掉落物留在地上。
- **`flatten` 的填充材料**按 `fillItems`（默认是配置的 `fillerBlocks`）的顺序，用背包里有的第一种；挖出来的泥土、圆石会被捡回来用上。坑比 `maxFillDepth` 深的列不填，记入 skipped。
- **箱子**：空手右键打开箱子界面，用 shift 点击转移。点击被领地保护之类拒绝时以 `denied` 失败。
  点击没被拒绝却没有界面的储物方块（桶）按漏斗的方式存取。
- **ME 终端**（Applied Energistics 2）：`deposit` / `withdraw` 的 `container` 给终端所在的方块（电缆）。不用给 `side`：身体认出终端在哪个面，走到那一面前面，右键那个面打开终端（给了 `side` 就点给的那个面）。终端里网络的东西是一张列表，不是格子：客户端点列表里的一项时发给服务器的是“这种东西、怎么点的”，身体直接做服务器收到这条消息时做的事，所以网络自己的规则（耗电、安全权限、一下拿多少）都照旧。取：够一组的 Shift+左键一组进背包；不足一组的左键拿起一组、在自己格子里放下要的个数、剩下的左键放回列表。存：整组的在自己格子上 Shift+左键；只存一部分的拿起这一组、留下的右键一个个放回原格、其余左键放到列表上（要存的更少时反过来，右键一个个放到列表上）。数量精确到个。结果同普通容器：网络里不够是 `done` 带 `missing`，背包满是 `inventory_full`，网络存不下是 `container_full`（没进去的还在身上）。终端是黑的（没电、没频道）以 `denied` 失败并写明，什么都不动。网络有安全终端而这个玩家没权限时：合成终端、样板终端右键后不打开，以 `denied` 失败；普通终端打得开、列得出，但点了不给，一样都没取到时 `withdraw` 以 `denied` 失败，`deposit` 以 `container_full` 失败（消息写明可能是存不下、也可能是没权限）。`haul` 不给 `items`（搬空来源）时来源是终端以 `invalid` 失败：一个网络不这样搬空。还没做的：流体、下单合成；无线终端走 `container:{item:{…}}` 的写法身体认得出它的界面，但没有实测过；有安全终端时的权限也没有实测过（验证范围见 `docs/QA_AE2_TERMINAL.md`）。
- **抽屉**（Storage Drawers）按玩家的方式用：站到正面，左键拍出一组或一个，右键把手里的东西放进去；数量精确。身上某一种东西要全部放进去、又不止一组时，放完第一组马上再点一下（双击），剩下的同类一次全进去；只放一部分时仍是一组一组放。
  `deposit`/`withdraw`/`haul`/`supply`/`dropoff` 的箱子位置都可以是抽屉。封箱的抽屉、被保护的抽屉以 `denied` 失败。
  往抽屉里放：已经装着同一种的那格优先，其次是还没指定物品的空格；都没有就算放不下。
- **`blueprint`**：
  - 不给 `clear` 时一块都不挖；挡着的位置跳过，留在结果的 `blockedBy` 里。带数据的方块、液体、基岩在任何情况下都不挖。
  - 像玩家那样放，`place`、`fill`、`flatten` 也这样挑格子：站在哪儿，就把够得着、旁边有方块可点的格子都放了，先放低的，从下面、旁边、上面都可以。够得着的放完了，就做一次寻路，走到能放剩下的格子里最近最低的那些（一次最多 24 格）的地方。它可能把自己围在地板、墙或屋顶里面；收尾可能换站位，最终位置以实际结果为准。
  - 材料不够时去 `supply` 取（一次按接下来要用的顺序尽量多拿）；哪种都取不到的，先跳过继续放别的，最后以 `no_material` 失败，`error.detail.missing` 列出每种缺多少。没给 `supply` 也是这样。
  - 挖出来的东西背包满时送去 `dropoff`，建筑材料留在身上。
  - 结束时（成功或失败）结果里有 `now`：`{cells, done, toPlace, byHand, blocked, extra}`，以及各最多 8 项的 `materials`（还缺的）、`byHandBlocks`、`blockedBy`、`extraBlocks`。
    够不着又没有垫脚方块时带 `needsClimbingBlocks:true`。
  - （`place`、`fill`、`flatten` 也一样。）一次寻路对它的那些格子都找不到路时，这些格子按寻路给的原因记在 `skipped` 的 `unreachable` 下。连着 3 次这样、中间一格也没放上，剩下的格子不再去试，记在 `"not tried: no way was found to any of the 72 nearest and lowest cells before these"` 下：换个地方站（比如先走到屋顶上），或者允许垫方块，再跑一次。
  - 重新执行会接着做：已经对的格子不动。
- **`craft`**：
  - 材料和工具必须已经在身上（先 `withdraw`）。普通耗材按整批轮数预检；实际携带物声明有合成返还时只预检一轮，不按矿辞名字猜可复用次数。每轮只摆一份、正常点击取一次成品，走游戏真实的消耗/返还逻辑，取回余料后重新检查下一轮。工具中途损坏或返回了不能再用的物品时以 `no_material` 停下，`error.detail.missing` 列下一轮差多少（格式同 `recipe.find` 的 `ingredients`），已经做出的保留、材料和耐久不恢复；开工前普通耗材不足时列整批差多少。
  - `2x2` 的配方在随身的合成格里做，不用走动。`3x3` 的要工作台：`table` 给位置，不给就找 48 格内最近的（原版工作台、匠魂的合成站都行；任何界面里有 3×3 合成格的方块都可以用 `table` 指定）。附近没有时以 `invalid` 失败。
  - 合成站的格子里有别人摆的东西时不动它，以 `invalid` 失败。
  - 摆好以后出什么由游戏说了算：出来的不是要的东西时把材料收回、以 `invalid` 失败。
  - 结果 `{crafted, rounds, requestedRounds, item:{id,meta,name}, freeSlots}`，`crafted` 是实际取出的成品个数，`rounds` 是已经完成的轮数，`requestedRounds` 是本批要求的轮数；运行中、失败和取消时也保留已完成的部分。`count` 仍是成品数，向上取整成轮数（每轮出 2 个、要 5 个就做 3 轮共 6 个）。
  - **`grid` 写法**：`grid` 是 3×3 格子一行一行数的 9 格，每格是 `null`、`{id, meta?}`（不写 meta 是任何 meta 都行）或 `{ore:"plateSteel"}`（这个矿物辞典名下的任何一种，工具也这样写，如 `{ore:"craftingToolHardHammer"}`）。大脑的配方册里有序合成的每格带的 `g` 就是这里的下标；无序合成随便摆。**东西照给的格子原样摆**：右边、下面空着的列和行不算（所以只占左上 2×2 的配方不用工作台），左边、上面空着的列和行是配方的一部分，不会被挪掉。这个包里的黏土铸模全是“空白黏土铸模 + 小刀”，出哪一种只看两样东西各摆在哪一格。
    只占左上2×2的就在随身合成格里做。`rounds`是做几轮（1–64）。`gives`是预期成品；另给count（一轮产量）时，服务器可将NEI显示例子的damage0与同产物身份/数量/NBT、同布局及其余约束的原生配方核对，只恢复原生明确声明的耐久wildcard，不泛化“所有工具忽略damage”。最终仍由游戏实际配方和产物判定。缺料时可有carriedIncompatible，列身上同物品却不符合要求状态的栈。
- **随身的包当容器**：`deposit` / `withdraw` 的 `container` 除了位置，还可以写 `{item:{id,meta?}}`，意思是“我身上这件东西右键打开的那个界面”（背包一类）。不用走路；包本身不会被放进它自己里面；`deposit` 这样用时必须列出 `items`。身上没有这件东西是 `no_material`；右键后没有界面打开是 `invalid`。
- **`use` 对实体**（新增，旧的 `on` 方块含义不变）：
  - `entity:{uuid,dim}` 来自实体查询，与 `on/side/hit` 互斥。手持仍由 `item` 指定，不给为空手；默认右键，`left:true` 为攻击。`times/every` 对两种按钮都有效：攻击 `times:2` 就是两次攻击，不是自动战斗。只按明确次数点击，不选敌人、不自动追杀。
  - 每 tick 重找 UUID、每次点击前复查目标维度、存活、真实位置和触及距离。移动目标会重规划走近，遵守普通寻路与保护；最多累计接近 60 秒。按生存客户端的实体触及范围（眼睛到目标可见点 ≤3 格），不利用服务器更宽松的收包距离；攻击还先走到实体脚距2格内（GTNH的Battlegear2把空手攻击限为2.3格），再交给真实攻击事件决定。方块或前景实体挡住不隔空点。
  - 动作走玩家的 `C02PacketUseEntity`，由游戏的 `interactWith/attackTargetEntityWithCurrentItem` 执行；Forge `EntityInteractEvent/AttackEntityEvent`、伤害、PvP、领地保护、工具耐久、物品消耗与自然掉落照常。身体不改羊的剪毛标志、不直接生成羊毛、不发奖励。游戏不允许攻击的掉落物/经验球/箭/自己会如实拒绝，避免发无效包被踢。
  - `not_found`：目标不再已加载/存活（可能消失、死亡、离开已加载区块）；`wrong_dimension`：bot 与选定维度不符，或目标已到另一已加载维度；`out_of_reach`：找不到够得着且能看见的站位，附寻路原因；`stuck`：60 秒接近仍没追到；事件被取消为 `denied`。失败结果仍保留已尝试的次数和观察，绝不改用另一只同类动物。
  - 结果 `{clicks,entityEvents,left,used,note,entityBefore?,entityNow?,newNearbyDrops:[Entity…],gained?,lost?,heldBefore?,heldNow?,openedScreen?}`。`entityBefore` 是第一次点之前、`entityNow` 是结束时的观察，`newNearbyDrops` 是点击前后附近4格内新出现的物品实体（不是凭空算出的奖励，也不保证还留在原处）；`gained/lost` 为背包变化。`done` 只表示请求的点击尝试结束，**不等于剪毛/喂食/伤害一定发生**：看前后 `state`、消耗、掉落；事件被取消会失败，没变化不捏造原因。最后一下杀死目标可完成，目标在还有下次点击时消失则失败。打开界面时停止余下点击并关掉界面。
  - 实测（GTNH测试服，真大脑＋脚本模型，`brain/test/live-entities.ts`）：50格外观察到红羊，羊又移动约3格后仍追到同一UUID；剪毛 `sheared:false→true`、红色不变、自然掉2个红羊毛（meta14），再剪不再掉；喂小麦消耗1、`inLove:true`；空手攻击牛正常事件1次、生命10→9。不存在目标0点击 `not_found`；同UUID玩家从主世界到地狱后，旧目标0点击 `wrong_dimension`。修攻击距离前，3格准星内的空手攻击被Battlegear2事件拒绝、生命不变，身体如实 `denied`，没有绕掉事件。
- **`use` 对方块/空中**：
  - `approach:"current"`只用于on方块：从当前真实眼位检查指定side/hit的距离和视线，够得着才点，否则立即失败、不移动。默认walk累计接近最多60游戏秒；已有悬停站位能触及可见点则直接用，需要走近却持续空中3秒则失败。失败不自动降落或关闭飞行装备，燃料可能继续消耗。
  - `left`与`clicks`在准备失败时也存在，0次不虚构右键或旧身体版本。空手操作先找空快捷栏；没有则用原生容器数字键交换把手持物挪到空携带格，真无空间才inventory_full。
  - `fluidContainer.worldFill:"block_click"`表示已确认的IC2空单元原生世界装液入口需要点到实心方块；filledIs只表示注册表有装满形态，不证明空气点击会填充。深水crosshairNone时空单元可无变化、桶可成功；浅水能命中底面时空单元能装水。
  - 这是玩家用东西的通用办法，做了什么由那件物品自己决定，所以结果只报看得见的变化：`{used:"名字", gained:[{id,meta,name,count}], lost:[…], openedScreen?, health, food, freeSlots}`。`gained`/`lost` 是背包里多了、少了什么（吃掉的食物、穿到身上去的装备会出现在 `lost` 里）。
  - 吃喝这类要举着一会儿的，会等到用完（最多 8 秒）。
  - 右键打开了界面的（背包）会被马上关掉并带 `openedScreen:true`；要往里放、往外拿，用上一条说的 `deposit` / `withdraw`。
  - `sneak:true` 是蹲着右键，有些东西蹲着用是另一个意思（比如穿到身上而不是打开）。
  - **点哪里**（只在给了 `on` 时有意义）：`side` 是 `down`/`up`/`north`/`south`/`west`/`east` 之一，指方块的哪个面。`hit` 是点在方块里的哪一点，三个数各 0–1、从方块最低的角算起，和游戏自己发的一样；不给是那个面上看得见的一点（先试正中间）。只认正面、按点的位置分格子的方块（抽屉的每一格、面板上的按钮）靠这两个参数。
  - **看得见才点**（右键）：玩家只点得到看得见的东西，所以身体先走到看得见那个面的地方：4.5 格内（客户端准星够得着的距离）、面朝着眼睛、眼睛到那一点中间没有别的方块（液体看得穿）。不给 `side` 时点看得见的那个面（先试上面）。找不到这样的地方时照旧走到够得着的地方点（给了水平的面是那个面的正前方，走不到就 `out_of_reach`），结果带 `faceUnseen:true`：点击隔着挡在前面的东西也到了（服务器收），但东西自己沿视线做的事（桶倒水、装水）碰到的是挡在前面的东西。左键不变。
  - **点方块没起作用时再对着视线用一次**：玩家的客户端右键一个方块，自己判断这一下什么都没做成时（方块没反应、手里的东西不是对着方块用的），紧接着把手里的东西“对着空中”再用一次。桶装水、倒水，吃喝都靠这一下：桶对着方块点没有任何作用，倒水装水是这一下里桶自己沿视线找到的。身体照做：拿着东西点完方块，点之前和点完看得见的东西（身上的东西、手里那件的数据、点的那一格和手里方块会进的那一格、有没有开界面、有没有在吃喝、点的方块存的数据）全都没变，就再对着空中用一次。结果里 `alsoInAir` 是这样用了几次，`looking:{x,y,z,side,block}` 是第一次时东西自己沿视线看到的第一个方块或液体源方块（5 格内），什么都没看到是 `lookingAtNothing:true`。以前身体不做这一下：拿空桶点水源、拿水桶点地面都没有任何反应（意见簿 f24）。
  - **对着液体**（`on` 是水、岩浆这类）：没有哪一下点击能瞄准液体，客户端的准星看穿液体。玩家装水是看着水面右键：准星落在水后面、下面的实心方块上（或者够得着的地方什么都没有），点那个方块没起作用，桶或单元沿视线找到液体源方块装进去。身体照做：走到看得见那一格液体的地方（看的是液体本身：中间的液体源方块会挡住视线，流动的液体不挡），看着它看得见的那个面（不给 `side` 先试上面；那个面上先找一点，看着它时准星穿过液体、在 4.5 格内落在一个方块上，比如液体下面的底、后面的墙；没有这样的点才看一个只看得见的点），右键准星下的方块（没有就只对着空中用），没起作用再对着空中用一次。结果不带 `side`，带 `lookedAt`（看的是哪个面）、`liquid:{fluid, name, source}`（`source:false` 是流动的液体，桶和单元只装得了源方块）、`crosshair:{x,y,z,side,block}`（右键点到的是哪个方块）或 `crosshairNone:true`、`fluidContainer`（手里那件在游戏的流体登记里装这种液体是什么：`filledIs:{id,meta,name}`；它自己存流体的带 `holdsFluidItself`；都不是 `none:true`）。找不到看得见它的地方以 `out_of_reach` 失败，消息写着；它上面一格是同一种液体时还写着这一格在液面下面。液体点完以后可能流回来，看 `blockNow`。实测（正式服存档的副本，意见簿 f24 的两格水源）：空桶点 (-484,62,79) 装满一桶，那一格变成流动的水；空单元点 (-524,62,30) 8 下：那格水的西面埋在沙砾里，身体看着它的上面，第一下装成一个水单元，那一格水被取走、没有流回成源方块，后 7 下什么都没有；修以前同样两下都没有任何反应。准星为什么要落在方块上：IC2 的单元只在点到一个方块时装液体（它没有对着空中用的动作），点空中什么也不做。实测（测试服）：一格墙洞里的水源，上面是石头，站在 4 格外看它朝向自己那一面的中间，准星穿过水落在 4.5 格外的后墙，够不着，单元对着空中用、没装上；改成看那一面的下半部分，准星落在水下面的底上，装上了。拿水桶点坑底的上面，水倒进坑里。
  - **连点**：`times` 是右键几下，`every` 是两下之间隔几 tick——就是玩家按住右键。手里的东西中途用光了，后面几下照样点（手里是空的）。中途打开了界面就不再点。例：手里拿着一组东西对抽屉正面 `times:2`，第二下是“双击”，身上所有同类的都放进去。
  - 结果里多 `clicks`（实际点了几下）和 `side`（点的是哪个面）；空手时 `used` 是 `"an empty hand"`。
  - **手里是方块时**（以及点完那一格变了时），结果里还有 `placeCell:{x,y,z, before, now, clicked?}`：手里的方块会进的那一格，点之前和现在是什么。游戏放进的是点的那个面外面的一格；点的方块自己一碰就让开（草、薄雪、藤蔓）时是它自己那一格（`clicked:true`）。拿着方块点了、那一格没变时，`notPlaced` 照游戏放方块前自己做的检查依次写明是哪一条没过：点的方块有界面、又没蹲着时点击给了它（它打开了界面，蹲着点才是对着它放）、那一格被什么占着、机器人自己站在那一格里（服务端检查时不算放方块的人，会放行；拦下它的是玩家自己的游戏，身体同样拦下，点击仍然会给到点的那个方块）、有别的什么站在那一格里、方块自己的规矩说它不能立在那里（梯子要贴着实心方块、火把要有地方挂）、服务器或别的 mod 拒绝了，都不是时照实说看不出原因。实测：意见簿 f16 那一下（拿着梯子点墙的西面），梯子其实放进了西边那一格，以前结果只写着“点的那一格还是混凝土”，模型以为放了个空。对着方块点的，还有 `blockBefore`、`blockNow`（`注册名/meta`）：点之前和现在那一格是什么，方块变了、没了都看得出。那一格有方块实体（机器、箱子）时还有 `dataChanged:[{key, was?, now?}]`：它自己存的数据（NBT，摊平成 `mFacing`、`gt.covers[0].d` 这样的路径）里点完以后变了的值，最多 30 个（多的数在 `dataChangedMore`）；点之前两 tick 里就在自己变的（进度、电量）不算，去掉了几个写在 `dataMovingLeftOut`。实测：扳手点输出总线上表面中间 `mFacing` 5 → 1。
  - 实测：凿子左键结构混凝土，凿子界面输入格里放着 /3 时那一格变成 /3；输入格空着时是同组下一种（/7 → /8）。
  - **`left:true` 是左键**（要给 `on`）：按下马上松开，像玩家点一下。对按下有反应的东西照样反应（拿着凿子左键方块就是在原地凿成凿子里选好的样子；一碰就碎的方块会碎），要挖一会儿的方块不会被挖掉。空手左键可用快捷栏空格，或通过原生换格把手持物移到背包空格；均没有才是 `inventory_full`。结果始终带 `left`与实际 `clicks`。
- **`process`**：
  - `machine`可尝试能打开容器并识别输入/输出的方块，不保证任意特殊界面都适用。GT单方块和多方块可读状态；其他机器通过真实槽点击投料、观察内容变化、取产物，未观察到变化时不能断言是哪项条件缺失。
  - 监测与相邻输出容器基线在第一下投料前建立，投料期间逐tick观察GT运行，避免高速配方在关界面前做完而误报没开工。快照显示有电且idle不是“配方必错”的证据。
  - 发生回收时结果追加 `returnedInputs`（实际取回）、`inputsNotReturned`（投进去但未取回，可能消耗、外送或仍在机内）、`returnFailure`（回收未完成的具体原因）。结果不再无条件承诺“原料已退回”。
  - **零新增输入**：`inputs:[]` 且无 `fluids` 时，只观察既有加工并限量收货，不会新开一批、不改电路、不拿原料格（模具）。`expect` 有数量时只取对应产物格种类、至多指定数量；没给则只观察。读不到运行配方的机器拒绝此模式。正在制作的物品与 expect 不符会失败，不因机器有活动就当作指定配方完成。机器空闲或到 wait 上限时结束：带 `collect` 且 expect 非空、尚未取齐时，以 invalid 失败，保留实际取回和缺少数量；expect 空的纯观察仍可 done；不带 `collect` 只观察快照（看见机器在加工或已有产物就结束），什么都不取。
    - 结果 `{put:0,observedExisting:true,startedByTask:false,alreadyWorking,existingOutputs,outputs,observedRounds,observedMade,requestedOutputsCollected?,missingOutputs?,stopReason?,timedOut?,making?,machine?,fluids?,note}`。existingOutputs 是到场时已有产物；observedRounds/observedMade 只是观察期间见到的完成，不是任务所属批次或请求轮数的证明；outputs 是实际取回、可能包括已有的成品。界面仅能整组/半组取，最小一次超过尚需数量时不碰那组，以 invalid 失败，带 `pickupLimited:{minimum,wanted}`（例如 5 个要 2 个，最小一次是 3；4 要 2 可以右键取半组）；不把多余放进机器原料格。所有输出槽取货现都遵守这个原生最小取量边界；普通可回填槽位则用真实鼠标暂存/逐个放置精确取量，不再先多取再把余量退进原料格。此模式不带原 `rounds/made/left` 字段，不倒推出到场之前做了几轮；外送或漏看不补算。`requestedOutputsCollected` 仅表示期望取回数量够了；`missingOutputs` 列未取齐的种类和数量，`stopReason` 为 `machine_idle`（机器已停）、`wait_limit`（等到上限）或 `pickup_limited`（原生最小取量超过尚需数）。换输出总线前保留 pickupLimited 证据；其他总线仍没补齐就失败，不因为换了 trip 丢证据而继续空转。`leave:true` 是见到既有加工/已有产物就结束观察，不收货、不说本任务启动了机器。
  - 原料必须已经在身上。模具、模头这类“放进去但不消耗”的东西列进 `inputs`（数量 1），可以带 `stays:true` 说明它不消耗（放下就走的那一批做完时，原料格里剩着它不算没做完；不带的话要等它被取走）；做完后尝试取回本批未消耗的部分，实际多少看returnedInputs；机器里原来就有的不动。
  - **取回只取自己的**：不管是做完、没开工还是做了别的，身体从原料格里取回的只是它这次放进去的那几种、每种至多放进去的数；原来就在里面的（别人留着的模具、模头）不动。实测：压模机原料格里先有一个别人的模头（杆），放 1 个圆石没开工，取回的只有圆石，模头（杆）留在机器里（以前是一起拿走了，意见簿 f1）。
  - **没放全**：有的原料放不进去（格子被别的东西占着、身上不够）时，结果里多 `notPut:[{id,meta?,name,count,carried}]`（哪样少放了几个、身上现在还有几个）和 `inputSlots:[{id,meta,name,count}]`（放完那一刻原料格里有什么，挡着的多半就是它们）。机器照样拿放进去的开工的，`making` 写着它开工做的是什么。实测：进阶压模机 II 两个原料格一个被别人的模头（杆）占着，2 个钢锭和自己的模头（板）只放进去 2 个钢锭，`notPut` 是那个模头（板）（`carried:1`），`inputSlots` 是模头（杆）和 1 个钢锭（另一个已经被机器拿去开工了：做的是钢杆）。
  - **产物是流体的配方**（流体提取机把钢板化成熔融钢）：没有物品可取，但机器的罐（多方块是输出仓）里的东西变了，就算做成了；结果带 `note` 和 `fluids`（现在罐里有什么）。流体留在原处，怎么送到下一台机器是另一回事（机器界面上的自动输出开关、管道、单元）。
  - **方块排队、忙机检查与 `override`（协议 4）**：
    - `process` 在机器上排队取号（多方块按主机计，覆盖全部总线和仓）。投料后机器保持批次占位（`how:"batch"`），直到机器空闲满 100 tick（5 秒）且输出物品与输出流体均已清空，超时兜底为 `clamp(运行 tick + 60 秒, 2 分钟, 15 分钟)`。若之前有机器人的占位已超时，结果带 `lapsed:{bot, ticks}`。
    - 不带 `override:true`：机器存在任何 `feeds`（开放输入面上的管道/导管/漏斗，或任意面上处于允许输入模式的供料覆盖板）时立刻以 `machine_busy` 失败；机器正在跑别的配方或输入格有其他物品（包括留着的模具）时默认等待空闲清空（带 `failIfBusy:true` 则立刻以 `machine_busy` 失败）。编程电路本身不算忙。
    - 带 `override:true`：轮到自己时按原样直接投料（绝不插队），并在结果的 `busy` 里回报当时什么在忙。
  - **编程电路**用 `circuit`（1–24，0 是清掉）：像玩家点机器界面上的电路格一样直接设，不需要身上有电路。协议 4 起，原来的电路号被记下并在机器人收货时尽力恢复（`collect:true`，或 `collect:false` 后回来取货时），走开后或已被其他机器人/玩家接手时不再远程改动（`machine.circuit` 事件仅由 v4 之前的旧身体发出）。单方块机器设在机器上，多方块设在输入总线上。没有电路设置的机器（总线）给 `0` 照常加工（本来就没有电路）；给 1–24 是 `invalid`，什么都不放。走到机器跟前、放原料**之前**先设好（先放再设的话，机器会先拿刚放进去的料按原来的电路开工：实测卷板机原来是电路 1，放 9 块黑曜石板要做致密板（电路 9），先做出了黑曜石箔）。
  - **做的不是要的东西**：给了 `expect` 时（不只是多方块），GregTech 机器被看见在做的东西（`making`、`made`）一样都不是 `expect` 里的，任务就不是 `done`：一看到它在做别的，身体马上把还在原料格里的、它放进去的东西取回来（只取它放进去的那几种、至多放进去的数；原来就在里面的模具这类不动）；带 `collect` 的再等手上那一轮做完、把产物格里的取走，不带的不等；电路恢复原样；以 `invalid` 失败，`error.message` 写着它做了什么、要的是什么、带着几号电路（是不是这个任务设的），`result` 同下（`outputs` 里是取回来的原料和产物，`made`、`elsewhere` 是做了什么、去了哪）。放料前机器已经在跑配方的（别人的料、管道送来的），看见的头一个配方可能是那个，这时不提前取回，只在结束时比：做出来的里面有 `expect` 的就算数。实测（测试服，照正式服那台进阶组装机 II 的设置：电路 1、物品自动输出朝西接着箱子）：2 铁杆 + 4 铁环要做车轮、不清电路，开工的是“铁杆 + 电路 1 → 铁栅栏”；修之前 `done`、取回 4 个铁环、2 根铁杆做成 2 个铁栅栏进了箱子；现在 `invalid`，第一轮的 1 根铁杆做成铁栅栏，4 铁环 1 铁杆取回；电路给 0 时做出 2 个车轮。压模机里先有别人的模头（杆），放 2 个钢锭 + 自己的模头（板）要做钢板：原料格只有两格，模头（板）没放进去，机器拿钢锭做了钢杆——`invalid`，取回 2 根钢杆和没用上的 1 个钢锭，别人的模头（杆）留在机器里。
  - 结果里的 `making`（有就带）：机器开工后正在跑的那个配方要出的东西，身体看见它在跑配方时从机器里读的。别的东西进了机器（管道、覆盖板送来的），或者它带着别的电路，这里会和要的对不上。配方短到两次查看之间就做完的，读不到，不带。只在看见机器真的在跑配方、或者放进去的原料已经被拿走时才算开工（机器做完一个配方后“工作中”的标记还会亮一会儿，单看它会误以为开工了）。
  - **多方块机器**：优先输入总线（有几个时挑空格最多的，或用bus指定）、输出总线。没有输入总线且未点名bus时，可尝试控制器本身明确的输入/输出GUI（如焦炉）；没有可点击输入/输出的控制器拒绝，不退到直接写IInventory。没有输出总线时读控制器产物槽。
    - `fluids`：身上装着流体的单元，放进第一个输入仓让它倒空，空单元取回；仓装不下的满单元也取回，不算倒了。配方要的流体如果已经由管道接好，就不用给。
    - 输出总线自己不留东西（它会把东西推给旁边的箱子，或被管道抽走）时：给了 `expect` 就去它推往的箱子（`passedTo`）里把 `expect` 列的产物取回来；没给就以 `done` 结束，`outputs` 为空，带 `note` 和 `passedTo` 说明东西去了哪。
    - 流体产物留在输出仓里；带 `collect` 时在输出仓的界面上装进身上带着的容器（见下）。
  - 没观察到开工（单方块3秒、多方块10秒）会尝试回收后以invalid结束，明确是未观察到（若方块本身可见 `switchedOff`、`shutdownReason`、`ventBlocked`、`powerfail` 或存电/存汽不足以启动，也会一并写出），而不是保证机器没发生过任何加工。error.detail给机器状态，回收清单给实际结果；电力、电路、流体、配方、炉温、电压与输出空间是需要核实的条件，不从idle快照定根因。
  - 带 `collect:true` 的批次在开工后未到 `wait` 就中途停摆时——多方块自己关机（`wasShutdown`）、单方块在 GT 的 100 tick 断电冷却过后仍卡在配方中途（`maxProgress > 0`）、或在两轮之间因明确故障（`powerfail`、`ventBlocked`、`switchedOff` 或存电/存汽不足以开下一轮）停下且输入格仍留有未消耗的原料——身体会取回已做出的产物和剩余未消耗的原料（`returnedInputs`）、恢复电路，并以 `invalid` 报错结束，写出停摆/自停原因并在 `error.detail` 附上 `Machines.describe`。
  - 原料一样都放不进去（输入格、输入总线满了）也以 `invalid` 失败。输入总线带 `attached` 时多半是被自动喂料占满的，这要主人决定怎么办。
  - 收货任务的结果 `{put, cellsPoured?, outputs:[{id,meta,name,count}], collected?, notPut?, inputSlots?, rounds?, made?, takenNearby?, pickedUp?, dropsLeft?, dropsFailure?, fluidsTaken?, fluidsLeft?, elsewhere?, autoOutput?, attached?, timedOut?, note?, passedTo?, freeSlots}`。`outputs` 是取回到身上的（产物，和没被消耗的模具、没用完的原料）。等到 `wait` 还没做完时取走已有的产物和还没开始做的原料并带 `timedOut:true`；机器只把手上那一轮做完，产物留在它里面（实测：54 个钢锭进压缩机、等 5 秒，取回 36 个钢锭，之后机器里多了 2 个钢块）。一个东西都没取到、可看见机器在跑配方的，也是 `done` 带 `timedOut`。
  - **机器做了什么**（GregTech 机器，身体看着它转时读的）：`rounds` 是这次看着它做完了几轮配方，`made` 是这几轮一共做出了什么（机器开始每一轮时自己记着的产物）。和 `outputs` 是两件事：做出来的可能没留在机器里。
  - **产物被送走了**：机器自己的自动输出、覆盖板、管道可能边做边把产物送走，产物格里什么都不剩。身体在开始投料前把机器（多方块是各个输出总线）周围的容器——挨着它各面、有物品栏的方块（机器、总线、管道也算）和它的漏斗通往的箱子——记下里面有什么，做完再看一遍：`elsewhere:[{x,y,z,name,side?,bus?,items}]` 是多了它做的那几种东西的容器、多了多少（`side` 是它挨着机器——多方块是 `bus` 那个输出总线——的哪一面，经过漏斗才到的没有 `side`）；身体读不懂的机器不知道它做什么，是多了的不是原料的东西。这时还带 `autoOutput`（同 `world.machines`）和 `attached`（接在机器上的漏斗、管道）。
  - 一个产物都没取到，但看到它做完了配方（`rounds` > 0）或者周围的容器里多了它做的东西：做成了、产物被送走了，任务是 `done`，带 `note`。都没有才以 `invalid` 失败（`the machine ran but nothing could be taken out of it, and it was not seen to finish a recipe`）。实测：LV 压缩机物品自动输出开着、输出面朝下、下面是一个输入总线，54 个钢锭 → `done`，`rounds` 6、`made` 6 个钢块、`outputs` 空、`elsewhere` 是那个总线（`side:"down"`）里的 6 个钢块；奇点压缩机（一轮只要一两 tick）同样 7 轮都数到了；原版熔炉下面接漏斗、漏斗通到箱子，3 个圆石烧成的 3 个石头在那个箱子里。
  - **`collect:true`：产物去了的每个地方。** 等完之后，身体按玩家拿得到的每条路去取，结果逐条写取了什么、留下了什么：
    - 产物格（多方块是每个输出总线），以及输出总线转送到的箱子里 `expect` 列出的东西（`collected`；`passedTo`）。
    - 机器运转时把产物推进去的容器（增加量和 `elsewhere` 一样量出来）：身体走到每一个跟前，把增加的、机器做出的那几种取出来（读不了的机器只取 `expect` 里的种类）。`takenNearby:[{x,y,z,name,items:[{id,meta,name,count}],failure?}]`；没取走的仍列在 `elsewhere` 里。
    - 掉在机器（各输出总线）3 格以内地上的产物：身体像 `collect` 任务那样走过去捡，最多 30 秒，只捡这几种。`pickedUp:[{id,meta,name,count}]`、`dropsLeft`（同 `collect` 任务的 `remaining`）和 `dropsFailure`。
    - 流体，装进 bot 身上带着的容器。在单方块机器自己的界面上、以及多方块每个装着所要流体的输出仓的界面上，身体做玩家做的事：把一个装得下这种流体的容器（按 `IFluidContainerItem.fill` 或流体容器注册表，在副本上问）拿到鼠标上，点那个往外给的流体格（ModularUI 2 的 `FluidSlotSyncHandler`，`canDrainSlot`），再把容器放回去；每 3 tick 点一下，一个界面最多点 128 下。所要的流体是 `expectFluids`（流体名），没给就是看着机器做完的那几轮的流体产物；没给 `expectFluids` 时，旁边接着管道或漏斗（`attached`）的罐不动。`fluidsTaken:[{x,y,z,fluid,amount}]` 是这些点击前后每个罐少了多少 mB；`fluidsLeft:[{x,y,z,fluid,amount,reason}]` 是任务去过的罐里还剩的所要流体和原因（`no container carried takes it`、`no container carried takes the rest`、`its screen lists no fluid slot`、`its fluid slot gives nothing to a container`、`two free inventory slots are needed to fill containers off a stack`、`pipes or hoppers stand against this tank and the fluid was not named`，或界面没能打开的原因）。一组容器是点一下装一个，装好的落进背包，所以要两个空格。还没在游戏里测过；界面不是用 ModularUI 2 做的输出仓会得到 `its screen lists no fluid slot`，它的流体不会经输出仓的容器格取走。
  - **不带 `collect`（默认）：放进去就走。** 收货的任务从放料一直占着身体到取完产物（机器要转几分钟，身体就站几分钟）。不带它：原料放进去、电路设好、看到机器开工，任务就以 `done` 结束，身体可以去做别的；机器自己接着转。结果是 `{put, cellsPoured?, left:true, note, machine?, circuit?:{now, was, setBack?}, notPut?, inputSlots?, freeSlots}`——`machine` 是结束那一刻这台机器的状态（同 `world.machines` 的一项，带 `progress`/`maxProgress`，单位 tick），身体不认识的机器没有这一项。
    - 产物、没消耗掉的模具都留在机器里，之后像从容器里取东西一样取：`withdraw` 的 `container` 给这台机器（产物格；`fromInputs:true` 是原料格，模具在那里）；多方块取输出总线。
    - 机器保持批次占位（`how:"batch"`）直到产物离开或占位超时。电路在任务结束时不恢复（一次放进去的几轮，每一轮开工都要用它），而是记下原值并在本机器人回来收货时尽力恢复（协议 4；v4 之前的旧身体通过 `machine.circuit` 远程恢复）。`was` 和 `now` 一样（没改过）时不记录恢复。
    - 未观察到开工时同样尝试回收、恢复电路并以invalid失败，实际退料仍按returnedInputs/inputsNotReturned报告。
  - **调用的人自己带的字段**：任务参数里身体不认识的键原样留在任务的 `params` 里，任务信息和结束事件都带着它。大脑用它记“这一批是哪条配方的几轮”（`recipe:{ref, rounds, ticks?}`），身体不读它。
  - 多方块的总线和仓不按名单找：主机名下登记的所有总线和仓都算（蒸汽多方块的蒸汽总线也在内）。
  - process 不往单方块机器里倒液，也不代按额外的按钮；已支持的流体格、按钮可通过 screen.* 按玩家方式另做，不是整台机器都不能用。
- **门和电梯**：走路时会开门（原版木门、栅栏门、以及配置 `doorBlocks` 里的门，如木匠方块的卷帘门），走过去以后随手关上；铁门这类只能用红石开的不行。会走楼梯、爬梯子（见上）。
  会坐 OpenBlocks 电梯（站上去，相当于跳一下上楼、蹲一下下楼）。门打不开或电梯不动时换别的路。
- **走直线**：路线是四个方向上一格接一格的格子，所以穿过空地时是一段阶梯形；bot 并不照着这样走。在平地上，它沿路线往前看最多 12 步，找出能沿直线走到的最远一步：所走的这条线下面有地面、旁边没有岩浆或火，身体宽度碰到的每一格都是空的；然后走过去，离终点两格之外时疾跑（配置 `sprint`）。它不会斜着穿过落差、水、门或墙角，但可以贴着它们的边缘走。搜索本身仍按阶梯形计算，所以选哪条路线不变。
- **跳过缺口**：路线可以从一块地面跳过没有地面的格子，直着跳或斜着跳，落到更高、同高或更低的地面上（整块方块或台阶都算）。规划哪些跳跃，是按游戏自己的移动规则算出来的：身体先在跳跃的这条线上站稳，在还站得住的最后一刻起跳，起点允许前后差十分之一格；这样算下来落得到对面地面的跳跃都会规划，此外不再要求余量。直着跳：同一高度三格，高一格两格，低一格或更多四格，低很多时五格；没有往上超过一格的跳跃。只有在落下的那一 tick 开始之前身体已经在对面地面的上方，才算跳成，因为游戏先让身体下落再让它前移。走得比平常慢的身体（效果、穿戴的东西）按它自己的速度规划；不从冰、灵魂沙或粘液块上起跳、助跑或落地。落点更低算计划中的下落：受 `maxDrop` 限制（`maxDrop` 大于 0 时连同起跳本身升高的 1.25 格一起计入下落距离，使 `maxDrop=3` 时的跳跃不会摔伤），而且最多八格。除此之外缺口下面是什么不算：路线按每一步都做成来规划。需要空着的只是身体在这一跳里实际经过的地方：身体的宽度（线两侧各 0.35）越过的每一格，包括起跳和落地的那两格，从它在那一格上脚最低的高度到头最高的高度，都由同一次模拟算出。长的跳跃在中段会伸进第四格高，靠近起跳和落地的地面处要的更少。余量充足的跳跃在三格高的顶下也会跳，顶会让它的最高点少一刻。这些格子里有方块时，失败信息会写出是它挡住了。缺口的格子里或紧挨着有岩浆或火时不跳，这和身体经过的任何格子一样。不能疾跑的身体（饱食度 6 或更低、失明）只会得到走着就能跳的那些。它先站到跳跃的这条线上并停稳（需要助跑时沿这条线最多退后两格，那里必须有地面），按这次跳跃的需要走或跑，在下一步就要离开地面的最后一刻起跳，在空中只在速度还不足以带它越过落点地面中间时才按住前进；落在那块地面的边沿上时，接着走到中间。已经沿着这条线带着速度冲向缺口时，不停下，直接从跑动中起跳。落到别处的跳跃算作被挡住的一步，里面写着身体是在哪里离开地面的（沿跳跃这条线多远、偏离多少、多快、走着还是跑着）和落在了哪里；行走从那里重新规划，可以把同一跳再试一次，同一跳第二次没跳到时行走以 `stuck` 结束，并写出是哪一跳。助跑和起跳点按地面实际的样子来算，用的是游戏拿来和身体碰撞的那些盒子：起跳的那一格和沿这条线往后最多两格，各按自己的高度（同高、高一格或低一格）。身体遇到往下半格的台阶接着走下去，往上半格的迈上去，高低差更大的都过不去；在站在地面上的最后一刻、到选定的起跳点之前起跳，起跳点是某一段地面结束的地方，先试行得通的最远的那个。低的一级朝着缺口的楼梯，身体来得及落到那一级上时从它的尽头起跳，来不及时（比如跑着）从上面那一级的尽头起跳。模拟的是身体沿这条线和垂直于这条线两个方向上的位置和速度，每一刻朝着落点地面的中间用力，所以从线的旁边过来的身体，或者从一跳转向下一跳的身体，都按它实际怎么动来算。跳跃可以接着把身体带到这里的那一跳跳（搜索里是 `LEAP_ON`），下一块地面在前方的哪一边都行：前一跳全程按住前进，落地后转向下一块地面，立刻起跳，或者接着跑到地面尽头再跳，取落得更远的那种，带着落地时的速度。在同一条线上比单独的一跳多出大约三分之一格，包括跳到高一格的地面时越过三格；转弯时多出的少一些，转直角时和单独一跳差不多。身体落地时不是算好的样子（更慢，或不在地面上）时，够得到的话改成单独的一跳。到起跳点时已经在动的身体，不管是沿着这条线还是横着过来，都不停下：从它现在的位置和速度、在同样的地面上算一遍直接跳能不能落到；落不到时才站到线上停稳，照算出来的那样起步。接着前一跳跳的那种，够得到就用，因为中间不用停。先越过低的一侧的地面（低的那级朝着跳来方向的楼梯）按那一侧的高度落地，比它的顶面低半格。比整格略低的地面（土径）按它自己的高度起跳和落地。服务器带 `-Daiplayer.dev.logJumps=true` 启动时，每一次这样的跳跃结束时都写进日志，跳到没跳到都写。这个动作在行走报告里叫 `jump across`。
- **身体在哪一格，行走在哪里结束**：脚所在的格子是脚的高度加 0.15 后向下取整，所以站在比整格略低的地面（土径、灵魂沙）上的身体，和站在整格上一样，在那块地面上面的那一格；站在台阶或地毯上时在台阶或地毯那一格。`bot.status` 的 `block` 和所有“到了没有”的判断都按这个算。行走快结束时身体及时松开按键，滑到最后一格中间附近停下，站稳了才算到。服务器挪动了身体而不是行走自己要的（行走报告里有计数）时，手上的路线作废，从身体现在的位置重新规划。
- **路走到哪里为止**：因为找不到路而以 `unreachable` 失败的行走，会写出路最接近目标的位置，以及那个位置之外、离目标更近、却没有路能到的最近一块地面，中间隔着几格空当、高或低多少：`no way to get there: the nearest a way gets is (x,y,z); the nearest floor past that and nearer the goal is (x,y,z), 4.0 blocks of open space away and 2 higher`。没有这样的地面时是 `no floor nearer the goal lies within 6 blocks of that`。紧挨着那个位置、高出两格或更多的地面不写；是梯子或藤蔓的，或者落差超过 `maxDrop` 的，会写出来并说明这一点。有看过却不跳的、落点离目标更近的跳跃时，接着写落点离目标最近的那一跳和不跳的原因：`the jump from (x,y,z) to (x,y,z) is not made: `，后面是 `it comes down 0.31 blocks short`、`it does not reach`、`<方块 id> at (x,y,z) is in the way of the body`，或 `it would land on <方块 id>, and jumps land only on plain ground with room over it`；跳不到的那一跳还会写出起跳点后面有多少格地面可以助跑，或身体现在不能跑。解释的是去写出来的那块地面的那一跳（看过的话），否则是落点离目标最近的那一跳。太远的失败会写出服务器的 `maxTravel`，并说明可以分段走过去，或者先传送到近处。
- **落地**：身体按客户端自己移动时的顺序把下落告诉游戏：落到的方块先在身体还带着下落速度时得知这次下落，然后在同一 tick 得知身体在它里面。把身体弹回去的方块（比如粘液块）靠的就是这两步，所以机器人会像玩家一样弹起来。
- **飞行**：对游戏允许像创造模式那样飞的 bot（`BotStatus` 的 `canFly`：就是那个模式，或者任何穿戴、携带的东西给的），路线可以穿过空中。一步飞行是沿六个方向之一直飞 1、2、4、8 或 16 格，经过的格要有三格净空；飞一格算 2.5 tick，走一格算 4.7，起飞和降落另加 14，所以大约七格以上的路段会飞，只有飞才到得了的地方也会飞。起飞和操控与客户端的做法一样（见 `hold` 任务的 `fly`）：瞄准这段飞行里能沿直线、身体周围留有余地到达的最远一步，在必须停下或转弯的点之前减速，在每段飞行的最后一格落地，路线从不在空中结束，在空中从不挖也不放方块。不能再飞时这一步受阻，路线会不带飞行重新规划。`goto`、`goto_player`、`follow` 的 `fly:false` 让这样的 bot 留在地面上，正在飞的话会结束飞行。步行报告里这种移动叫 `fly`。
- **从高处下来**：直接协议旧调用省略maxDrop时，无敌最多40格、非无敌3格；大脑在支持该参数的入口明确给默认3，模型可显式选择。收尾拆脚下支撑也不能突破所选落差。
  数量按 bot 背包里实际增减的数目计。

结果 `result`：

- 区域任务：`{removed, placed, alreadyMatches?, collectionSweeps?, remainingDrops?, collectionProblem?, placedItems?, skipped?:{原因:数量}, skippedExamples?:[{x,y,z,reason}], cameOutDifferent?, cameOutExamples?:[{x,y,z,want,got,why?}], freeSlots}`，`cameOutDifferent` 是放下去了、但 meta 和要的不一样的格数（身体预料不到放法的方块，`why` 写着），`flatten` 另有 `level`，`clear` 另有 `clearedDownTo`。`placedItems:[{id,meta,name,count}]` 是放下去的方块各是从哪种物品放的（`place`、`fill`、`flatten`、`blueprint` 都有）：同一个 id 的不同 meta 是不同的方块，放混了看得出来。实测：`fill` 不给 meta，身上先放着 10 个钢管道方块（`gregtech:gt.blockcasings2` 13）、20 个坚固钢机械方块（0），放了 18 个是 10 个 13 加 8 个 0；给 `meta:0` 只放 8 个 0，以 `no_material`（`out of gregtech:gt.blockcasings2:0; 10 more needed`）停下。`blueprint` 照图纸里那一格的 meta 放，同样只用这一种（实测：一排 9 格坚固钢机械方块的图纸，身上同样放着两种，放了 8 个 0、缺 1 个以 `no_material` 停下，钢管道方块一个没动）。
  `alreadyMatches`是原本就符合要求而未新放的格数；其他占用块不能静默当放置成功，要给skipped及实际id/meta。
  `collectionSweeps`逐轮保留收集快照 `{kind,dim,bounds,observedAt,pickedUpStacks,remaining,problem?,disappearedTargets?}`，包括工作掉落与垫脚清理。observedAt是该轮结束的Unix毫秒时点，remaining里的坐标/容量属于当时，不是假称现在还在。后一次成功不覆盖前一次未收证据；旧remainingDrops/collectionProblem仅表示最后一轮，展示优先用快照，不重复或冒称全任务当前余量。
  这个任务为了够到高处垫的方块，任务结束前会尝试拆掉，不论多远；拆完把附近的掉落物捡回来（这一趟不再垫块）。没垫过块的任务没有可拆的，也不会为此走到别处。拆不掉的个数在 `climbingBlocksLeftStanding`，坐标及原因完整列在 `climbingBlocksLeft:[{x,y,z,reason}]`：它们就在这份结果里报告，以后的任务不会再去找它们（以后要拆，用点名这些方块的 `dig`）。原来还会拆以前的任务留在 48 格以内的（意见簿 f13：一个 `climb:false` 的 `place` 收尾时为了拆以前任务的垫脚走进了水洞，出来又得垫新的，下一个任务再去拆这些新的）。它们仍记作这个 bot 自己的垫脚：以后允许挖路的走路碰到挡路的可以挖穿。
  这个任务垫过的每一块都在 `climbingBlocks:[{x,y,z,id,meta?,standing,takenDown?}]`（和走路的结果同一种写法；任务里每一趟路——去干活、去补给箱、去捡掉落物——垫的都算）：`standing` 是现在还在不在，`takenDown:true` 是这个任务自己把它拆了（`standing:false` 又没有 `takenDown` 的，是别的什么拿走了它）。以前留下、正好在这个任务自己要干活的格子里（要清掉的格子，或图纸要放方块的格子）因而被它挖掉的，在 `olderClimbingBlocksTakenDown:[{x,y,z,id,meta?}]`。拆了、掉落物却没回到身上的块数在 `climbingBlockDropsNotPickedUp`（拆之前和捡完以后身上垫脚方块的差；没有就不带）。`removed` 不算拆掉的自己的垫脚（原来算：意见簿 f25，放一根铁栏杆的图纸结果是 `removed 6`，这 6 块全是它自己的垫脚）。
  走路途中为了过去挖掉的方块（不是任务本身要挖的）在 `dugOnTheWay:[{x,y,z,id,meta?}]`。去 `dropoff` 卸下的东西在 `unloaded:[{id,meta,name,count}]`（卸货时只给自己留一组垫脚方块，多带的泥土、圆石会被卸掉）。
- `give`：`{dropped}`；`deposit`：`{moved, freeSlots, leftInSlots?:[{id,meta,count,name}]}`（`leftInSlots` 只在带 `slots` 时有）；`withdraw`：`{moved, missing?:[{id,meta?,count}],pickupLimited?}`（尚未实际获得，不只指箱子缺货；也可能空间或槽位限制）；`haul`：`{moved, trips}`；`collect`：`{pickedUpStacks, remaining?, disappearedTargets?}`。`remaining`完整列出仍在范围内的掉落物 `{entityId,id,meta,count,x,y,z,reason,capacity,itemCell?,aboveItemCell?}`；capacity是这一时刻该物品可装数量，不同堆共享槽位、不是各自预留。剩余全无容量为inventory_full，有容量但无路为unreachable，超时为stuck；不是全部捡完。目标消失且没有确认拾取或附近合并去向时带 `disappearedTargets`、以 `interrupted` 结束，不把消失算成捡到。
- 移动类：`{block:{x,y,z}}`，`home` 另有 `dim`。`goto` 还带 `target:{x,y?,z}`（让它去的地方）、`range`、`distance`（脚停下的位置离目标那一列的水平距离，单位是格：到达指的是在 `range` 以内，所以 `block` 往往不是目标），给了 `y` 时还带 `dy`（脚比要求的高度高多少，低则为负）；不认识这些的旧身体只给 `block` 和 `dy`。**走路的结果**（`goto` `goto_player` `follow`）另外照实列出这一趟改了什么地形：`climbingBlocks:[{x,y,z,id,meta?,standing}]` 是垫下的方块（`standing` 是现在还在不在），`climbingBlocksStanding` 是还在的个数；`dugOnTheWay:[{x,y,z,id,meta?}]` 是为了过去挖掉的方块；各最多列 64 个，多的个数在 `climbingBlocksNotListed`、`dugOnTheWayNotListed`。什么都没改时没有这几项。`goto` 给了 `y` 时另有 `dy`：脚的高度减去 `y`（0 就是正好），`takeBack` 时有拆不到的另有 `notTakenBack`（个数；还剩哪些看 `climbingBlocks` 的 `standing`）。别的任务路上（去箱子、机器、液体边、捡东西……）垫了、挖了，结果里也带同样这几项（`climbingBlocks` 等、`dugOnTheWay` 等），加在那个任务自己的结果字段旁边；没有结果的失败任务也有 `result`，里面只有这几项。实测（测试服）：拿空单元去 30 格外的水边，路上挖了 10 泥土、4 沙砾，修以前结果里没有这些，挖了哪几格分不出来。
  `goto` 给了 `y` 的失败：
  - 目标范围里没有一格站得住（目标格里有走路不挖的东西、头顶那格有东西、或者脚下是空的而且 `climb:false`），一开始就以 `unreachable` 失败，不去找路：消息以 `nothing to stand on at the destination:` 开头，说明是哪一格是什么；`error.detail` 是 `{x,y,z, feet, head, below}`，后三个是那三格的 `{id, meta?}`（没加载是 `{loaded:false}`）。原来这种目标会被当成到了：站在低两格的地方报完成，或者垫土把楼梯口填上。
  - `climb:false` 走不到、而允许垫方块就能到时，消息是 `no way to get there: <where the way on foot ends and why>; a way that stacks N blocks to climb on exists (climb: true allows it)`，`error.detail.climbingBlocksWouldTake` 是 N；身上没有垫脚方块时消息里另说一句。
  - **以 `stuck` 结束的走路**（任何任务都一样：走路的部分是共用的）会说出它知道的事实，写在消息里原因的后面，也写在 `goto`、`goto_player`、`give` 和走向容器的任务的 `error.detail` 里：`at:{x,y,z}` 是停下的位置；站在水里时有 `inWater:true` 和 `waterFlows`（那里的水是不是流动的水，流水会推着 bot 走）；`blocked:{x,y,z, move, why, by?:{x,y,z, block?}}` 是路线上最后没走成的那一步（它要到的格子、这一步是哪种走法、哪里不对，以及挡路的格子和它的 `id/meta`，走路说得出是哪一格时才有；只是超时的一步没有）；`blockedTimes` 是这趟路上有多少步被挡住；`serverMoves` 是走路期间服务器把 bot 传送走了几次（命令、别的 mod、插件；走路自己乘的电梯不算），不为 0 时还有 `lastServerMove:{from:{x,y,z}, to:{x,y,z}}`。bot 的移动是服务器按它按的键算出来的，没有客户端位置可供服务器纠正：身体到了它没走去的地方，要么是被传送了（这里计数），要么是被流水带走了（`waterFlows`）。原来消息只有 `kept getting blocked on the way`（意见簿 f12：一再停在水洞里的走路，分不清是不是服务器把 bot 拉了回去）。
- `hold`：`{held, stopped, from, pos, block, onGround, canFly, flying, aboveGround?, motion, lowest, highest, distance?, track, tanks?}`。`held` 是按了几个 tick；`canFly`、`flying` 是现在游戏是否允许 bot 像创造模式那样飞、它是否正在这样飞（认识 `fly` 的身体总会给出这两项）；`stopped` 是为什么松手（`ticks` 时间到、`y` 到了那个高度、`above` 离地到了那个高度、`arrived` 到了 `toward` 的 `range` 以内）；`from`、`pos` 是开始和现在的位置（小数）；`aboveGround`、`motion` 同 `BotStatus`（松手那一刻还在动的，之后还会接着滑一段）；`lowest`、`highest` 是脚的最低、最高；`distance` 是现在离 `toward` 多远；`track` 是路上最多约 30 个点 `[{t, x,y,z, above?}]`（`t` 是第几个 tick）；`tanks` 是穿着的东西的罐 `[{slot, fluid?, name?, amount, capacity, was}]`（`was` 是开始时的量）。
- `attack`：`{killed:[kind…], alive?, notFound?, health}`。`killed` 是每个死掉的生物的种类，`alive` 是还剩几个，`notFound` 是结束时没加载着的有几个，`health` 是 bot 自己的生命值。

### 托管的大脑

托管模式用的：mod 把大脑当作自己的子进程启动。mod 在这个进程的标准输入上写一行 `{"token":"…"}` 把 bridge 口令交给它，然后一直不关这条管道；管道一结束，大脑就正常关闭。用口令文件单独启动的大脑不会调这些方法。

| 方法 | 参数 | 结果 |
|---|---|---|
| `brain.ready` | `{name, panel:{host,port}}` | `{}`。托管的大脑每次 `hello` 之后发一次：`name` 是它的 bot 的名字，`panel` 是面板实际监听的地址（端口可能是系统选的），mod 据此告诉管理员面板在哪：队长的，它在服务器日志里写一行 `AI player panel: http://host:port/ (password: panel.password in …/config.json)`，不带密码。只有 `leader` 和 `member` 能调，`tool` 返回 `denied`。`name` 超过 64 个字符、`host` 超过 255 个字符或 `port` 不在 0–65535 之内是 `bad_request`。托管模式之前的身体返回 `unknown_method`，大脑只记一行日志，照常工作。在游戏外用真实的大脑连 mod 的 bridge 测过；尚未进游戏测试 |
| `squad.list` | – | 只有 `leader` 能调。`{max, running, identities:[{id, name, job?, style?, skin?, state, createdAt, lastStartedAt?, botOnline?, error?}]}`：队长能叫来的每一个 bot。`max` 是同时能有大脑进程的个数（6，管理员设了 `maxSubordinates` 时更少）；`running` 是已经有进程或即将有进程的个数（状态 `starting` `running` `restarting` `stopping`）。`id` 是这个身份不变的 id（`a-z 0-9 _ -`，最多 32 个，由 mod 生成）；`job` 是这个 bot 负责什么（最多 600 字符），`style` 是它怎么说话（最多 2000 字符），`skin` 是它用谁的皮肤（账号名）；`createdAt` 和 `lastStartedAt` 是 1970 年以来的毫秒数；`botOnline` 是它的身体在不在游戏里（从没有过身体时不带）；`error` 说明 `failed` 和 `restarting` 的原因 |
| `squad.start` | `{id, set?:{job?, style?, skin?}}` 或 `{create:{name, job?, style?, skin?}}` | 只有 `leader` 能调。启动一个已存的 bot 的大脑进程；或者先存下一个新的，再启动它。结果 `{id, name, state:"starting"}`。已经在 `starting` `running` `restarting` `stopping` 的不动它，结果里是它当前的状态，不算错误。`set` 改已存的字段（空字符串或 `null` 表示清掉），大脑下次启动时生效。mod 不替它上线身体：大脑连上以后自己上线 |
| `squad.stop` | `{id}` | 只有 `leader` 能调。先让这个 bot 的身体下线，再结束它的大脑进程（先请它退出，10 秒后还在就强行结束）。结果 `{id, name, state:"stopping"}`；没有进程的返回它的状态（`stopped` 或 `failed`），不算错误。它的身份和数据都留着 |

状态：`stopped`；`starting`（进程正在启动，或者已经在跑但还没调 `brain.ready`；第一次启动要下载数据，可能要几分钟）；`running`；`restarting`（它自己退出了，隔 2、4、8 … 300 秒后重新启动）；`stopping`；`failed`（连续五次没跑满一分钟就退出，或者以退出码 78 退出，或者这台机器上启动不了：它的身体被下线，直到再次 `squad.start` 之前一直是这个状态）。

`squad.*` 的错误。`message` 是一句完整的英文，可以原样给人看：
- `denied`：调用者不是队长的大脑；名额满了（`max`），或者 `maxSubordinates` 是 0；`create` 时名字是队长的、另一个已存的 bot 的、游戏里另一个 bot 的、在线玩家的或者在这里玩过的玩家的；已经存了 24 个 bot（上限；删除要由管理员删它的目录）；服务器正在关闭，或者不启动任何大脑。
- `not_found`：没有这个 `id` 的 bot（不可能是 id 的东西也是这个）。
- `bad_request`：`id` 和 `create` 都没给或都给了；名字不是 1–16 个不含空格的字符；字段不是文本或太长；`skin` 不是账号名。
- `busy`：mod 还在解包大脑或下载 Node，稍后再试。

新旧混用：这些方法和事件 `squad.changed` 是新增的，没有升版本号。之前的身体返回 `unknown_method`，大脑把它当作“这个身体不能叫 bot 来”。用口令文件单独启动的大脑是 `tool`，调用返回 `denied`，其余照旧。不认识 `squad.changed` 的客户端忽略它，和别的未知事件一样。

## 事件

| event | data | 说明 |
|---|---|---|
| `squad.changed` | `{id, name, state, reason?}` | 队长能叫来的某个 bot 的大脑进程换了状态（状态见 `squad.list`）。`failed` 和 `restarting` 时 `reason` 说明原因。发给所有客户端。尚未进游戏测试 |
| `chat` | `{player, uuid, message, isBot, speaker?}` | 公共聊天里的每一句，含 bot 自己说的（`isBot:true`）。控制台 `/say` 不算。真人说的带 `speaker`：他说这句话时站在哪、朝哪看、指着什么（PlayerView，见“服务器与世界”） |
| `whisper` | `{bot, from, message, isBot, speaker?}` | 有人用 `/tell` `/msg` 私聊 bot。`isBot` 是发来的是不是另一个 bot（这样的私聊只有发送者在同一个小队里才叫醒大脑，而且每小时有次数上限，免得两个 bot 没完没了地互相叫醒）；说话的人是在线的真人时带 `speaker` |
| `waypoint` | `{kind, player, uuid, isBot, name, x,y,z, dim, dims?, note?, speaker?}` | 有人把一个地图路径点分享给了所有人（`kind:"share"`：Share Where I am 的 Share 按钮或分享键），或者用它的信标键指出了一个位置（`kind:"mark"`，这时名字是玩家自己的名字）。bot 分享的也会来（`isBot:true`）。`x,y,z` 是在 `dim` 这个维度里的位置：客户端说了它是在哪个维度建的就用那个，否则用它显示的维度里最小的那个；有好几个维度时都列在 `dims` 里。`player` 是消息从谁的连接进来的，不是消息里写的名字。真人发的和 `chat` 一样带 `speaker` |
| `bot.message` | `{bot, text}` | 发给 bot 的其他系统消息（指令回显、死亡信息等） |
| `task.update` | `{bot, task:TaskInfo}` | 任务开始、完成、失败、取消时各发一次；进度变化不推送 |
| `machine.circuit` | `{bot, task, machine:{x,y,z}, bus?:{x,y,z}, dim, set, was, now?, restored, reason?}` | 放进去就走的、或者被取消、中断的 `process` 设过的编程电路，在那一批做完后设回去了（`restored:true`，`now` 就是 `was`），或者没设回去（`restored:false`，`reason` 说为什么：中途被设成了 `now`、那里没有电路设置了）。`bus` 是电路在的输入总线（多方块）；`set` 是那个任务设的 |
| `bot.spawned` | `{bot, was?, respawn?}` | 上线，或死亡后重生（`respawn`：`{dim, pos:{x,y,z}, bed:"used"\|"missing"\|"none", bedPos?:{x,y,z}, drops?:"kept"\|"none"\|"grave"\|"grave_failed"\|"dropped", grave?:{x,y,z}}`，设过床重生点时带 `bedPos`，生成了 OpenBlocks 坟墓时 `grave` 给出坟墓坐标）。`was`：`bot.profile` 改名之后的那次上线，带上它原来的名字 |
| `bot.despawned` | `{bot, reason, rejoin?}` | `rejoin:true`：`bot.profile` 重新上线的下线那一半；同一个 tick 里它就又上线了（后面跟着 `bot.spawned`） |
| `bot.hurt` | `{bot, source, amount, health, taken}` | 每个 bot 最多每 2 秒一次。`amount` 是护甲减免前的伤害，`taken` 是 bot 实际掉的生命值，`health` 是剩下的生命值（2026 年 12 月 26 日之前的身体发的是挨打前的生命值，没有 `taken`） |
| `bot.threat` | `{bot, state, threats?, more?, weighing?, health, seconds?, killed?, task?}` | 有生物冲着 bot 来，身体正在处理（见“冲着 bot 来的生物”）。`state`：`fight`、`evade`、`cornered`，结束时是 `clear`。状态变化时发，`evade` 持续期间每 20 秒再发一次。`threats`：最多 8 个 `{uuid, kind, health, maxHealth, distance}`，`more` 是另外还有几个；`weighing` 同 `attack` 任务的 `outmatched`；`seconds` 是从它们来算起的秒数；`killed`：这期间死掉的种类；`task`：被搁下的任务的 id。还没在游戏里测过 |
| `bot.death` | `{bot, cause, dim, pos}` | `dim` 和 `pos` `{x, y, z}`：死亡地点 |
| `bot.given` | `{bot, from, isBot, items:[ItemStack…], moreKinds?}` | bot 捡起了别的玩家从手上或背包里丢出来的物品（玩家就是这样把东西交给它的）。`from` 是丢的人，`isBot` 表示那是不是另一个 bot；`items` 是进了 bot 背包的东西，每种一项，数量是实际捡到的，最多 24 种（`moreKinds`：另外还有几种）。每个 bot 和每个玩家一条事件，一秒内没有再捡到东西时发出，最迟五秒。玩家死亡掉落的、bot 自己丢的不算。身体只在那个掉落物实体一直加载着的时候知道是谁丢的。还没在游戏里测过 |
| `player.join` / `player.leave` | `{player, uuid}` | 真人玩家 |
| `server.stopping` | `{}` | 之后连接会断开 |
