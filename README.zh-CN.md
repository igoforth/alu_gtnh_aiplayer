# Alu AI Player

GTNH 2.9.0（Minecraft 1.7.10）服务器里的 AI 玩家。它是一个真的玩家实体，按生存规则走路、挖矿、盖房、开箱子、用 GT 机器，做什么由大模型决定。你不在线，它也能接着干活。

*An AI player for GT New Horizons 2.9.0 servers, driven by an LLM. English: [README.md](README.md) — every doc has an English version beside it as `*.en.md`. Development notes: [CLAUDE.md](CLAUDE.md).*

![面板的对话页，侧栏里是三个 bot 的小队：左边是说了什么，右边是干了什么](docs/img/panel-chat.zh.png)

## 它由两部分组成

- **身体** `mod/`：装在服务器上的 Forge mod，客户端什么都不用装（想从游戏里用 `/aipanel` 打开面板的玩家才需要装）。
- **大脑** `brain/`：一个 Node 程序，装在 mod 的 jar 里面。mod 下载固定版本的 Node 24，把大脑作为独立的进程启动，它意外结束时再把它启动起来。大脑听游戏里的聊天，调大模型做决定，再指挥身体。自带网页面板，用来配模型、看它在想什么、在做什么。

大脑分两条线：**对话线**跟人说话，**干活线**操作身体。所以它干着活也能回你的话。要查、要算的事（配方、任务、扫描周围），两条线都可以派一个子思维去办，再拿回答案。

模型由你提供：OpenAI 兼容接口、Anthropic 兼容接口，通过 Claude Code 用 Claude 订阅，通过 OpenAI 的 Sign in with ChatGPT 用你的 ChatGPT 套餐，或者通过 Google 的 Antigravity CLI 用 Google AI 套餐。bot 说中文或英文。

一个 bot 是**队长**。它最多还能叫来 6 个，组成**小队**：每个有自己的名字、记忆和分工，彼此像玩家一样用私聊交流，队长的面板能看到所有 bot。见 [docs/SQUAD.md](docs/SQUAD.md)。

## 它会做什么

- 走路、跟人、传送回家，路上会开门、坐电梯，够不着会垫脚
- 平地、挖、照 Schematica 图纸盖房，材料自己去仓库取
- 往箱子、抽屉、AE2 的 ME 终端里存取东西，数量精确
- 查物品、配方、任务书和指南（和 NEI 一样全，整合包资料由大脑自己下载），手工合成，用 GT 单方块和多方块机器加工
- 读单个物品堆带的数据：工具的属性、附魔的名字、数据棒里存了什么
- 穿上直升机背包飞，按 mod 加的键
- 算产线：配方、机器台数、耗电、物料流量。存好的方案可以分享到聊天里，装了客户端 mod GTNH Planner 的玩家能在自己的 planner 里打开
- 把一个地点作为地图路径点分享出去，认领并常加载它所站的 ServerUtilities 区块
- 定提醒、盯一个条件，等到了再动手
- 记住你教的事；你说“停”，它马上停
- 工具出了什么问题，它记进意见簿，整个小队共用一本，你在面板上看

做不到和还没验证的事，见 [安装说明](docs/INSTALL.md#装好以后要知道的事)。

## 现状

实验项目。在一台 GTNH 2.9.0 服务器上连续运行（2026 年 11 月起）。别的 GTNH 版本没试过；整合包资料有 2.9.0 到 2.9.3 的。

## 怎么装

看 [docs/INSTALL.md](docs/INSTALL.md)。只有一个文件：从 [Releases](https://github.com/igoforth/alu_gtnh_aiplayer/releases) 下载 `aiplayer-<版本>.jar`，放进服务器的 `mods/`，重启。mod 会自己下载 Node 24 并启动大脑，大脑再下载整合包资料；你打开面板，填好模型，让它上线。更新就是换掉 jar 再重启。

服务器所在的机器要是 Linux（x64 或 arm64，glibc）、Windows 或 macOS，每个 bot 大约要 350 MB 空闲内存，并且能通过 HTTPS 访问 nodejs.org 和 github.com。走代理和不联网的装法，安装说明里也有。

也可以把这个仓库的链接交给 Codex 这类编程 agent，让它照着安装说明带你装。

## 从源码编译

需要 JDK 25 和带 pnpm 的 Node 24。先打包大脑，再把它编进 jar：

```bash
cd brain && pnpm install --frozen-lockfile && pnpm build:panel && pnpm dist
cd ../mod && ./gradlew build -PbrainDist=../brain/dist      # output in mod/build/libs/
```

详见 [安装说明](docs/INSTALL.md#从源码编译)。

## 用自己的程序驱动身体

身体通过本机的一个 TCP 接口（Bridge）接收指令，大脑也是这样用它的。想用自己的程序或 agent 控制身体，看 [docs/PROTOCOL.md](docs/PROTOCOL.md)。`tools/bridge.py` 是一个只用 Python 标准库的最小客户端。

## 参与开发

编译、测试和提 PR 的规矩在 [CLAUDE.md](CLAUDE.md)。设计文档：[整体架构](docs/ARCHITECTURE.md)、[两条线](docs/TALK_WORK.md)、[小队](docs/SQUAD.md)、[大脑规格](docs/BRAIN_SPEC.md)、[大脑怎么运行](brain/README.md)、[通信协议](docs/PROTOCOL.md)、[本地资料](docs/PACKDATA.md)、[模型写的程序所在的沙箱](docs/SCRIPTS.md)、[我们怎么发布和部署](docs/DEPLOY.md)。

## 谁做的、用了谁的

代码、测试和文档由 AI 辅助开发。想法、方向和游戏里的实测来自 oyaxira。

产线计算直接复用了 [GTNH Factory Flow](https://github.com/jackwrichards/gtnh-factory-flow) 的计算实现，用了 [GTNH Planner](https://github.com/jackwrichards/gtnh-planner-mod) 的机器目录和对照数据，求解器是 [HiGHS](https://github.com/lovasoa/highs-js)。它们都是 MIT 许可，原文和固定版本在 [brain/vendor/gtnh-planner/](brain/vendor/gtnh-planner/)。`mod/` 的构建脚手架来自 GTNH 的 mod 模板。详见 [NOTICE](NOTICE)。

## 许可

MIT，见 [LICENSE](LICENSE)。仓库不分发整合包、游戏本体，也不分发从客户端导出的资料。
