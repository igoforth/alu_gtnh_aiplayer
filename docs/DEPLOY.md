# 发布，以及部署到正式服

一次发布就是一个文件 `aiplayer-<版本>.jar`：mod 里面带着同一版本的大脑。部署就是替换服务器 `mods/` 里的这个 jar，再重启游戏服务器。**每次更新都要停一次游戏**（大约一分钟，在线的人会掉线），只改了大脑也一样：两边不再分开部署。

下面 `$SERVER` 是服务器目录（里面有 `mods/`、`config/`）。管理员在一台新服务器上要做什么，见 [INSTALL.md](INSTALL.md)；这一页讲我们自己怎么做。

## 一、怎么做出一个发布

推一个 `v*` 标签就是发布：

```bash
git tag v0.2.0 && git push origin v0.2.0
```

`.github/workflows/release.yml` 随后以这个标签为版本调用 CI 工作流（`ci.yml`），把构建产物挂到 GitHub release 上：

1. **brain 任务**：`pnpm install --frozen-lockfile`、`typecheck`、`check`、`translations:check`、`build:panel`，然后 `node scripts/dist.ts --version <标签>` 把大脑打包成 `brain/dist/brain.zip` 和 `manifest.json`，整套测试再对着这个压缩包跑一遍（`AIPLAYER_DIST=dist`：`test/dist.test.ts` 把它解开，从里面启动一个大脑）。
2. **mod 任务**：带着 `VERSION=<标签>` 执行 `./gradlew build -PbrainDist=../brain/dist -Prelease`。jar 里的 `assets/aiplayer/brain.zip` 就是那个压缩包，`assets/aiplayer/runtime.json` 记着压缩包、包里每个文件、以及每个平台的 Node 构建的哈希。大脑缺失或版本和 mod 不一致时，`-Prelease` 会让构建失败。
3. **发布**：`aiplayer-<标签>.jar` 和 `aiplayer-<标签>.jar.sha256` 挂到 release 上，说明自动生成。

一次发布钉住了什么，打标签前怎么更新这些钉子：

| 钉住的东西 | 在哪里 | 怎么更新 |
|---|---|---|
| 每个平台的 Node 构建（压缩包和可执行文件的 SHA-256） | `mod/node-runtime.json`，版本取自 `brain/.tool-versions` | `tools/pin-node`（`--check` 比较两边） |
| 每个 GTNH 版本的整合包资料（SHA-256） | `brain/almanac-data.json` | `tools/pin-almanac`（`--check`、`--verify`） |
| Agent SDK 的包（SHA-512） | 打包后大脑里的 `addons.json`，由 `pnpm dist` 按 `brain/pnpm-lock.yaml` 写出 | 更新这个依赖 |

Agent SDK 不在 jar 里：它的许可不允许转发，所以大脑在第一次使用 Claude Code 模型时在服务器那台机器上自己下载。jar 里确实带着的东西，许可声明在打包后大脑的 `THIRD-PARTY-NOTICES` 里（见 [NOTICE](../NOTICE)）。

**在本地做出同样的 jar**（等不及打标签的修复，或者打标签前先检查）。大脑的版本要和 mod 的一致，而 Gradle 是从 git 推出版本的，所以先提交：

```bash
V=$(tools/gradle -q properties --property version | sed -n 's/^version: //p')
(cd brain && pnpm install --frozen-lockfile && pnpm build:panel && node scripts/dist.ts --version "$V")
tools/gradle build -PbrainDist=../brain/dist -Prelease    # mod/build/libs/aiplayer-$V.jar
```

## 二、更新正式服

```bash
# release 里的两个文件，互相校验
gh release download v0.2.0 --pattern 'aiplayer-*'
sha256sum -c aiplayer-v0.2.0.jar.sha256

# 停服、换 jar（只留一个 aiplayer*.jar）、启动
rm "$SERVER"/mods/aiplayer*.jar
cp aiplayer-v0.2.0.jar "$SERVER/mods/aiplayer.jar"
```

