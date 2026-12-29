# 本地资料（packdata）

静态的资料放在大脑本地，实时的东西才问服务器。

整合包里不随游戏进行变化的内容——任务书的名称、描述、前置、要求、奖励，物品和流体的名字，配方册，游戏内指南，物品的提示文字，多方块结构，方块的颜色和图片——对谁都一样，而且客户端里除了英文还有中文。服务器上只有英文，查一次还要走一趟 bridge。所以这些内容大脑在自己磁盘上的一份数据集里查，服务器只回答会变的事（谁完成了哪些任务、箱子里有什么、附近有哪些机器）。

数据集是 [gtnh-almanac](https://github.com/igoforth/gtnh-almanac) 的：从运行中的游戏里读出来的两个 SQLite 数据库，每个 GTNH 版本一对。

| 文件 | 内容 | 是否必需 |
|---|---|---|
| `data.sqlite` | 物品、流体、配方、任务、指南、提示文字、结构、凿子的组、方块颜色 | 必需：没有它就没有本地资料 |
| `images.sqlite` | 物品和流体的图标、方块贴图 | 不必需：只有图片靠它 |

## 总述

| | |
|---|---|
| 放在哪 | 在服务器上是 `<服务器目录>/aiplayer/packdata/`（mod 给它启动的大脑设好 `AIPLAYER_PACKDATA`）。从工作区运行的大脑是 `brain/packdata/`（不进 git）。换地方：环境变量 `AIPLAYER_PACKDATA`，或 `config.json` 的 `packdataDir`；相对路径相对 `brain/` |
| 怎么来 | 大脑自己下载，或者你手动放这两个文件；见“数据集从哪来” |
| 大脑什么时候读 | 启动时打开数据库一次，之后一直只读地开着。换了文件之后要重启大脑 |
| 缺了会怎样 | 没有 `data.sqlite` 时日志里写 `No packdata (<目录> has no data.sqlite): …`，大脑照常运行，能问服务器的就问服务器。数据集里没有、或者读不了的那一部分当没有，后果见“读哪些表”的最后一列。启动日志里 `[packdata]` 开头的行逐项说明读到了什么 |
| 测试用不用它 | 不用。`brain/test/` 里的测试自己按同样的表结构写小数据库（`fixture-dataset.ts`） |

## 数据集从哪来

**大脑自己下载。** gtnh-almanac 把这两个数据库用 zstd 压缩后放在它的 GitHub 发布里：`data-<版本>` 发布里的 `gtnh-<版本>.sqlite.zst`（约 40 MB，解开后的数据库 155 MB）和 `gtnh-<版本>.images.sqlite.zst`（约 50 MB，解开后 105 MB）。`brain/almanac-data.json` 按整合包版本把它们钉住：地址、sha256，以及出自哪次构建。资料目录里没有 `data.sqlite` 的大脑，在读资料之前先把服务器那个整合包版本的一对下载下来（`brain/src/packdata/fetch.ts`）：

- 整合包版本是 `AIPLAYER_PACK_VERSION`，游戏服务器的 mod 启动大脑时会设好。没有它，或者这个版本没有钉住，就什么都不下载，日志里有一行说明。
- 下载的内容边到边算哈希，解压（Node 自带的 zstd）到目标旁边的一个文件里，哈希和钉住的一致才改名到位。
- 资料目录里的 `almanac.json` 是大脑记的账：哪些文件是它放的、来自哪个发布。它取来的文件，在整合包版本或钉住的内容变了以后会被替换。
- 几个大脑共用一个目录又一起启动时：一个下载，其余的等它。
- 启动时最多等三分钟，之后有什么用什么，下载在后面继续；数据集到下次启动时再读。下载失败会有一行 `[packdata]` 日志，说明原因并给出两个地址。

**手动放。** 下载发布里的两个 `.zst` 文件，解压（`zstd -d`），存到资料目录里，名字是 `data.sqlite` 和 `images.sqlite`。离线时就这么办。不是大脑自己取来的、或者取来之后被改过的文件归你：原样使用，绝不替换。

**没有钉住的整合包版本。** 用 gtnh-almanac 为它构建数据集（做法见它的仓库），再手动放这两个文件。

**钉版本（维护者）。** `tools/pin-almanac` 从 gtnh-almanac 各个发布的说明重新生成 `brain/almanac-data.json`；`--check` 只比较不写，`--verify` 还会把钉住的文件全部下载下来核对 sha256。`pnpm dist` 把这个文件和大脑一起打包。

## 打开文件时检查什么

两个文件都以只读方式打开（`brain/src/packdata/sqlite.ts` 的 `openAlmanacDb`），各自要过两项检查：

| 检查 | 应当是 |
|---|---|
| `PRAGMA application_id` | `1196707400`（ASCII 的 `GTNH`） |
| `PRAGMA user_version` | `1`，这个大脑会读的表结构版本 |

`data.sqlite` 没过，日志里有一行（`Cannot open …`），大脑不带本地资料启动。`images.sqlite` 没过，只是没有图片。

之后日志里写出数据集的发布、构建和语言（来自 `dataset` 表），gtnh-almanac 记为没采全的采集器（`collectors`），以及它记为被截断的配方分类（`categories.truncated`），这样不完整的数据就知道是不完整的。

## 读哪些表

`PackData`（`brain/src/packdata/index.ts`）的各个部分，以及每个部分读自哪些表（`brain/src/packdata/sqlite.ts`）。表不在或者是空的，那一部分就没有。表结构本身的说明在 gtnh-almanac 项目里。

数据集里每样有名字的东西都是 `subjects` 的一行（物品、带 NBT 的物品堆、流体、矿辞名、几种物品里任选一种），`names` 按语言存它的名字。下面每个部分都用到这两张表。

| 部分 | `data.sqlite` 里的表 | 用来做什么 | 没有时 |
|---|---|---|---|
| `items` | `items`；`stacks`（只有带 NBT 才有名字的物品）；`ore_members`（矿辞名）；有的话还有 `search` 和 `search_cjk`，按词查找用 | `find_item`；给服务器回来的每样带 id 的东西起名字 | `find_item` 改问服务器（只有英文名），名字都是服务器给的英文 |
| `fluids` | `fluids` | 流体的名字；像物品一样查流体 | 流体名字是身体给的，原样不动 |
| `recipes` | `recipes`、`categories`、`slots`（三张都必须有）；`category_machines`、`choice_members`、`ore_members`、`stacks`；有的话还有 `gt_recipe_categories` | `find_recipes`、按配方编号合成和加工、算总料、产线计算器 | `find_recipes` 改问服务器（英文，每种机器只有前几条，只能按 id 查物品怎么做），合成用服务器知道的配方 |
| `quests` | `quest_lines`、`quests`、`quest_line_members`、`quest_prerequisites`、`quest_tasks`、`quest_task_items`、`quest_rewards`、`quest_reward_items`、`quest_text`、`quest_line_text` | `list_quest_lines`、`find_quests`、`get_quest`；只有“谁做完了哪些任务”问服务器 | 这三个工具改问服务器（英文） |
| `guide` | `guide_pages`；有的话还有 `guide_redirects` | `read_guide`；别的工具说到指南里有页讲的物品时带的那一行 | `read_guide` 照实说数据集里没有指南 |
| `tooltips` | `tooltips` | `find_item` 给出的提示文字和它的 `tip` 查找；面板的背包 | `find_item` 不带提示文字，也不能按提示文字查 |
| `structures` | `structures`；`tooltips` 里主方块的那些行 | `find_structure`、`check_structure`、程序里的 `data.structures()` | 查不了结构 |
| `carving` | `carving_groups`、`carving_members` | 查配方和算总料时的凿子变体；程序里的 `data.chiselGroups()` | 查询里不提凿子 |
| `blocks` | `blocks`（和 `items` 连接，meta 0–15） | 像素画配色、简图上色、三维预览 | 内置的 16 色羊毛和 16 色染色粘土 |
| `datasetInfo` | `dataset` | 数据集的发布、构建号、内容哈希和语言 | – |

配方册留在数据库里。真实的整合包有三十万条左右的配方、一百多万个材料格；一条配方用到时才读，“哪些配方做出这个”“哪些配方用到这个”靠数据库在 `slots` 上的索引回答。一条配方的编号（`find_recipes` 里的 `#数字`）是它的 `recipes.id`：换了数据集会变，所以编号只在当次运行里用。它的 `recipes.key` 在不同数据集之间保持不变。

## 两种语言的名字

大脑读 `names`、`quest_text`、`quest_line_text` 和 `tooltips` 里 `en_US` 和 `zh_CN` 的行。

- 一样东西的 `name`，数据集里有 `zh_CN` 名字时就是它，否则是 `en_US` 名字。`en` 是 `en_US` 名字，只在和 `name` 不一样时才留。任务和章节的标题、描述也一样（`name` / `en`，`desc` / `descEn`）。
- 说中文的 bot 拿到 `name`；说英文的拿到 `en`，没有 `en` 时拿到 `name`（`brain/src/packdata/names.ts`）。不管 bot 说哪种语言，查找时两种语言都匹配。
- 一条提示文字的几种样子（不按键、按住 Shift、按住 Ctrl）用同一种语言：数据集里这个物品有中文就用中文，否则用英文。
- 指南的页，数据集里有哪些语言就读哪些语言；每页带着自己的语言。
- 只有 `en_US` 的数据集也能用：这时名字全是英文。

## 图片：`images.sqlite`

`images` 把每张图片按 sha256 存一份 PNG；`icons` 和 `block_textures` 指向它。

| 部分 | 表 | 用来做什么 | 没有时 |
|---|---|---|---|
| `icons` | `icons`（种类 `item`、`stack`、`fluid`）、`images` | 面板上物品和流体的图标 | 面板把方块按贴图或颜色画，其余的画成带名字第一个字的色块 |
| `textures` | `block_textures`、`images`；`data.sqlite` 的 `blocks` 表里的贴图名 | 面板的三维预览；第一人称视图（`view_area` 的 `view: "eyes"`） | 三维预览按颜色画；第一人称视图用不了 |

图集是第一次用到时由大脑拼出来的（`brain/src/packdata/png.ts`）：图标拼成 64 × 64 格、每格 32 像素的图，方块贴图拼成一张每格 16 像素的图集。面板从 `GET /api/icons/sheet?n=` 和 `GET /api/textures/atlas.png` 取，地址里带着图片的版本，浏览器可以一直留着。
