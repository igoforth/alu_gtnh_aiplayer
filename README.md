# Alu AI Player

An AI player for GTNH 2.9.0 (Minecraft 1.7.10) servers. It is a real player entity that follows survival rules: it walks, mines, builds houses, opens chests and uses GT machines, and a large language model decides what it does. It keeps working while you are offline.

*中文版：[README.zh-CN.md](README.zh-CN.md). Install guide: [docs/INSTALL.en.md](docs/INSTALL.en.md). Development notes: [CLAUDE.md](CLAUDE.md).*

![The panel's chat page with a squad of three bots in the side bar: what was said on the left, what was done on the right](docs/img/panel-chat.png)

## It has two parts

- **Body** `mod/`: a Forge mod installed only on the server. Clients install nothing.
- **Brain** `brain/`: a Node program that the mod carries inside its jar and runs as a process of its own. It listens to in-game chat, calls the model to make decisions, and then directs the body. It comes with a web panel for configuring models and seeing what it is thinking and doing.

The brain runs two lines: the **talk line** talks to people and looks things up, and the **work line** operates the body. That is why it can answer you while it works.

## What it can do

- Walk, follow people, teleport home; on the way it opens doors and rides elevators, and when it can't reach something it builds itself a step up
- Level ground, dig, and build houses from Schematica schematics, fetching the materials from storage itself
- Put items into and take them out of chests, drawers and AE2 ME terminals, with exact counts
- Look up items, recipes and the quest book (in Chinese, as complete as NEI), craft by hand, and process items in GT single-block machines and multiblocks
- Put on a helicopter backpack and fly, pressing the keys that mods add
- Plan production lines: recipes, machine counts, power use, material flow
- Remember what you teach it; when you say "stop" (“停”), it stops immediately

For what it can't do and what hasn't been verified yet, see [the install guide](docs/INSTALL.en.md#what-to-know-once-its-installed).

## Status

Experimental project. It has been running continuously on one GTNH 2.9.0 server (since November 2026). Other GTNH versions have not been tried.

## How to install

See [docs/INSTALL.en.md](docs/INSTALL.en.md). One file: download `aiplayer-<version>.jar` from [Releases](https://github.com/igoforth/alu_gtnh_aiplayer/releases), put it in the server's `mods/` and restart. The mod fetches its own Node 24 and starts the brain; you open the panel, fill in the model, and bring it online.

You can also hand this repository's link to a coding agent such as Codex and have it walk you through the install guide.

## Driving the body with your own program

The body takes commands through a local TCP interface (the Bridge), which is also how the brain uses it. To control the body with your own program or agent, see [docs/PROTOCOL.en.md](docs/PROTOCOL.en.md). `tools/bridge.py` is a minimal client that uses only the Python standard library.

## Contributing

The rules for building, testing and opening PRs are in [CLAUDE.md](CLAUDE.md). Design docs: [overall architecture](docs/ARCHITECTURE.en.md), [the two lines](docs/TALK_WORK.en.md), [brain spec](docs/BRAIN_SPEC.en.md), [communication protocol](docs/PROTOCOL.en.md), [packdata](docs/PACKDATA.en.md), [how we release and deploy it](docs/DEPLOY.en.md).

## Who made it, and whose work it uses

The code, tests and docs were developed with AI assistance. The ideas, direction and in-game testing come from oyaxira.

Production line planning directly reuses the calculation code from [GTNH Factory Flow](https://github.com/jackwrichards/gtnh-factory-flow), the machine catalog and reference data from [GTNH Planner](https://github.com/jackwrichards/gtnh-planner-mod), and the [HiGHS](https://github.com/lovasoa/highs-js) solver. All are MIT-licensed; the original texts and pinned versions are in [brain/vendor/gtnh-planner/](brain/vendor/gtnh-planner/). The build scaffolding for `mod/` comes from the GTNH mod template. See [NOTICE](NOTICE) for details.

## License

MIT, see [LICENSE](LICENSE). The repository does not distribute the modpack, the game itself, or any data exported from the client.