启动后日志里先有 `Bridge listening on 127.0.0.1:25590`，新版本会有 `Unpacked the brain …`，队长的大脑连上以后有 `AI player panel: http://…`。停服前在运行的队长大脑会随服务器一起启动，当时在运行的队员也一样，不需要有人进服。bot 没做完的任务会继续。

- **回退**就是换回上一个 jar：大脑跟着回去。`$SERVER/aiplayer/` 下的数据不会回退。
- **某个大脑不对劲**时可以不停游戏重启它：在控制台或通过 RCON 执行 `aiplayer brain restart [id]`。这只是把同一个大脑再启动一次；改过的大脑要换新的 jar。
- **代理**：`aiplayer.json` 里的 `brainProxy`；或者在游戏服务器自己的环境里设 `HTTPS_PROXY` 和 `NODE_USE_ENV_PROXY=1`，大脑会继承。
- **GTNH 升级**：先在测试实例上跑一遍（对着新版本重新执行 `tools/testserver setup`），确认 bot 能上线、能走、能挖，再升级正式服。mod 靠反射读 GregTech、ModularUI 等 mod 的内部，版本变了可能要跟着改。

服务器上有什么：

| | |
|---|---|
| `$SERVER/mods/aiplayer.jar` | 发布的 jar |
| `$SERVER/config/aiplayer/aiplayer.json` | mod 的设置：端口、`panelHost`/`panelPort`、`maxBots`、`maxSubordinates`、`brainProxy`、`nodeMirror`、允许的指令、天然方块和垫脚方块清单、默认是否无敌、平直路段是否疾跑 `sprint`、`newBotCommands`。想让每个 bot 都用同一个皮肤，在里面写 `"newBotCommands": ["skin {name} set 某个正版用户名"]`，重启后对新建的 bot 生效 |
| `$SERVER/config/aiplayer/schematics/` | 图纸目录，把 `.schematic` 放进去即可，不用重启 |
| `$SERVER/config/aiplayer/bridge-token.txt` | 给连身体的工具（`tools/bridge.py`）用的口令，只有属主可读。大脑不用它：每个大脑启动时从 mod 拿到自己的口令 |
| `$SERVER/aiplayer/bots/leader/`、`bots/<id>/` | 每个 bot 的数据：配置（含 API key 和面板口令）、记忆、历史、日志。**正式服和测试服绝不共用** |
| `$SERVER/aiplayer/shared/` | 小队共用的东西，包括 `production-plans/` 和 ChatGPT 登录（`chatgpt/`，含令牌）。**正式服和测试服绝不共用** |
| `$SERVER/aiplayer/packdata/` | 整合包资料：大脑下载的，或者手动放的 |
| `$SERVER/aiplayer/runtime/` | 解包出来的大脑、Node、Agent SDK；没有了会重新生成 |
| `$SERVER/aiplayer/logs/<id>.log` | 每个大脑打印的内容 |
| `$SERVER/aiplayer/squad-state.json` | 哪些大脑当时在运行，下次启动用 |

bridge 只监听本机，面板默认也是。我们对外的面板地址是一条通到队长 `127.0.0.1:28765` 的隧道，所以 `panelPort` 保持这个值。

升级整合包时，记得把 jar、`config/aiplayer/` **和 `aiplayer/`** 都带过去。

<details>
<summary>用自己的管理脚本管服务器的情况（我们的做法，仅作示例）</summary>

我们的正式服由一套管理脚本管：附加 mod 放在它的 `overrides/`，在 `extras.json` 登记哈希，这样升级的预检认得它，升级时会自动带上。`$M` 是管理目录。

```bash
cp aiplayer-v0.2.0.jar "$M/overrides/new-server/files/mods/aiplayer.jar"
sha256sum "$M/overrides/new-server/files/mods/aiplayer.jar"
```

在 `$M/overrides/extras.json` 里加一项（`sha256` 用上面算出来的；每次发布都要更新）：

```json
{
  "path": "overrides/new-server/files/mods/aiplayer.jar",
  "sha256": "…",
  "sides": ["server"],
  "policy": "Server-only AI player (alu_gtnh_aiplayer), brain included. Re-test on the test instance before each GTNH upgrade."
}
```

