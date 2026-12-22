# alu_gtnh_aiplayer

Development notes for the GTNH 2.9.0 (Minecraft 1.7.10) AI player. This covers only what isn't obvious from the code but must be known before making changes. For user install steps, see [docs/INSTALL.en.md](docs/INSTALL.en.md).

## Structure

The body and the brain are two separately deployed programs that communicate only through the Bridge: `127.0.0.1:25590`, newline-delimited JSON, where the first request is a `hello` carrying the token. The protocol spec is in [docs/PROTOCOL.en.md](docs/PROTOCOL.en.md).

**`mod/`: the body**. A server-side Forge mod in Java, based on the GTNH mod template. Packages are under `alu.aiplayer`:

| Package | Contents |
|---|---|
| `bridge/` | The Bridge server and registration of every RPC method (`BridgeApi`) |
| `bot/` | The fake player entity, network connection, movement and key presses |
| `task/` | Long-running actions (walk, dig, haul, process, build, etc.), executed from a queue that is stored in the world save |
| `act/` | Concrete action implementations: opening GUIs, storing/retrieving, digging, placing, machines, ME networks |
| `nav/` | Pathfinding |
| `world/` | Read-only queries: blocks, containers, inventory, quest book, schematics |
| `export/` | Loaded only in the client; exports packdata from NEI |

**`brain/`: the brain**. Node 24 runs the TypeScript directly; the only build step is the web panel's static export (`pnpm build:panel`). pnpm manages its dependencies (Node pinned in `brain/.tool-versions`); `brain/` is a pnpm workspace whose second package is the panel.

| Directory | Contents |
|---|---|
| `src/agent/` | The loops for the talk line, work line and helpers, prompts, history compaction, and handoff between the two lines |
| `src/tools/` | Tools given to the model. `index.ts` defines which ones each line gets (`TALK_TOOLS`, `WORK_TOOLS`, `HELPER_TOOLS`), plus library functions that can only be called from programs |
| `src/bridge/` | Bridge client and protocol types, no policy |
| `src/llm/` | Model interface adapters (OpenAI- and Anthropic-compatible HTTP, and Claude Code on the Claude subscription via the Agent SDK) and retries |
| `src/store/` | The various kinds of state in the data directory: config, memory, history, todo list, logs |
| `src/packdata/` | Reading packdata: items, recipes, quest book, guide, textures |
| `src/planner/` | Production line planning, wrapping the pinned upstream code in `vendor/gtnh-planner/` |
| `src/panel/` | The web panel's HTTP API, and serving its pages with their CSP (`static.ts`) |
| `panel/` | The web panel: a Next.js app (`@aiplayer/panel`) exported to static files in `panel/out`, which the brain serves; there is no Next server. Design in [docs/PANEL_NEXT.en.md](docs/PANEL_NEXT.en.md) |
| `src/script/` | The sandbox that runs programs the model writes |
| `manuals/` | The manuals Alu (小阿露) reads in-game. They determine how she does things, so they are product behavior, not developer docs |
| `test/` | Vitest tests (`*.test.ts`, assertions with `node:assert/strict`), with a mock body and a mock model; `live-*.ts` and `mock-*.ts` are scripts run with `node` |

`tools/` holds the maintainer's development, test-server and deployment scripts for Linux + systemd. Local paths and ports go in `tools/local.env`, which is not committed.

## Rules

