# 安装

装好以后是这样：服务器上多一个 mod，旁边跑着一个 Node 程序（大脑）。你在浏览器里打开大脑的面板，填好模型，点“上线”，它就出现在游戏里。

## 要准备什么

- 一台 GTNH 2.9.0 服务器，你能往 `mods/` 里放文件，也能重启。别的版本没试过。
- 跑大脑的机器，装好 Node 24 和 [pnpm](https://pnpm.io/installation)。和游戏服务器放在同一台最省事。
- 只有自己编译 mod 时才要：JDK 25，并且能联网。第一次编译要下载 Minecraft 和 Forge 的开发依赖，几百 MB。
- 一个大模型接口：OpenAI 兼容（Chat Completions）或 Anthropic 兼容（Messages）都行，要支持工具调用，上下文越大越好。
- 建议准备：GTNH 2.9.0 的客户端整合包 zip 和 Python 3，用来生成中文的任务书、物品名和配方。
- 可选：大脑机器上装 Chrome 或 Chromium。只有“按她的眼睛看一眼”的看图功能要用，没有也不影响别的。

## 第一步：装上身体

从 [Releases](https://github.com/aruru-project/alu_gtnh_aiplayer/releases) 下载最新版本：

- `aiplayer-<版本>.jar`：身体，放进服务器的 `mods/`。
- 源码压缩包（Source code）：解压后里面的 `brain/` 就是大脑，第二步用。

想自己编译 mod 的话：

```bash
git clone https://github.com/aruru-project/alu_gtnh_aiplayer.git
cd alu_gtnh_aiplayer/mod
./gradlew build
```

先把 `JAVA_HOME` 指向 JDK 25。Windows 上请在 Git Bash 或 WSL 里运行。产物在 `mod/build/libs/`，用名字里不带 `-dev`、`-sources` 的那个 jar。

停服，把 jar 放进服务器的 `mods/`，再启动。日志里出现下面这行就装好了：

```
Bridge listening on 127.0.0.1:25590
```

服务器目录下会多出两个文件：

- `config/aiplayer/aiplayer.json`：mod 的配置，比如端口、允许它执行哪些指令。
- `config/aiplayer/bridge-token.txt`：大脑连身体用的口令。**别给别人看**，拿到它就能完全控制这个 AI 玩家。

身体只监听本机，不用开防火墙端口。

## 第二步：启动大脑

大脑本身不用编译，它的网页面板要构建。第一次启动前装好依赖、构建面板：

```bash
cd alu_gtnh_aiplayer/brain   # 用源码压缩包的话，是解压出来的那个目录下的 brain/
pnpm install                 # 第一次和每次更新以后跑一次
pnpm build:panel             # 构建网页面板；每次更新以后也要跑
pnpm start
```

第一次启动会打印面板地址和一个随机口令：

```
[panel] panel address: http://127.0.0.1:28765/
[panel] first start: generated the panel password: …
```

（日志是英文的：第一行是面板地址，第二行是访问口令。）

- 面板默认只能在本机打开。想在局域网里的其他电脑上打开，启动前设环境变量 `AIPLAYER_PANEL_HOST=0.0.0.0`。
- 模型接口要走代理时，启动前设 `NODE_USE_ENV_PROXY=1` 和 `HTTPS_PROXY=http://…`。
- 想让它在后台长期运行：Linux 用仓库里的 systemd 模板 `brain/aiplayer-brain.service`，文件里写了要改哪几行。Windows 上请自己用任务计划程序之类的方式常驻，我们没测过。

## 第三步：生成本地资料（建议）

没有本地资料，大脑也能跑，但物品名、配方只能问服务器，都是英文，配方也不全。

下面两样只要客户端整合包 zip 和 Python 3，各花不到一秒。在仓库根目录执行：

```bash
python3 tools/make-packdata.py quests --client <客户端包.zip> --out brain/packdata   # 任务书
python3 tools/make-packdata.py guide  --client <客户端包.zip> --out brain/packdata   # 游戏内指南（按 G 打开的那本）
```

物品表、完整配方册和图标要从一个真的游戏客户端里导出，需要桌面环境，花十几分钟。步骤见 [PACKDATA.md 的“怎么导出”](PACKDATA.md#怎么导出)，目前只在 Linux 上做过。

生成或更新资料以后，要重启大脑才会读到。

## 第四步：在面板里配置

打开面板，用上面的口令登录，进 **设置**：

1. **游戏连接**：口令文件填服务器目录下 `config/aiplayer/bridge-token.txt` 的完整路径。端口默认 25590，没改过就不用动。
2. **模型**：添加服务商，填接口类型、服务地址、API key 和模型名，点“测试连接”。再给对话线、干活线各选一个模型。
3. **玩家**：在“身份和听谁的”里给它起名字，填主人名单（你们的游戏名）。填了以后，只有主人能指挥它。

然后点面板左上角玩家卡片上的 **上线**，它会出现在出生点。想让它直接出现在你身边，管理员在游戏里执行 `/aiplayer spawn <名字>`。

API key、记忆和对话历史都存在 `brain/data/` 里。别把它提交到 git，也别发给别人。

## 第五步：让它在游戏里能干活

- **给工具**：GTNH 里原版和 GT 的镐、铲挖不动东西，要给它匠魂工具。扔在它脚边，它会自己捡。
- **领地**：基地在 ServerUtilities 认领的区块里时，队伍主人执行 `/team status <它的名字> ally`。不然它挖、放、开箱子都会被拒绝。
- **皮肤**：在面板“设置 → 玩家”的“皮肤”一栏填一个 Minecraft 正版账号的名字，它就穿那个账号的皮肤。（服务器自己装了皮肤 mod 的，也可以用那个 mod 的指令，比如 `skin <它的名字> set <正版用户名>`；GTNH 本身没有。）

然后在游戏里叫它的名字说话就行。

## 装好以后要知道的事

- 默认无敌、不掉饱食度，可以在面板里关掉。
- 紧急停止：管理员执行 `/aiplayer stop <名字>` 取消它的全部任务，`/aiplayer despawn <名字>` 让它下线。
- 它能执行的服务器指令有白名单，默认只有 `home` `sethome` `delhome` `homes` `spawn` `back` `tell` `msg` `w` `tpa` `tpaccept` `team join` `chunks claim` `chunks unclaim` `chunks load` `chunks unload` `chunks info`（后五条是认领、放弃、常加载它脚下那个 ServerUtilities 区块，算在它所在的队伍名下）。要加的话，改服务器上 `config/aiplayer/aiplayer.json` 里的 `allowedCommands`，再重启服务器。
- 服务器开着白名单时，它第一次上线会被自动加进去。
- 在出生点保护范围内，它和普通玩家一样，点不了也挖不了。
- 图纸：把 `.schematic` 放进服务器的 `config/aiplayer/schematics/`，或者在面板上传。箱子、楼梯、机器这类带朝向或内容的方块它还不放，会列出来留给人。
- 它算一个在线玩家。服务器按在线人数跳过夜晚时，它也算在人数里。
- 已知问题：
  - 打不开铁门这类红石门；要进被栅栏围住的地方时，可能挖地道绕进去。
  - AE2 的无线终端没有实测过；ME 网络的流体和下单合成还没做。

## 出问题时

| 现象 | 先查 |
|---|---|
| 面板左上角写着“游戏还没配置” | 设置里没填口令文件，或者路径不对 |
| 面板说连不上游戏 | 服务器日志里有没有 `Bridge listening`；mod 是不是装在服务器上，而不是客户端 |
| 口令被拒绝 | 填的 `bridge-token.txt` 不是这台服务器的 |
| 模型测试连接失败 | 服务地址、key、模型名；要走代理时有没有设 `NODE_USE_ENV_PROXY=1` |
| 名字都是英文，配方很少 | 没生成本地资料，见第三步 |
| 在基地里什么都动不了 | 领地权限，见第五步 |
| 挖不动方块 | 没给匠魂工具 |
| 忘了面板口令 | `brain/data/config.json` 里的 `panel.password` |

## 更新

拉取最新代码以后：

- **只改了大脑**：在 `brain/` 下跑一次 `pnpm install` 和 `pnpm build:panel`，再重启大脑就行，不用停游戏。
- **改了身体**：换上新版的 jar（从 Release 下载或自己编译），替换服务器 `mods/` 里的旧 jar，再重启服务器。它没做完的任务会在重启后接着做。

我们自己在 Linux 正式服上用 `tools/live` 发布和回滚大脑，做法见 [DEPLOY.md](DEPLOY.md)。