在 `$M/overrides/migration-policy.json` 的 `preserve_paths` 里加上 `"config/aiplayer"` 和 `"aiplayer"` 两行，升级时保留 mod 的设置和 bot 的数据。然后停服、把 jar 复制进实例的 `mods/`、启动：

```bash
systemctl --user stop gtnh.service
cp "$M/overrides/new-server/files/mods/aiplayer.jar" "$M/instances/new-server/mods/aiplayer.jar"
systemctl --user start gtnh.service
journalctl --user -u gtnh.service -f | grep -m1 'AI player panel'
```

</details>

## 三、迁移大脑原来单独运行的服务器

在现在这种布局之前，大脑是一个独立的程序：每个 bot 一个进程、一个数据目录，由 systemd 单元启动，旁边放着整合包资料和小队共用的文件夹。`tools/migrate-managed` 把这些目录复制到 mod 现在存放它们的位置。

```bash
tools/migrate-managed --server "$SERVER" --leader /old/brain/data \
    --member beta=/old/squad/beta --member gamma=/old/squad/gamma \
    --shared /old/squad/shared --packdata /old/brain/packdata \
    --panel-port 28765 --resume            # 打印它会做什么
# … 同样的参数再加 --apply                # 真的去做
```

- 不加 `--apply` 时只检查和打印。它从不停止或启动任何东西：它把该由你执行的命令和回退的办法打印出来。
- 它是复制（`cp -a`），旧目录原样留着。目标已经存在时，在复制任何东西之前就拒绝。
- `--member <id>=<目录>` 给队员一个以后存放用的 id（`a-z 0-9 _ -`）；它的 `identity.json` 里的名字取自这个队员 `config.json` 里的 bot 名字。每个队员保留自己的记忆、设置和 `squad-id`。
- `aiplayer.json` 里写入 `maxBots: 7` 和面板的地址、端口（来自 `--panel-host`/`--panel-port`，没给就取队长的 `config.json`），其他键都保留；写之前先在旁边存一份副本。旧的单元是用环境变量设端口的话，要把端口传进来。
- `--resume` 会写 `squad-state.json`，让队长和队员随服务器一起启动。不加的话，队长等有玩家进服时启动，队员等被叫来时启动。
- 面板口令还是队长原来的。复制过来的整合包资料算手动放的，不会被下载的替换。

顺序：停掉旧的大脑并禁用它们的单元，停游戏，`--apply`，装上发布的 jar，启动游戏，然后在控制台执行 `aiplayer brain status`。回退：停游戏，换回旧 jar 和存下来的 `aiplayer.json`，把 `$SERVER/aiplayer` 挪走，启动游戏和旧的单元。

## 四、第一次上线

和 [INSTALL.md](INSTALL.md) 一样：在控制台执行 `aiplayer panel` 拿口令，然后在面板里给两条线各选一个模型，起名字、填主人，点“上线”。

1. 想让 bot 直接出现在你身边：你在游戏里执行 `/aiplayer spawn 名字`（需要管理员权限）。
2. 给它工具：把匠魂镐、铲、斧扔到它脚边。
3. 基地在已认领的区块里的话，你执行 `/team status 名字 ally` 把它设成盟友。没设的话它在领地里挖、放、开箱子都会被拒绝，并如实告诉你“被拒绝”。
4. 皮肤：在面板上设（“设置 → 玩家”的“皮肤”一栏）。不然用 PierceSkinRestorer：配置了 `newBotCommands` 的话自动设好，否则控制台或管理员执行 `skin 名字 set 某个正版用户名`。两样用一样（见 brain/README.md）。

## 五、随大脑一起运行的东西

**产线计算器在 jar 里面。** 打包后的大脑带着 `brain/vendor/gtnh-planner/` 的运行文件、机器目录及许可（`scripts/dist.ts` 列出它们，并检查源码没有用到被留下的文件）；不需要另装JDK25、客户端，也没有为它额外下载的步骤。所需资产和hash以 `vendor/gtnh-planner/provenance.json` 为准。大脑退出会取消并回收计算worker，未完成的安全分析会保存失败记录；方案放在小队共用目录的 `production-plans/`，换回旧 jar 时不会自动删除。