- **The protocol only grows; it does not change.** When you remove a field, or change the meaning of an existing field or method, bump both `protocol` in the `BridgeServer` handshake and `PROTOCOL_VERSION` in `brain/src/bridge/protocol.ts`, and spell out what happens when old and new bodies and brains run together. The two sides are deployed separately, so the production server will run mixed versions for a while.
- **Follow survival rules.** Whatever the body does to the world is something a player can do: walk over, click a GUI, press a key. It does not modify the world directly and does not bypass permissions or land claims. What changes nothing in the world is not held to a player's limits: it sees more than a player does, and bots whisper to each other without a client's line length or chat pace.
- **Tools provide facts and actions; the model decides the approach.** Do not pick the method for the model, and do not add scenario-specific automation special cases. Tool results report what actually happened: how much was done, why the rest wasn't, and say plainly when data is incomplete instead of passing off zero or an estimate as an exact number.
- **Dependencies earn their place.** The brain takes a runtime dependency when it replaces code we would otherwise maintain ourselves or reaches something we cannot reach without it (the Agent SDK for Claude Code). The mod jar does not bundle third-party code; other mods it uses are referenced only at compile time (`compileOnly`) or accessed through reflection, and it must degrade quietly when they are missing or a different version.
- **Body queries run on the server main thread.** The Bridge leaves requests only a limited budget each tick, and a single slow query drops TPS directly. Large scans must support paging and limits; don't repeat the same traversal or reflective lookup within one query.
- **When you change a tool's behavior, update the matching description in `brain/manuals/`.**
- **Live tests touch only isolated instances.** `tools/live-*.py`, `brain/test/live-*.ts` and `tools/testserver` perform real actions in the game and must never point at the production server. Mock services must not use ports 25590, 25591, 10086, 10186, 25575, 25576 (`brain/test/ports.ts`).
- **Docs come in pairs.** `X.md` is the Chinese text shared with upstream, `X.en.md` its English version. The root README is the exception: `README.md` is English and `README.zh-CN.md` Chinese. A change to one goes into the other in the same commit. The model-facing text comes in pairs too: `brain/manuals/<name>.md` and `<name>.en.md`, and `brain/prompts/zho/` and `brain/prompts/eng/`; change both languages together.
- **Text goes through the catalogs.** Source text is English, and the English sentence is the key: `_('Task {{id}} finished', { id })` for a literal key, `t(key)` for a key held in a variable, `N_('…')` to mark a string that is translated where it is shown. Chinese lives in `brain/locales/zho/<domain>/*.po`, merged with `pnpm translations:add zho <domain> <map.json> --part <name>`; never hand-edit .po syntax. Domains: `panel` (the viewer's language, `panel/src/` and the 3D viewer), `server` (the request's language), `agent` (the bot's language, `bot.language`, for everything the model reads or says). In every domain, call `_()` only when the text is used, never at module load (in the panel the catalog is not loaded yet, and `translations:check` reports it); the panel's components take `_` and `t` from `useTranslation()`. Placeholders are `{{name}}`; Chinese punctuation and joins (`、`, `：`) belong inside translations; English plurals are two keys chosen in code. Console logs are plain English, outside the catalogs. The test suites run in English (`test/setup.ts`) and assert the English text; the ones whose subject is the Chinese output, catalogs or prompts set `zho` explicitly, and two end-to-end scenarios run a whole brain in Chinese. Comments, identifiers, test names and console output are English too; Chinese stays in the source only as data that is matched or shown as it is (old log lines, packdata names, CJK punctuation).
- **Never print or commit** `config/aiplayer/bridge-token.txt` or `brain/data/` (they contain API keys, the panel password and memory).

## Checks

```bash
cd brain && pnpm install                    # once and after dependency changes: runtime deps plus TypeScript, Vitest, Biome
cd brain && pnpm test                       # Vitest, all unit tests (the brain's and the panel's); a few are skipped when real packdata or Chrome is missing
cd brain && pnpm typecheck                  # tsc --noEmit, the brain and the panel
cd brain && pnpm build:panel                # next build → panel/out, the static export the brain serves
cd brain && pnpm dist                       # after build:panel: dist/brain.zip + manifest.json, the brain packed to run with nothing but Node (no Agent SDK; addons.json pins it)
cd brain && pnpm translations:check         # every key translated, none called at module load
cd brain && pnpm lint                       # Biome lint; the formatter is off so the code keeps upstream's hand formatting, except in panel/ (pnpm check:fix formats it)
cd brain && pnpm translations:collect       # regenerate locales/*.pot after changing any _() / N_() text
cd brain && pnpm translations:check         # templates current, every key translated, placeholders match, parts agree
cd mod && ./gradlew build                   # JDK 25; output in mod/build/libs/. Without -PbrainDist the jar carries no brain and says so when the server starts
cd mod && ./gradlew build -PbrainDist=../brain/dist   # the jar with the packed brain inside (assets/aiplayer/brain.zip + runtime.json); what CI builds
```

A jar equal to a release, built locally (the release workflow does the same with the tag as the version). The brain must carry the mod's version, which Gradle derives from git, so commit first:

```bash
V=$(tools/gradle -q properties --property version | sed -n 's/^version: //p')
(cd brain && pnpm install --frozen-lockfile && pnpm build:panel && node scripts/dist.ts --version "$V")
tools/gradle build -PbrainDist=../brain/dist -Prelease   # fails without the brain or when its version is not $V; output mod/build/libs/aiplayer-$V.jar
```

If you change in-game behavior (pathfinding, GUIs, storing/retrieving, machines, inventory counting), test it in-game on an isolated test instance and put where you tested and the before/after results in the PR. Passing only the mock tests does not count as verified.

## The maintainer's test environment

```bash
tools/gradle build                 # build the mod with JDK 25
tools/testserver setup             # read-only copy of AIPLAYER_SOURCE_INSTANCE into a test instance: fresh world, game 10186, RCON 25576, Bridge 25591
tools/testserver install|start|stop|rcon <command>
tools/brain deploy                 # copy brain/ at the current commit to .run/brain and run it as a systemd user service against the test server; also start/stop/status/log
tools/bridge.py call <method> '<json>' | listen
tools/client setup && tools/export-packdata   # your own client copy, exporting packdata from NEI
```

Set `AIPLAYER_SOURCE_INSTANCE` and `AIPLAYER_CLIENT_PACK` in `tools/local.env`. When another git worktree needs its own test server at the same time, set `AIPLAYER_TEST_GAME_PORT`, `AIPLAYER_TEST_RCON_PORT`, `AIPLAYER_TEST_BRIDGE_PORT`, `AIPLAYER_TEST_UNIT`, `AIPLAYER_BRAIN_UNIT`, `AIPLAYER_BRAIN_PANEL_PORT` and `AIPLAYER_BRAIN_PACKDATA` separately in that worktree's own `local.env`.

## Opening a PR

One PR does one thing. Describe the symptom, the cause, what you changed, how you verified it (where you ran it, the before/after results), and which parts are unverified. The maintainer reviews read-only by default and does not run third-party code on their own machine, so please attach in-game evidence to the PR.

## References

| Doc | Contents |
|---|---|
| [docs/PROTOCOL.en.md](docs/PROTOCOL.en.md) | Every Bridge method, event and error code |
| [docs/ARCHITECTURE.en.md](docs/ARCHITECTURE.en.md) | Overall design |
| [docs/BRAIN_SPEC.en.md](docs/BRAIN_SPEC.en.md) | Behavior spec for the brain |
| [docs/TALK_WORK.en.md](docs/TALK_WORK.en.md) | How the talk line and the work line divide the work |
| [docs/SQUAD.en.md](docs/SQUAD.en.md) | Several bots with a leader: jobs, reports, claims, what they share |
| [brain/README.en.md](brain/README.en.md) | How the brain runs, env vars, data directory, code layout, known limitations |
| [docs/PACKDATA.en.md](docs/PACKDATA.en.md) | Packdata format and how to export it |
| [docs/SCRIPTS.en.md](docs/SCRIPTS.en.md) | The sandbox that programs written by the model run in |
| [docs/DEPLOY.en.md](docs/DEPLOY.en.md) | How we deploy our own production server |
| `docs/QA_*.md` | In-game test records and verified scope for each feature |
