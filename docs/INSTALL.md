# 安装

Alu AI Player 就是一个服务器 mod。它给 GTNH 服务器加一个 AI 玩家：一个由大模型指挥的玩家。玩家的客户端什么都不用装。

你需要：一台能重启的 GTNH 服务器，系统是 Linux（x64 或 arm64，不支持 Alpine）、Windows 或 macOS；大约 350 MB 空闲内存；一个大模型接口，或者 Claude 订阅或 ChatGPT 订阅；服务器所在的机器能通过 HTTPS 访问 nodejs.org 和 github.com。只在 GTNH 2.9.0 上试过。

## 快速安装

1. 从 [Releases](https://github.com/igoforth/alu_gtnh_aiplayer/releases) 页面下载 `aiplayer-<版本>.jar`。旁边的 `.sha256` 文件里是它的 SHA-256。
2. 停服，把 jar 放进服务器的 `mods/` 目录，再启动。
3. 进一次服务器。第一次有玩家进服时，mod 会启动 AI 玩家的程序（它的“大脑”）。头一次启动要几分钟：mod 要下载 Node.js 24，大脑要下载大约 90 MB 的整合包资料。然后服务器的控制台和日志里会出现这一行：

   ```
   AI player panel: http://127.0.0.1:28765/ (password: panel.password in <服务器目录>/aiplayer/bots/leader/config.json)
   ```

4. 在服务器自己的控制台输入 `aiplayer panel`，就能看到面板口令（在游戏里和通过 RCON 执行会被拒绝）。口令也在上面那行提到的文件里，是 `panel.password`。
5. 在服务器那台机器的浏览器里打开这个地址，或者从自己的电脑通过 SSH 隧道打开（`ssh -L 28765:127.0.0.1:28765 <服务器>`），然后登录。在 **设置** 里：
   - **模型**：添加你的模型服务商，测试连接，再给对话线和干活线各选一个模型。
   - **玩家**：给 AI 玩家起名字，填主人名单，也就是它听谁的话（游戏名）。

   然后点玩家卡片上的 **上线**。

AI 玩家会出现在出生点。别的什么都不用装：Node.js 和整合包资料由程序自己下载，并按 jar 里写死的哈希校验。本页后面是细节，包括机器访问不了这些网站时怎么装，以及怎么让别的电脑打开面板。

## 要准备什么

- **一台 GTNH 2.9.0 服务器**，你能往 `mods/` 里放文件，也能重启。别的版本没试过；整合包资料有 2.9.0 到 2.9.3 的。
- **受支持的机器。** mod 用官方的 Node.js 构建来跑大脑，官方构建有 Linux x64 和 arm64（glibc）、Windows x64 和 arm64、macOS x64 和 arm64。别的系统，包括 Alpine Linux（musl），mod 能加载，但会在日志里写 `unsupported platform`，不启动大脑。
- **内存**：每个大脑大约 350 MB，不算游戏服务器自己用的。AI 玩家有一个大脑，以后叫来的每个队员各有一个（最多 6 个）。
- **磁盘**：`<服务器目录>/aiplayer/` 下不到 1 GB，放 Node.js、整合包资料（约 260 MB），用 Claude 订阅时还有 Claude Code（约 320 MB）。
- **一个模型**：OpenAI 兼容接口（Chat Completions）、Anthropic 兼容接口（Messages），通过 Claude Code 用 Claude 订阅，通过 OpenAI 的 Sign in with ChatGPT 用你自己的 ChatGPT 套餐，或者通过 Google 的 Antigravity CLI 用 Google AI 套餐。要支持工具调用，上下文越大越好。用 Claude 订阅时，Claude Code 要为运行服务器的那个系统账号登录好：可以在面板上登录，也可以用那个账号运行 `claude auth login`。用 ChatGPT 套餐时在面板上登录；先读下面的“使用 ChatGPT 订阅”，因为 OpenAI 的条款限制了 bot 可以回应谁。用 Google AI 套餐时先读下面的“使用 Google AI 订阅”。
- **服务器机器能通过 HTTPS 访问外网**，或者手动把文件放好（见下一节）：

  | 访问 | 用来 | 什么时候 |
  |---|---|---|
  | `nodejs.org` | Node.js 24 | 装上或更新 jar 后的第一次启动 |
  | `github.com`，会跳转到 `*.githubusercontent.com` | 整合包资料（gtnh-almanac） | 大脑第一次启动，以及整合包升级后 |
  | `registry.npmjs.org` | Claude Agent SDK 和 Claude Code，约 160 MB | 只在配置了 Claude 订阅的模型时 |
  | `auth.openai.com`、`api.openai.com` | ChatGPT 登录和它的模型 | 只在配置了 ChatGPT 套餐的模型时 |
  | `antigravity-cli-auto-updater-974169037036.us-central1.run.app`、`storage.googleapis.com` | Antigravity CLI，约 130 MB | 只在配置了 Google AI 套餐的模型、而机器上没有 CLI 时 |
  | 你的模型服务商 | 模型 | 一直 |
  | `api.mojang.com`、`sessionserver.mojang.com`、`textures.minecraft.net` | 皮肤，如果你给 AI 玩家设了的话 | 设置皮肤时 |

- 可选：服务器机器上装 Chrome 或 Chromium。只有“按她的眼睛看一眼”的看图功能要用。

下载的每样东西都按 jar 里带的哈希校验（Node.js 和整合包资料用 SHA-256，Agent SDK 用 SHA-512）。对不上的文件不会被使用，日志里会写出是哪个文件。

**要走代理时：**在 `<服务器目录>/config/aiplayer/aiplayer.json` 里写 `"brainProxy": "http://host:port"`，再重启服务器。下载 Node.js 和大脑访问外网都走它。

### 不能联网时怎么装

在别的机器上把文件下载好，放到程序会找的位置。它们按同样的哈希校验。下载失败时的那行日志会写出确切的 URL 和目录，所以也可以先启动一次服务器，照着日志来。

| 东西 | 要下载的文件 | 放到哪里 |
|---|---|---|
| Node.js | `https://nodejs.org/dist/v<版本>/` 下对应你机器的官方压缩包：`node-v<版本>-linux-x64.tar.gz`、`-linux-arm64.tar.gz`、`-darwin-x64.tar.gz`、`-darwin-arm64.tar.gz`、`-win-x64.zip` 或 `-win-arm64.zip`。版本是日志里写的那个（写这份文档时是 24.22.2） | `<服务器目录>/aiplayer/runtime/downloads/`，文件名不变 |
| 整合包资料 | [gtnh-almanac](https://github.com/igoforth/gtnh-almanac/releases) 的 `data-<整合包版本>` 发布里的 `gtnh-<整合包版本>.sqlite.zst` 和 `gtnh-<整合包版本>.images.sqlite.zst`。两个都解压（`zstd -d`） | `<服务器目录>/aiplayer/packdata/data.sqlite` 和 `<服务器目录>/aiplayer/packdata/images.sqlite` |
| Claude Agent SDK（只有用 Claude 订阅时） | 报错信息里写的两个 `.tgz` 文件，来自 `registry.npmjs.org`：`claude-agent-sdk-<版本>.tgz` 和对应你机器的那个，比如 `claude-agent-sdk-linux-x64-<版本>.tgz` | `<服务器目录>/aiplayer/runtime/addons/`，文件名不变 |

服务器访问不了 nodejs.org 但能访问它的镜像时，可以指定镜像：在 `aiplayer.json` 里写 `"nodeMirror": "https://mirror.example/node/dist"`。

你自己放的整合包资料，程序不会替换。想用自己的数据集而不是下载的，见 [PACKDATA.md](PACKDATA.md)。

## 安装

停服，把 `aiplayer-<版本>.jar` 放进 `mods/`（只留一个 `aiplayer*.jar`），再启动。日志里出现下面这行，身体就装好了：

```
Bridge listening on 127.0.0.1:25590
```

mod 会在后台解包大脑、下载 Node.js；做完时日志里有一行 `Installed Node …`。大脑本身要等第一个玩家进服时才启动。从那以后它随服务器一起启动，不管有没有人在线，直到你用 `aiplayer brain stop` 停掉它。

大脑连上以后，日志里会出现“快速安装”里那行面板地址。口令不会写进日志。要拿到口令：

- 在服务器自己的控制台执行 `aiplayer panel`，地址和口令只打印到控制台；
- 或者看 `<服务器目录>/aiplayer/bots/leader/config.json` 里的 `panel.password`。想手动改口令，也是改这个文件。

**从别的电脑打开面板。**面板默认监听 `127.0.0.1:28765`，只有服务器本机能访问。可以用隧道（`ssh -L 28765:127.0.0.1:28765 <服务器>`），也可以在 `<服务器目录>/config/aiplayer/aiplayer.json` 里写 `"panelHost": "0.0.0.0"`（需要的话再改 `"panelPort"`），然后重启服务器。面板是普通 HTTP 加一个口令：要让自己网络以外的人访问，先在前面放一个带 TLS 的反向代理。

**从游戏里打开面板。**玩家把 mod 的 jar 也放进自己客户端的 `mods` 文件夹，就可以在游戏里执行 `/aipanel`。聊天栏会出现一个链接，点开就在浏览器里打开面板，已经登录好，只要人还在服务器上就一直能用。面板是顺着游戏连接传到玩家自己电脑上的一个端口的，所以服务器上面板的端口不用对外开放，玩家也不需要口令。谁可以这样做由下面的 `panelAccess` 决定：默认是服务器的管理员（op）。没装这个 mod 的客户端照常能进服。

mod 自己的设置在 `<服务器目录>/config/aiplayer/aiplayer.json`。缺的键 mod 会补上，不认识的键原样保留。

| 键 | 含义 | 默认 |
|---|---|---|
| `panelHost`、`panelPort` | AI 玩家的面板监听在哪里 | `127.0.0.1`、`28765` |
| `panelAccess` | 谁可以在游戏里用 `/aipanel` 打开面板：可以写 `"ops"`（服务器的管理员）、`"whitelist"`（`panelWhitelist` 里的名字）、`"owners"`（AI 玩家的主人名单，在面板上设置；名单为空时谁都不算）里的任意几个，符合其中一个的玩家就能进。`[]` 表示谁都不行 | `["ops"]` |
| `panelWhitelist` | `"whitelist"` 指的那些玩家名 | `[]` |
| `maxSubordinates` | 最多同时运行几个队员；上限是 6，写小一点就调小，0 表示不允许 | `6` |
| `maxBots` | 游戏里最多同时有几个 bot，算上队长；上限是 7 | `7` |
| `brainProxy` | HTTP 代理，下载 Node.js 和大脑访问外网时用 | 无 |
| `nodeMirror` | 一个基础 URL，提供和 `https://nodejs.org/dist` 一样的内容 | 无 |
| `bridgeHost`、`bridgePort` | 身体在哪里等大脑来连；只在本机 | `127.0.0.1`、`25590` |
| `allowedCommands` | bot 可以执行的服务器指令（见下） | |

给管理员用的控制台指令（权限等级 2）：

```
aiplayer brain status                  每个大脑：状态、面板地址、日志文件
aiplayer brain start|stop|restart [id] 队长的大脑；给了 id 就是那个队员的
aiplayer panel                         面板地址和口令；只能在服务器自己的控制台执行
aiplayer list | spawn <名字> | despawn <名字> | stop <名字>
```

## 第一次在面板里配置

打开面板，登录，进 **设置**：

1. **模型**：添加服务商，填接口类型、服务地址、API key 和模型名，点“测试连接”。再给对话线（和人说话）、干活线（操作身体）各选一个模型。用 Claude 订阅的话，接口类型选 Claude Code；第一次使用时要下载 Agent SDK，需要几分钟，这期间的调用会等它。服务商的卡片上会显示 Claude Code 以谁的身份登录；点那里的“用 Claude 登录”会打开 Claude 的页面，再把页面显示的授权码粘贴回来。用 ChatGPT 套餐的话，接口类型选 ChatGPT，然后在服务商的卡片上登录（见下面的“使用 ChatGPT 订阅”）。
2. **玩家**：在“身份和听谁的”里给它起名字，填主人名单（你们的游戏名）。填了以后，只有主人能指挥它。
3. **游戏连接** 会显示它由游戏服务器管理，没有要填的东西。

然后点面板左上角玩家卡片上的 **上线**，它会出现在出生点。想让它直接出现在你身边，管理员在游戏里执行 `/aiplayer spawn <名字>`。

要让它在游戏里能干活：

- **给工具**：GTNH 里原版和 GT 的镐、铲挖不动东西，要给它匠魂工具。扔在它脚边，它会自己捡。
- **队伍、领地、任务与售货机**：在游戏里执行 `/aiteam`（`aiteam [invite [bot|all] | status [bot]]`，普通玩家即可执行，不需要管理员权限）。它会以你的正常权限一次邀请机器人加入你的 **ServerUtilities** 领地队伍、**GTNH Team**（共用售货机队伍钱包和矿脉）和 **BetterQuesting** 任务书队伍（共用任务进度与售货机交易解锁），在线机器人会当场接受。机器人与真人队友共用任务奖励名额与售货机冷却限额，不会成倍增加奖励份数。
- **皮肤**：在面板“设置 → 玩家”的“皮肤”一栏填一个 Minecraft 正版账号的名字，它就穿那个账号的皮肤。（服务器自己装了皮肤 mod 的，也可以用那个 mod 的指令，比如 `skin <它的名字> set <正版用户名>`；GTNH 本身没有。）

然后在游戏里叫它的名字说话就行。

### 使用 ChatGPT 订阅

**ChatGPT** 这种接口通过 OpenAI 的 [Sign in with ChatGPT](https://developers.openai.com/siwc) 计划使用你自己的 ChatGPT 套餐。你在面板上登录，大脑带着这次登录得到的令牌，把请求发到 OpenAI 公开的 Responses API（`api.openai.com/v1/responses`）。不需要 API key，也不下载任何东西。OpenAI 把这种用法开放给在用户自己机器上运行的开源程序，并称它为预览，所以模型、额度和条款都可能变。本节内容以 2026-12-23 读到的 OpenAI 页面为准。

**打开之前先读条款。受约束的是你，也就是账号的主人。** [Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/) 第 3.1 节（ChatGPT plan usage）原文：

- “**User authorization.** Requests must be for the authenticated user and arise from their activity or expressly authorized automations or background processes. Obtain express consent before background use. Another user's activity must not trigger requests to the authenticated user's account.”（请求必须是为登录的那个用户发的，由他自己的活动、或他明确授权的自动化和后台进程引起；后台使用前要取得明确同意；别的用户的活动不得引起发往这个账号的请求。）
- 不得允许或鼓励 “Using one user's subscription to fulfill another user's requests”（用一个用户的订阅去完成另一个用户的请求），也不得 “Pooling, transferring, reselling, gifting, or sharing ChatGPT plan usage or Authentication Tokens”（合用、转让、转卖、赠送或共享套餐用量或令牌）。
- “**User control.** Requests must originate from the user's local runtime or a remote runtime only that user controls.”（请求必须从用户本地、或只有该用户控制的远程环境发出。）第 1 节还有：“Any persistent storage of Authentication Tokens must be local and under the user's control, not in a remote or managed environment.”（令牌只能存在本地、由用户控制的地方，不能存在远程或托管环境里。）
- “**No charge.** Users must be able to use their ChatGPT plan through SIWC without paying you or upgrading to a paid version of your application.”（不得为此向用户收费。）
- 第 1 节：“Use your app's own name during sign-in and activation.”（登录时用应用自己的名字。）第 7 节：违反条款时 OpenAI “may suspend or disable your application's access to SIWC”（可以暂停或停用这个应用的接入）。

这对游戏服务器上的 AI 玩家意味着什么。以下是我们的理解，不是法律意见，决定权在你：

- **别的玩家。** 谁跟它说话它都回答的话，别人的活动就会用你的套餐发请求，这正是条款明文禁止的。主人名单（设置 → 玩家）里只填你自己的玩家名：这样只有你能指挥它，只有你的话会让它开始思考；别人在聊天里说的话仍然会作为背景发给 OpenAI，但那是在你引起的请求里。主人名单为空、或者里面有别人时，不要用这种接口，改用 API key。面板在登录旁边显示现在谁能指挥它。
- **你不在的时候。** 你下线以后 bot 还在干活：任务结束、提醒、条件监视器和小队成员都会让它思考。这就是条款里要你明确同意才允许的“后台使用”。面板在第一次登录前征求这个同意，并记下你同意的时间（`aiplayer/shared/chatgpt/consent.json`，日志里也有一行）。
- **在哪里运行。** 你自己的机器，或者只有你控制的服务器，比如你自己管理的 VPS；OpenAI 的指南有一页专讲[自托管虚拟机](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms)。由服务商管理机器、服务商能读到你文件的游戏托管，不算只有你控制的环境。令牌留在 `<服务器目录>/aiplayer/shared/chatgpt/`，只有运行服务器的那个系统账号能读。
- **费用。** 请求算在你套餐自己的额度里；本项目不收任何费用。Plus 的五小时额度和你用 ChatGPT 做的其他事共用。在 ChatGPT → Settings → Usage 里能看到这个应用占了多少，也能给它设上限。
- **哪些套餐。** OpenAI 的帮助页面列出 Go、Plus、Pro 和 Business，并说开源工具“remain available to all ChatGPT users”（对所有 ChatGPT 用户开放）。不过维护者试过一个 Free 账号（2026 年 10 月，在另一个用同一种登录的程序里），登录时被拒；Plus 账号可以。

**登录**

1. 设置 → 模型 → **添加服务商**，接口类型选“ChatGPT”。它没有地址，也没有 key。保存。
2. 在这个服务商的卡片上读那份说明，勾选，点 **用 ChatGPT 继续**。
3. 在你自己的浏览器里打开面板给出的链接。登录 ChatGPT 并同意。ChatGPT 会问这个应用叫什么：保留“Alu AI Player”。
4. 浏览器会被带到一个以 `http://127.0.0.1:<端口>/auth/callback` 开头的地址。OpenAI 的流程规定必须是这个地址，它指的是浏览器所在的那台机器。
   - 浏览器和服务器在同一台机器上：页面显示“已收到登录”，面板显示你已登录。
   - 服务器在别处（通常如此）：浏览器会说连不上。这是正常的。把地址栏里的整个地址复制下来，粘贴到面板上的输入框里，点 **完成登录**。地址里是一个一次性的代码，没有大脑手里的另一半密钥就没用，这次登录结束后也就失效了。
   - 或者，能用 SSH 的话，在打开链接之前先转发面板显示的那个端口：`ssh -L <端口>:127.0.0.1:<端口> <服务器>`，浏览器就能直接连到大脑。
5. 如果 ChatGPT 的页面上写着“A required permission is unavailable”，说明你的套餐不包含在其他应用里使用。面板随后会说 ChatGPT 登记了这个应用、但没有允许它使用你的套餐。升级之后再点一次 **用 ChatGPT 继续**：登录会接着用同一个账号。
6. 添加模型：“从接口拉取”会列出你的账号能用的模型。点“测试连接”，然后给两条线选模型。

对于远程机器，OpenAI 自己的指南是在你的电脑上登录，再把凭据文件复制到服务器。粘贴地址做的是同一件事，但不用搬运令牌：这次登录是大脑发起的，PKCE 的校验码在它手里，它用完全相同的回调地址去换取令牌。OpenAI 的页面没有写粘贴这种做法；第 4 步里的 SSH 转发才是和页面逐字一致的路线。

**之后**

- 一次登录供这个服务器上所有 bot 使用：队长和小队成员读同一个 `aiplayer/shared/chatgpt/credentials.json`，谁需要新令牌就替大家续上。不要把这个文件复制到另一个同时在运行的服务器上：两边谁先续期，另一边的会话就结束了（`refresh_token_reused`），得重新登录。
- 只要 bot 在用，登录就一直有效：令牌会自己续期，30 天没有续期才过期。
- 服务商卡片上的 **退出登录** 会结束 OpenAI 那边的会话并删除令牌。要把这个应用从你的账号里彻底移除：ChatGPT → Settings → Security and login → Login connections → Sign in with ChatGPT → Disconnect。
- 模型的输出上限和温度对这种接口不起作用：套餐这条线路不接受这两个字段，所以不会发出去。思考力度用模型的“effort”选项来设。
- 本项目还没有用真实的 ChatGPT 账号跑过这种接口。登录流程和请求格式依据的是 OpenAI 的页面，以及维护者在另一个程序里用同一流程实测的结果；可能还有毛糙的地方，遇到问题请带上日志里的内容反馈。

### 使用 Google AI 订阅

**Antigravity** 这种接口通过 Google 的 [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli)（`agy`）使用 Google AI 套餐（个人 Google 账号上的 Pro 或 Ultra）。大脑以无界面模式启动 CLI，把它当作模型：bot 自己的指令作为 CLI 的自定义 agent，bot 的工具作为同一台机器上的工具服务器提供给它。不需要 API key。请求计入套餐自己的每周额度和五小时额度，面板上会显示。

**打开之前先读条款。受约束的是你，也就是账号的主人。** [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) 第 6 条禁止 “using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software”（在第三方软件里直接使用 Antigravity 提供的凭据）和 “repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend”（把 Antigravity 改作外部智能体循环或推理后端的原始模型代理），并允许 “running the unmodified Antigravity harness through its supported interfaces”（通过受支持的接口运行未经修改的 Antigravity），其中包括 “using the Antigravity CLI in headless mode”，以及用自定义 agent 和 MCP 服务器配置它。本程序从不接触 CLI 的令牌，并且通过这些接口运行未经修改的 CLI，但确实把它用作 bot 的模型，用 bot 自己的指令和工具代替了 Antigravity 的。Google 把这算作允许的用法还是禁止的用法，尚无定论；这是我们的理解，不是法律意见，决定权在你。条款说，违反 “may result in suspension of your Antigravity access with an appeal path for re-enablement”（可能暂停你的 Antigravity 访问，可以申诉），并且 “no impact on your broader Google account”（不影响你 Google 账号的其他部分）。默认情况下 Google 会用发送的内容改进它的产品；可以在 Antigravity 的设置里关闭。

**怎么配置**

1. 不用安装什么：运行游戏服务器的系统用户没有 Antigravity CLI 时，大脑会在你登录或第一次使用这类模型时，从 Google 下载当前版本（约 130 MB，解开后 360 MB）到 `aiplayer/runtime/` 里。大脑先找 `~/.local/bin/agy`，再找 PATH 里的 `agy`；`AIPLAYER_ANTIGRAVITY_PATH` 可以另外指定一个。
2. 在面板上添加一个 Antigravity 类型的服务商。它的卡片会显示有没有找到 CLI、谁登录了。要在那里登录，点“使用 Google 继续”，打开它给出的页面，把 Google 页面显示的授权码粘贴回来。自己以该用户运行 `agy login` 效果相同。
3. “从接口拉取”会列出套餐提供的模型；模型名里带着思考强度，比如 `gemini-4-neon-high`。

bot 的每段对话在等待工具或两轮之间休息时是一个约 300 MB 的 `agy` 进程，每个 bot 最多保留四个。图片不会传给模型，所以不要打开“这个模型能看图”。这种接口只在 Linux 上用 CLI 1.6.1 跑过。

### 使用本地部署的模型

自己跑的模型（Ollama、llama.cpp、vLLM、LM Studio）是一个 **OpenAI 兼容** 类型的服务商：地址填它的服务地址（Ollama 是 `http://127.0.0.1:11434/v1`），服务不要密钥就随便填一段文字，模型名填服务认的那个名字。能不能用好，看两件事：

- **在模型上填“上下文窗口（token）”**，填服务实际给它的上下文长度：Ollama Modelfile 里的 `num_ctx` 或 `OLLAMA_CONTEXT_LENGTH`，llama.cpp 的 `-c`，vLLM 的 `--max-model-len`。Ollama 自己的默认值看显卡（显存不到 24 GiB 是 4k，24 GiB 起 32k，48 GiB 起 256k），不能通过这个接口设置，而且请求太长时它不报错：最早的消息被悄悄丢掉。填了窗口，大脑就按自己的计数留在窗口里：历史更早压缩，工具结果截得更短，交接记录更小，装不下的请求先压缩再发。
- **至少给 32,000 token，64,000 比较从容。** 干活线每次请求在没有任何历史之前就带着约 10,000 token，对话线约 7,000（提示词、手册目录、列表里的工具、当前状态）。64k 时干活线两次压缩之间能留约 30,000 token 的历史；32k 时约 9,000，也就是几轮活，所以会经常压缩，长活要靠工作清单和记忆。低于 16,000 的值不接受。

窗口改变了什么，以填 64,000 和 32,000 的模型为例（没有设输出上限）：

| | 不填窗口 | 64,000 | 32,000 |
|---|---|---|---|
| 历史阈值，干活线 / 对话线 | 240,000 / 120,000（设置里的上限） | 39,936 / 39,936 | 18,602 / 18,602 |
| 单个工具结果，字符 | 20,000 | 20,000 | 12,000 |
| 交接记录，字符，干活线 / 对话线 | 20,000 / 10,000 | 17,971 / 10,000 | 8,370 / 8,370 |
| 写交接记录时一次读的对话记录，字符 | 240,000 | 96,000 | 48,000 |

设置里的上限仍然是上限：窗口不会把哪一项调高。上下文有几十万 token 的托管模型留空。

- 每条线的工具列表里只有它最常用的工具；其余的用 `find_tools` 查出来，再用 `use_tool` 运行。小窗口里的空间就是这样腾出来的，对所有模型都一样。
- 某个本地模型该搜的时候会不会搜、能不能照着给它看的 schema 把找到的工具的参数写对，本项目还没有测过。头几个小时留意活动日志里的 `find_tools` 调用和 “Invalid arguments” 结果。

## 小队

你刚配置好的这个 AI 玩家是**队长**。它身边最多还能有 **6** 个 bot，也就是它的队员。每个队员是一个独立的大脑进程（约 350 MB，每次思考都花 token），有自己的名字、记忆和设置。它们由 mod 启动和停止，不用你手动启动。

- **在游戏里**：让队长把谁叫来。它有两个工具：`summon` 启动一个队员、新建一个队员，或者让一个队员离开；`roster` 列出服务器存着的队员。
- **在面板上**：**小队** 页列出所有队员，不管在不在运行。**新队员** 按名字、分工、说话风格和皮肤新建一个；**启动** 启动一个已有的；**让它离开** 让它的身体退出游戏并结束它的大脑。它的记忆和设置留着，下次启动还在。

新队员在创建时从队长那里拿一次模型设置、主人名单和语言。队长的面板能看到所有队员，所以只需要那一个地址和口令。第七个启动会被拒绝。`aiplayer.json` 里的 `maxSubordinates` 可以把数量调小；服务器停止时在运行的队员，会随服务器一起回来。详见 [SQUAD.md](SQUAD.md)。

## 数据在哪里，要备份什么

AI 玩家的所有东西都在 `<服务器目录>/aiplayer/` 里，不在 `config/` 里，所以升级整合包时替换 `config/` 不会动到它。

| 路径 | 内容 | 要备份吗 |
|---|---|---|
| `aiplayer/bots/leader/` | 队长的设置（`config.json`，里面有 **API key 和面板口令**）、记忆、历史、工作清单、它自己的日志 | **要** |
| `aiplayer/bots/<id>/` | 每个队员的同样内容，外加它的 `identity.json` | **要** |
| `aiplayer/shared/` | 小队共用的：基地的做法、你写的手册、反馈簿、保存的产线方案，以及 `chatgpt/` 里的 ChatGPT 登录（**含令牌**） | **要**；恢复出来的 `chatgpt/` 里的登录可能已经失效，重新登录即可 |
| `aiplayer/squad-state.json` | 哪些大脑当时在运行，好让它们随服务器再启动 | 和其他的一起 |
| `aiplayer/packdata/` | 整合包资料 | 不用：会重新下载。是你自己放的就要 |
| `aiplayer/runtime/` | 解包出来的大脑、Node.js、Claude Code、Antigravity CLI | 不用：会从 jar 和下载重新生成 |
| `aiplayer/logs/<id>.log` | 每个大脑打印的内容；超过 10 MB 的文件在大脑下次启动时另存，保留 5 个旧文件 | 不用 |
| `config/aiplayer/aiplayer.json` | mod 的设置 | **要**，升级整合包时记得带过去 |
| `config/aiplayer/schematics/` | bot 可以照着建的图纸 | 放了东西就要 |
| `config/aiplayer/bridge-token.txt` | 调试工具连身体用的口令 | 不用：会重新生成。**别给任何人看** |
| `aiplayer/bots/<id>/worlds/<世界 id>/` | 这个 bot 给一个世界留着的东西：记忆、工作清单、提醒和条件监视器、两条线的对话、子思维 | **要**；它就在 bot 的目录里 |
| `aiplayer/bots/<id>/world.json` | 这个 bot 到过哪些世界、上一次在哪个 | 跟其余的一起 |
| `aiplayer/shared/worlds/<世界 id>/` | 小队给一个世界留着的东西：基地的做法连同地点和布局（`methods.json`），以及你给这个世界起的名字和写的规矩（`world-settings.json`） | **要**；它就在 `aiplayer/shared/` 里 |
| `aiplayer/shared/server-settings.json` | 你给整个服务器设的东西：bot 看的时钟用哪个时区（“设置 → 玩家”里的“这个服务器”；没设时是这台机器的时区） | **要**；它就在 `aiplayer/shared/` 里 |
| `aiplayer/shared/providers.json` | 这个服务器的模型服务商（连同密钥）和每个服务商下保存的模型：整个小队共用一份，在任何一个 bot 的面板上加的服务商或模型，其他 bot 都有。每个 bot 自己的 `config.json` 只记它的各条线用其中哪一个 | **是**；它在 `aiplayer/shared/` 里，含 API 密钥 |
| `aiplayer/bots/<id>/worlds/adoption-backup/`、`aiplayer/shared/worlds/adoption-backup/` | 第一次带着世界 id 启动、把文件搬进世界的文件夹之前留的一份副本 | 还可能退回旧版本时留着；之后可以删 |
| `<世界存档>/aiplayer/world-id` | 世界的 id，存在存档里 | 跟着世界的备份走。让它留在存档里：没有它的存档会得到一个新 id，bot 会把它当成从没来过的世界 |

`aiplayer/bots/` 和 `aiplayer/shared/` 里有 key、ChatGPT 登录和 bot 记住的东西：别提交到 git，也别发给别人。要彻底删掉一个队员，在停服时删掉它的 `aiplayer/bots/<id>/` 目录；程序自己不会删。

**世界**（2026-12-23 加入；还没有进游戏测试过）。bot 对一个世界知道的事跟着那个世界存，认世界靠的是存档里的 id，不是文件夹的名字：存档改名、搬走、从备份恢复，对它们都没有影响。

- **服务器载入了一个新世界**（换了 `level-name`，或是一个新存档）。bot 在那里从空的开始：记忆、工作清单、提醒、对话、基地的做法，还有“设置 → 玩家”里的“这个世界”。它们的设置、key、皮肤、手册、意见簿、产线分析和日志都和原来一样。两条线各被告知一次这是另一个世界，活动日志里也记一条。另一个世界的东西不删也不搬。
- **服务器换回了以前的世界。** bot 发现那个世界的一切还是离开时的样子，并被告知它们回来了。
- **更新后的第一次启动。** bot 已有的文件属于那时载入的世界。每个大脑把自己的搬进 `worlds/<世界 id>/`，小队的搬进 `aiplayer/shared/worlds/<世界 id>/`，只搬一次；搬之前每一项先在 `worlds/adoption-backup/` 里留一份副本，一直留着。你原来写的服务器名字和规矩成了这个世界的“这个世界”。这些都不用你动手；大脑的日志（`aiplayer/logs/<id>.log` 里以 `[world]` 开头的行）写着搬了什么。这第一次启动要载入 bot 一直在干活的那个世界：文件会归到那时载入的世界。
- **退回旧版本。** 旧版本直接在 `aiplayer/bots/<id>/` 和 `aiplayer/shared/` 里找这些文件，看不到搬走的东西。停服后把它们复制回去：要更新那一刻的状态就从 `worlds/adoption-backup/` 取，要某个世界现在的状态就从 `worlds/<世界 id>/` 取。
- **存档丢了 `aiplayer/world-id`** 时，下次启动会得到一个新 id，bot 从空的开始。它们留着的东西还在以旧 id 命名的文件夹里：停服，把那个 id 写进存档的 `aiplayer/world-id`，再启动。

## 装好以后要知道的事

- 默认无敌、不掉饱食度，可以在面板里关掉。
- 紧急停止：管理员执行 `/aiplayer stop <名字>` 取消它的全部任务，`/aiplayer despawn <名字>` 让它下线。`aiplayer brain stop` 结束队长的大脑本身；它会一直停着，直到执行 `aiplayer brain start` 或有玩家进服。
- 它能执行的服务器指令有白名单，默认只有 `home` `sethome` `delhome` `homes` `spawn` `back` `tell` `msg` `w` `tpa` `tpaccept` `team join` `gtnhteam accept` `gtnhteam deny` `gtnhteam info` `chunks claim` `chunks unclaim` `chunks load` `chunks unload` `chunks info`（后五条是认领、放弃、常加载它脚下那个 ServerUtilities 区块，算在它所在的队伍名下）。要加的话，改服务器上 `config/aiplayer/aiplayer.json` 里的 `allowedCommands`，再重启服务器。
- 服务器开着白名单时，它第一次上线会被自动加进去。
- 在出生点保护范围内，它和普通玩家一样，点不了也挖不了。
- 图纸：把 `.schematic` 放进服务器的 `config/aiplayer/schematics/`，或者在面板上传。箱子、楼梯、机器这类带朝向或内容的方块它还不放，会列出来留给人。
- 它算一个在线玩家。服务器按在线人数跳过夜晚时，它也算在人数里。
- 大脑随服务器一起停止，不会在服务器停了以后还留着。
- 已知问题：
  - 打不开铁门这类红石门；要进被栅栏围住的地方时，可能挖地道绕进去。
  - AE2 的无线终端没有实测过；ME 网络的流体和下单合成还没做。

## 更新

把 `mods/` 里的 jar 换成新的，重启服务器。更新就这一步：大脑在 jar 里面，所以两边版本总是一致的，只改了大脑也要重启。换上新 jar 后第一次启动时，mod 解包新的大脑、删掉旧的，Node.js 版本变了的话再下载一次。设置、记忆和没做完的任务都接着用。

GTNH 整合包升级后，大脑会自己下载新版本的整合包资料，前提是现在这份是它自己下载的；你自己放的资料要你自己换。

如果你用过更早的版本，那时大脑是用 `pnpm start` 单独启动的程序：仓库 `v0.5.0` 标签里的 `tools/migrate-managed` 会把它的数据目录复制到 `<服务器目录>/aiplayer/`，并打印每一步；不加 `--apply` 就什么都不改。见 [DEPLOY.md](DEPLOY.md)。

## 出问题时

先在控制台执行 `aiplayer brain status`，再看大脑自己的日志 `<服务器目录>/aiplayer/logs/leader.log`（队员的是 `logs/<id>.log`）。mod 自己说的话在服务器日志里，是来自 `aiplayer` 的那些行。日志是英文的。

| 现象 | 原因和做法 |
|---|---|
| 没有 `AI player panel` 这一行 | 装好以后还没有人进过服：第一个大脑随第一个玩家启动（或执行 `aiplayer brain start`）。不是这个原因的话看 `aiplayer brain status`：`starting (not connected yet)` 表示还在下载 |
| `unsupported platform: there is no official Node … build for …` | 这台机器不在“要准备什么”列出的范围里（Alpine 等 musl 系统、32 位、别的处理器）。这里跑不了大脑；把服务器放到 glibc 的 Linux、Windows 或 macOS 上 |
| `cannot download https://nodejs.org/…` | 连不上 nodejs.org。设置 `brainProxy` 或 `nodeMirror`，或者把信息里写的压缩包放进 `aiplayer/runtime/downloads/`。mod 会自己重试，间隔越来越长（最长 5 分钟）；执行 `aiplayer brain start` 会马上重试 |
| `… is not the official archive (sha256 …, expected …)` | 下载到的内容，或你放的文件，不是钉住的那一个：路上被改过、没下完整，或者版本不对。下载的会自己重试。你放在 `aiplayer/runtime/downloads/` 里的文件会一直被拒绝：换成正确的，或者删掉让它自己下载 |
| `… is not the official Node … binary`，或 `the brain in … is not what this jar carries` | `aiplayer/runtime/` 下有东西被改过。删掉信息里写的文件或目录（或者把 `aiplayer/runtime/node` 和 `aiplayer/runtime/brain` 整个删掉），再执行 `aiplayer brain start`，它会重新安装 |
| `this build carries no brain` | 这个 jar 是从源码编译的，没带大脑。用发布的 jar，或者照下面的方法编译 |
| `leader.log` 里有 `Cannot download the GTNH … dataset` 或 `sha256 mismatch` | 连不上 github.com，或者文件不是钉住的那一个。这期间大脑不带整合包资料运行（名字是英文，配方很少），下次启动时再试。也可以照信息里说的手动放两个文件 |
| `leader.log` 里有 `No dataset is downloaded: … pins none for pack version …` | 服务器的 GTNH 版本在这个发布里没有对应的整合包资料。用 gtnh-almanac 自己构建：[PACKDATA.md](PACKDATA.md) |
| 大脑不停重启：`… ended by itself after N s (exit code 1) …; starting it again in N s` | 原因在 `aiplayer/logs/leader.log` 的末尾。最常见的是下一行 |
| `leader.log` 里有 `EADDRINUSE` | 面板端口被占用了，可能是别的程序，也可能是同一台机器上的另一个服务器。在 `config/aiplayer/aiplayer.json` 里换一个 `panelPort`，重启服务器 |
| 某个队员是 `failed` | 它的大脑连续五次都在一分钟内结束。看 `aiplayer/logs/<id>.log`，然后在小队页或用 `aiplayer brain start <id>` 再启动 |
| `… refused to start as it was set up (exit code 78)` | 大脑没有从 mod 拿到口令。重启服务器；还是这样的话，带上日志报告给我们 |
| 模型“测试连接”失败 | 服务地址、key、模型名；要走代理时看 `brainProxy` |
| Claude Code 模型：`cannot download the Claude Agent SDK` 或 `integrity mismatch` | 连不上 registry.npmjs.org，或者文件不是钉住的那一个。信息里写了是哪两个文件、放到哪里 |
| ChatGPT 模型：`not signed in to ChatGPT` 或 `the ChatGPT sign-in has ended (…)` | 到 设置 → 模型 里这个服务商的卡片上登录。30 天没用过、你在 ChatGPT 的设置里断开了这个应用、或者它的文件被复制到另一个服务器上用过，登录都会结束 |
| ChatGPT 登录：“这个 ChatGPT 套餐不包含在别的应用里使用” | 这个账号的套餐不提供在别的应用里使用（Free 账号见过这种情况）。换一个付费套餐的账号，或者用 API key |
| ChatGPT 模型：`subscription_sharing_usage_limit_exceeded` | 到了你套餐的用量上限，或者你给这个应用设的上限。ChatGPT → Settings → Usage 里能看到是哪一个、什么时候重置。大脑不会重发被拒的那次请求，之后五分钟内什么都不发；在上限重置之前，后面的轮次同样会失败。退出再重新登录可以解除这五分钟的暂停 |
| ChatGPT 模型：`subscription_sharing_unsupported_capability … (param …)` | 套餐这条线路不接受报错里写的那个字段。如果它是你在模型的“额外请求参数”里填的，删掉它；否则请带上这条信息反馈 |
| ChatGPT 模型：`subscription_sharing_user_not_eligible` | OpenAI 不允许这个账号或工作区使用套餐（Business 需要管理员允许这个应用） |
| 名字都是英文，配方很少 | 没有整合包资料：见上面讲 dataset 的两行 |
| 在基地里什么都动不了 | 领地权限：`/team status <它的名字> ally` |
| 挖不动方块 | 没给匠魂工具 |
| 忘了面板口令 | 在控制台执行 `aiplayer panel`，或看 `aiplayer/bots/leader/config.json` 里的 `panel.password` |

## 从源码编译

需要 JDK 25、Node 24 和 [pnpm](https://pnpm.io/installation)，并且能联网；第一次编译要下载 Minecraft 和 Forge 的开发依赖，几百 MB。Windows 上请在 Git Bash 或 WSL 里运行。

```bash
git clone https://github.com/igoforth/alu_gtnh_aiplayer.git
cd alu_gtnh_aiplayer/brain
pnpm install --frozen-lockfile
pnpm build:panel                               # 网页面板
pnpm dist                                      # 打包大脑：brain/dist/brain.zip 和 manifest.json
cd ../mod
./gradlew build -PbrainDist=../brain/dist      # 带着这个大脑的 jar
```

产物在 `mod/build/libs/`，用名字里不带 `-dev`、`-sources` 的那个 jar。不加 `-PbrainDist` 也能编译出 jar，但里面没有大脑，服务器启动时会这样提示。