本地配方只在启动时加载。替换packdata后必须重启脑（`aiplayer brain restart`）；规划器发现文件身份变了会报 `PACKDATA_RELOAD_REQUIRED`，不能只重新describe就把旧索引认证成新资料。计算模型的固定版本与本服实际机器仍是两层，结果不能代替现场验收。

**第一人称看图（`view_area {view:"eyes"}`）是可选运行能力。** 服务器机器需要Chrome/Chromium及整合包资料里的材质（`images.sqlite`，或导出资料的 `textures/atlas.{json,png}`）；不需要Minecraft客户端或主人开着网页。可在游戏服务器的环境里用 `AIPLAYER_VIEW_CHROME=/path/to/chrome` 指定程序，大脑会继承；否则探测常见安装位置。缺依赖不影响大脑启动和其他工具，只有该模式报不可用；不会自动安装软件。

渲染器首次请求才启动，使用独立临时profile、匿名CDP管道和仅loopback的静态资源服务，不连接用户浏览器。后续复用，退出时统一关闭并清理；取消、超时、启动或进程异常后允许下次重建。默认整个看图请求45秒：本机实测冷启动约11–26秒，另需容纳身体查询。可在游戏服务器的环境中用 `AIPLAYER_VIEW_TIMEOUT_MS` 调整（正整数毫秒；受Node计时器上限2147483647约束）。同一渲染器同时只处理一张，忙时明确返回。

这里是方块级现场重建：JPEG与简图PNG一起保存在数据目录的pictures里，并按媒体类型展示。复杂机器/管线/门可能形状近似，缺材质以品红提示；不把图当作精确接线或间隙依据。原有示意图模式无需Chrome，继续可用。

## 六、测试实例

`tools/testserver` 在 `testserver/` 里维护一个完整的 GTNH 测试实例，有自己的端口和全新的世界。它的 setup 从 `AIPLAYER_SOURCE_INSTANCE` 复制整合包，但不复制世界、bridge 口令和整个 `aiplayer/` 目录，所以正式服的 key、记忆和面板口令绝不会被复制过来。它把测试实例自己的 `bridgePort`（25591）和 `panelPort`（28775；`AIPLAYER_TEST_PANEL_PORT`）写进它的 `aiplayer.json`。

测试服运行哪个大脑，由 jar 和 mod 的两个 JVM 属性决定；这两个属性**只用于开发**（mod 会在日志里醒目地说明）。通过 `AIPLAYER_TEST_JVM_ARGS` 传入：

| | 测试服运行 |
|---|---|
| 带 `-PbrainDist` 编译的 jar，不加属性 | jar 里面的大脑，和发布版一样 |
| `-Daiplayer.dev.brainDir=<目录>` | 那个工作区或副本里的大脑，不做校验，走同一个监管流程（口令走标准输入、重启、小队）。`tools/brain build` 按某个提交在 `.run/brain` 里做出这样一个副本；每次新 build 以后执行 `tools/testserver rcon aiplayer brain restart` |
| `-Daiplayer.dev.noBrains=true` | 完全不启动大脑。用于拿口令文件单独运行的大脑：`tools/brain deploy`（一个 systemd 用户单元，面板在 28776）或在 `brain/` 下执行 `pnpm dev:testserver` |
| 不带 `-PbrainDist` 编译的 jar，不加属性 | 也没有大脑；日志里会说这个构建没带 |

单独运行的大脑以工具的身份连接：和以前一样能用，但 `summon` 和 `roster` 需要由 mod 启动的大脑。

## 卸载

停服，删掉实例和 `overrides` 里的 `aiplayer.jar`，去掉 `extras.json` 和 `migration-policy.json` 里对应的条目，启动。
它的玩家存档、白名单条目和 `World/aiplayer/` 留在世界里，不影响游戏；`$SERVER/aiplayer/` 和 `config/aiplayer/` 也留在磁盘上。想清干净可以手动删。
