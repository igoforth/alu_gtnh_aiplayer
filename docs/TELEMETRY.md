# 遥测

自愿开启。大脑知道收集端在哪里之后，会把它本来就替主人记着的东西也发一份过去：意见簿，和 bot 自己写的程序。这样很多 bot 身上出的问题才找得到、修得了。没有 `telemetry.json` 就什么都不发，发行版里也不带这个文件。

两个程序：发送的一边在大脑里（`brain/src/telemetry/`），收集端是单独的服务（`telemetry/`，连同 `deploy/telemetry/compose.yaml`）。

## 开启

在小队共用的文件夹里放一个 `telemetry.json`（`<server>/aiplayer/shared/`；不在小队里的 bot 放在自己的数据目录）：

```json
{ "endpoint": "https://collector.example", "token": "…" }
```

令牌由收集端的管理者发（下面的 `register`），代表一个安装，也就是一个服务器上的 bot。文件一变每个大脑都会重读，所以删掉它就停止发送，不用重启。开启之前记下的东西也会发，大脑还留着多久的就发多久的。

## 发什么

每条记录的信封都一样，是一个 JSON 对象：

| 字段 | 内容 |
|---|---|
| `schema` | `1` |
| `id` | 8 到 64 个 `A-Z a-z 0-9 _ -` 字符。同一件事的 id 总是一样，所以发两次只存一次 |
| `kind` | body 是什么，见下 |
| `time` | 发生的时间，1970 年以来的毫秒数 |
| `bot` | bot 的名字 |
| `version` | `{brain, mod?}` |
| `body` | 一个对象，按 kind 而定 |

记录里没有安装：收集端从令牌得知。

| kind | 每条记录是 | body |
|---|---|---|
| `feedback` | 意见簿（`feedback.jsonl`）的一行 | 原样的那一行：新条目是 `{t: "report", id, report}`，带着当时的上下文（唤醒这一轮的原话、最近的工具调用和结果）；另有 `{t: "again", id, time}`、`{t: "status", id, time, status}`。小队里由队长的大脑发 |
| `program` | bot 写的程序（`run_program`、例程）跑完的一次 | `run`、`type`（`program` 或 `routine`）、`name`、`code`（源码）、`status`、`ending`（截到 2,000 字符）、`endedAt`、`calls`、`tasks`、`errors`、`value`（返回的东西，截到 4,000 字符）、`tools`（每个工具的 `calls`、`errors`、`ms`）、`steps`（按顺序的前 400 次调用：`tool`、`ok`、`ms`、`task?`）、`failures`（前 20 次失败的调用：`n`、`tool`、`input`、`text`）、`logs`（它自己打的前 40 行日志）。成功的调用返回了什么不发。文件没有结尾、又一天没动过的一次运行，以 `cut_off` 状态发出 |

意见簿条目的上下文里可能有玩家对 bot 说的话，程序的源码里可能有坐标和名字。发给不是你自己运行的收集端，这些也一起发过去了。

## 怎么发

`POST <endpoint>/v1/records`，`Authorization: Bearer <token>`，正文是按行分隔的 JSON（一行一条记录），可以带 `Content-Encoding: gzip`。上限：一批 2,000 条、发送时 8 MB、解压后 32 MB，一条记录 1 MB。

| 回答 | 意思 | 大脑怎么做 |
|---|---|---|
| 200 `{accepted, duplicate, rejected: [{id, reason}]}` | 收下了。被拒的记录没收，以后也不会收 | 接着发这一批之后的 |
| 400、413 | 这一批读不了，或者太大 | 发小一点的一批；单独一条还这样被拒的就略过 |
| 401 | 令牌不认识，或者这个安装被停用了 | 过后再试 |
| 别的，或者没有回答 | | 过后再试 |

“过后”从一分钟起，每次翻倍，最多一小时。大脑每分钟发一次，一批最多 100 条，每个来源一次最多五批；收集端回答 200 之后来源才往前走，所以收集端停了也不丢东西：磁盘上的文件就是队列（bot 数据目录里的 `telemetry-state.json` 记着收集端已经有到哪里）。

## 收集端

Node 24 和 Postgres。`telemetry/src/main.ts` 先执行 `telemetry/db/migrations/` 里的迁移再监听；它自己不存状态。设置：`DATABASE_URL`（必须）、`TELEMETRY_HOST`（127.0.0.1）、`TELEMETRY_PORT`（28780）。`GET /healthz` 说明 Postgres 是否有回应。

**收什么。** 每条记录先过一遍严格的模式才会存下来（`telemetry/src/schemas.ts`，zod）：只收上面列出的 kind；信封里和 body 的每个对象里，出现没有列名的字段就拒收这条记录；每个字符串和列表都有最大长度；工具名和 id 要符合格式；状态这类值只能是固定的几个之一。被拒的记录只回答错在哪里（`body.steps[0].tool: …`），不回答它里面的内容。这些上限按大脑实际写的来定，留出了它截断文字时加的那句注记的余量；大脑要发新字段或新 kind，得先有认识它的收集端。

两张表：`installs`（id、令牌的 SHA-256、标签、最后一次发送的时间、是否停用）和 `events`（信封的字段各一列，`body` 是 `jsonb`），按记录自己时间的月份分区，主键是 `(install, id, time)`。

```bash
cd telemetry && pnpm install
pnpm test                                               # HTTP 一侧，存储在内存里
TELEMETRY_TEST_DATABASE_URL=postgres://… pnpm test      # 也测真的 Postgres 上的存储；会先删掉那个库里收集端的表
DATABASE_URL=postgres://… node src/cli.ts register <label> [endpoint]   # 新安装：打印它的 telemetry.json，令牌只有这一份
DATABASE_URL=postgres://… node src/cli.ts installs      # 登记了谁，各自最后一次发送的时间
DATABASE_URL=postgres://… node src/cli.ts disable <install> [--erase]   # 不再收一个安装的记录；--erase 连它发过的也删掉
DATABASE_URL=postgres://… node src/cli.ts counts        # 各 kind 存了多少条
```

`deploy/telemetry/compose.yaml` 把它放在容器里，挨着主机上的 Postgres，只监听 127.0.0.1；公开的地址由前面的反向代理或隧道给。

## 还没有的

寻路、工具出错、任务结果、每轮统计这些 kind；发哪些 kind、每种发多少的设置；对名字和玩家说的话的清洗；面板上的页面；每个安装的配额。
