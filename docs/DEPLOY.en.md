# Releasing, and deploying to the production server

*English translation of [DEPLOY.md](DEPLOY.md). The Chinese original is authoritative when they differ.*

A release is one file, `aiplayer-<version>.jar`: the mod with the brain of the same version inside. Deploying it is replacing that jar in the server's `mods/` and restarting the game server. **Every update stops the game once** (about a minute; anyone online is disconnected), also one that changes only the brain: the two are no longer deployed separately.

Below, `$SERVER` is the server directory (the one containing `mods/` and `config/`). For what an admin does on a new server, see [INSTALL.en.md](INSTALL.en.md); this page is how we do it ourselves.

## 1. How a release is made

Pushing a tag `v*` is the release:

```bash
git tag v0.2.0 && git push origin v0.2.0
```

`.github/workflows/release.yml` then calls the CI workflow (`ci.yml`) with the tag as the version, and attaches what it built to a GitHub release:

1. **Brain job**: `pnpm install --frozen-lockfile`, `typecheck`, `check`, `translations:check`, `build:panel`, then `node scripts/dist.ts --version <tag>` packs the brain into `brain/dist/brain.zip` with `manifest.json`, and the whole test suite runs against that archive (`AIPLAYER_DIST=dist`: `test/dist.test.ts` unpacks it and starts a brain from it).
2. **Mod job**: `./gradlew build -PbrainDist=../brain/dist -Prelease` with `VERSION=<tag>`. The jar gets the archive as `assets/aiplayer/brain.zip`, and `assets/aiplayer/runtime.json` with the hash of the archive, of every file in it, and of the Node build for each platform. `-Prelease` fails the build when the brain is missing or does not carry the mod's version.
3. **Publish**: `aiplayer-<tag>.jar` and `aiplayer-<tag>.jar.sha256` on the release, with generated notes.

What a release pins, and how the pins are renewed before tagging:

| Pinned | In | Renew with |
|---|---|---|
| The Node build for each platform (archive and binary, SHA-256) | `mod/node-runtime.json`, from the version in `brain/.tool-versions` | `tools/pin-node` (`--check` compares the two) |
| The pack data for each GTNH version (SHA-256) | `brain/almanac-data.json` | `tools/pin-almanac` (`--check`, `--verify`) |
| The Agent SDK's packages (SHA-512) | `addons.json` in the packed brain, written by `pnpm dist` from `brain/pnpm-lock.yaml` | Updating the dependency |

The Agent SDK is not in the jar: its licence does not allow passing it on, so a brain fetches it on the host the first time a Claude Code model is used. The licence notices of what the jar does carry are in the packed brain's `THIRD-PARTY-NOTICES` (see [NOTICE](../NOTICE)).

**The same jar, built locally** (for a fix that cannot wait for a tag, or to check a release before tagging). The brain must carry the mod's version, which Gradle derives from git, so commit first:

```bash
V=$(tools/gradle -q properties --property version | sed -n 's/^version: //p')
(cd brain && pnpm install --frozen-lockfile && pnpm build:panel && node scripts/dist.ts --version "$V")
tools/gradle build -PbrainDist=../brain/dist -Prelease    # mod/build/libs/aiplayer-$V.jar
```

## 2. Updating the production server

```bash
# the release's two files, checked against each other
gh release download v0.2.0 --pattern 'aiplayer-*'
sha256sum -c aiplayer-v0.2.0.jar.sha256

# stop the server, replace the jar (one aiplayer*.jar only), start
rm "$SERVER"/mods/aiplayer*.jar
cp aiplayer-v0.2.0.jar "$SERVER/mods/aiplayer.jar"
```

After the start the log shows `Bridge listening on 127.0.0.1:25590`, then `Unpacked the brain …` for a new version, and `AI player panel: http://…` once the leader's brain is connected. The leader's brain starts with the server when it was running before the stop, and so do the squad members that were; nobody has to join. Tasks the bots had not finished continue.

- **Going back** is the same with the previous jar: the brain goes back with it. Data under `$SERVER/aiplayer/` is not rolled back.
- **A brain that misbehaves** can be restarted without the game: `aiplayer brain restart [id]` at the console or over RCON. That starts the same brain again; a changed brain needs a new jar.
- **Proxy**: `brainProxy` in `aiplayer.json`, or `HTTPS_PROXY` with `NODE_USE_ENV_PROXY=1` in the game server's own environment, which the brains inherit.
- **GTNH upgrades**: run through it on a test instance first (re-run `tools/testserver setup` against the new version), confirm the bot can go online, walk and dig, then upgrade the production server. The mod reads the internals of mods such as GregTech and ModularUI through reflection, so a version change may need matching changes.

What is on the server:

| | |
|---|---|
| `$SERVER/mods/aiplayer.jar` | The release |
| `$SERVER/config/aiplayer/aiplayer.json` | The mod's settings: ports, `panelHost`/`panelPort`, `maxBots`, `maxSubordinates`, `brainProxy`, `nodeMirror`, allowed commands, lists of natural blocks and filler blocks, whether a bot is invulnerable by default, whether it sprints on straight level stretches (`sprint`), `newBotCommands`. To give every bot the same skin, write `"newBotCommands": ["skin {name} set 某个正版用户名"]` in it (the last part is a placeholder for "some premium username"); after a restart this applies to newly created bots |
| `$SERVER/config/aiplayer/schematics/` | The schematics directory. Just put `.schematic` files in it; no restart needed |
| `$SERVER/config/aiplayer/bridge-token.txt` | The token for tools that connect to the body (`tools/bridge.py`), readable only by its owner. The brains do not use it: each gets a token of its own from the mod when it is started |
| `$SERVER/aiplayer/bots/leader/`, `bots/<id>/` | Each bot's data: config (including API keys and the panel password), memory, history, logs. **The production server and a test server never share it** |
| `$SERVER/aiplayer/shared/` | What the squad shares, `production-plans/` and the ChatGPT sign-in (`chatgpt/`, with its tokens) among it. **The production server and a test server never share it** |
| `$SERVER/aiplayer/packdata/` | The pack data: downloaded by the brain, or placed by hand |
| `$SERVER/aiplayer/runtime/` | The unpacked brain, Node, the Agent SDK; made again when missing |
| `$SERVER/aiplayer/logs/<id>.log` | What each brain prints |
| `$SERVER/aiplayer/squad-state.json` | Which brains were running, for the next start |

The bridge and, by default, the panel listen only on localhost. Our public panel address is a tunnel to the leader's `127.0.0.1:28765`, so `panelPort` stays at that value.

When upgrading the modpack, carry over the jar, `config/aiplayer/` **and `aiplayer/`**.

<details>
<summary>If you manage the server with your own management scripts (our setup, shown only as an example)</summary>

Our production server is managed by a set of management scripts: extra mods go in its `overrides/` and their hashes are registered in `extras.json`, so the upgrade pre-check recognizes them and carries them over automatically during upgrades. `$M` is the management directory.

```bash
cp aiplayer-v0.2.0.jar "$M/overrides/new-server/files/mods/aiplayer.jar"
sha256sum "$M/overrides/new-server/files/mods/aiplayer.jar"
```

Add an entry to `$M/overrides/extras.json` (use the `sha256` computed above; update it with every release):

```json
{
  "path": "overrides/new-server/files/mods/aiplayer.jar",
  "sha256": "…",
  "sides": ["server"],
  "policy": "Server-only AI player (alu_gtnh_aiplayer), brain included. Re-test on the test instance before each GTNH upgrade."
}
```

Add the lines `"config/aiplayer"` and `"aiplayer"` to `preserve_paths` in `$M/overrides/migration-policy.json`, so the mod's settings and the bots' data are kept across upgrades. Then stop the server, copy the jar into the instance's `mods/`, and start it:

```bash
systemctl --user stop gtnh.service
cp "$M/overrides/new-server/files/mods/aiplayer.jar" "$M/instances/new-server/mods/aiplayer.jar"
systemctl --user start gtnh.service
journalctl --user -u gtnh.service -f | grep -m1 'AI player panel'
```

</details>

## 3. Moving a server whose brains ran separately

Before this layout the brain was a program of its own: one process and data directory for each bot, started by a systemd unit, with the pack data and the squad's shared folder beside them. `tools/migrate-managed` copies those directories to where the mod keeps them now.

```bash
tools/migrate-managed --server "$SERVER" --leader /old/brain/data \
    --member beta=/old/squad/beta --member gamma=/old/squad/gamma \
    --shared /old/squad/shared --packdata /old/brain/packdata \
    --panel-port 28765 --resume            # prints what it would do
# … the same again with --apply           # does it
```

- Without `--apply` it only checks and prints. It never stops or starts anything: it prints the commands that are yours to run, and the way back.
- It copies (`cp -a`); the old directories stay as they are. A target that exists is refused before anything is copied.
- `--member <id>=<dir>` gives a member the id it is stored under (`a-z 0-9 _ -`); its `identity.json` gets the bot's name from that member's `config.json`. Each member keeps its own memory, settings and `squad-id`.
- `aiplayer.json` gets `maxBots: 7` and the panel's host and port (from `--panel-host`/`--panel-port`, else from the leader's `config.json`), and keeps every other key; a copy is saved beside it first. Pass the port when the old unit set it in its environment.
- `--resume` writes `squad-state.json`, so that the leader and the members start with the server. Without it the leader starts when a player joins, and the members when they are called in.
- The panel password stays the leader's. Pack data that was copied counts as placed by hand and is not replaced by a download.

The order: stop the old brains and disable their units, stop the game, `--apply`, install the release jar, start the game, then `aiplayer brain status` at the console. To go back: stop the game, put the old jar and the saved `aiplayer.json` back, move `$SERVER/aiplayer` away, start the game and the old units.

## 4. First time online

As in [INSTALL.en.md](INSTALL.en.md): `aiplayer panel` at the console for the password, then in the panel a model for each line, a name and the owners, and "Go online".

1. To have the bot appear right next to you: run `/aiplayer spawn <name>` in game (requires admin permission).
2. Give it tools: drop a Tinkers' Construct pickaxe, shovel and axe at its feet.
3. If your base is in claimed chunks, run `/team status <name> ally` to make it an ally. Otherwise its digging, placing and chest opening inside the claim will all be denied, and it will truthfully tell you it was "denied" (“被拒绝”).
4. Skin: on the panel ("Settings → Player", the Skin field). Otherwise, with PierceSkinRestorer: set automatically if `newBotCommands` is configured, or the console or an admin runs `skin <name> set <premium username>`. Use one of the two (see brain/README.en.md).

## 5. What runs with the brain

**The production planner ships inside the jar.** The packed brain carries the runtime files, machine catalog and licenses of `brain/vendor/gtnh-planner/` (`scripts/dist.ts` lists them and checks that the sources reach for nothing left out); there is no JDK 25, client, or extra download for it. The required assets and hashes are defined by `vendor/gtnh-planner/provenance.json`. When the brain exits it cancels and reclaims planning workers, and unfinished safety analyses save a failure record. Plans are kept in `production-plans/` in the squad's shared directory and are not deleted when an older jar is put back.

Local recipes are loaded only at startup. After replacing pack data you must restart the brain (`aiplayer brain restart`). When the planner sees that the file identity has changed it reports `PACKDATA_RELOAD_REQUIRED`; re-running describe alone must not certify the old index as the new data. The pinned version of the calculation model and the machines actually on this server are still two separate layers, so results cannot replace on-site acceptance checks.

**First-person image viewing (`view_area {view:"eyes"}`) is an optional runtime capability.** The server machine needs Chrome/Chromium and the pack data's textures (`images.sqlite`, or `textures/atlas.{json,png}` of an export); it does not need a Minecraft client or the owner keeping a web page open. You can point at the program with `AIPLAYER_VIEW_CHROME=/path/to/chrome` in the game server's environment, which the brains inherit; otherwise common install locations are probed. Missing dependencies don't affect brain startup or other tools; only this mode reports that it is unavailable. No software is installed automatically.

The renderer starts only on the first request. It uses its own temporary profile, an anonymous CDP pipe and a loopback-only static asset server, and does not connect to the user's browser. It is reused afterwards and is shut down and cleaned up together on exit; after a cancellation, timeout, or a startup or process failure, it may be rebuilt on the next request. The whole view request defaults to 45 seconds: a cold start measured about 11–26 seconds on this machine, and the body query also has to fit. You can adjust it with `AIPLAYER_VIEW_TIMEOUT_MS` in the game server's environment (a positive integer in milliseconds, subject to Node's timer limit of 2147483647). One renderer handles only one image at a time and says so explicitly when busy.

This is a block-level reconstruction of the scene: the JPEG and the sketch PNG are saved together under pictures in the data directory and displayed by media type. Complex machines, pipes and doors may have approximate shapes, and missing textures show as magenta; don't treat the image as an exact basis for wiring or clearances. The original sketch mode needs no Chrome and keeps working.

## 6. The test instance

`tools/testserver` keeps a full GTNH test instance in `testserver/`, with its own ports and a fresh world. Its setup copies the pack from `AIPLAYER_SOURCE_INSTANCE` and leaves out the world, the bridge token and the whole `aiplayer/` directory, so that the production server's keys, memory and panel password are never copied. It writes the test instance's own `bridgePort` (25591) and `panelPort` (28775; `AIPLAYER_TEST_PANEL_PORT`) into its `aiplayer.json`.

What brain the test server runs is decided by the jar and by two JVM properties of the mod, **for development only** (the mod says so loudly in the log). Pass them in `AIPLAYER_TEST_JVM_ARGS`:

| | The test server runs |
|---|---|
| A jar built with `-PbrainDist`, no property | The brain inside the jar, as a release does |
| `-Daiplayer.dev.brainDir=<dir>` | The brain in that working tree or copy, unchecked, through the same supervisor (token on standard input, restarts, squad). `tools/brain build` makes such a copy in `.run/brain` from a commit; after a new build, `tools/testserver rcon aiplayer brain restart` |
| `-Daiplayer.dev.noBrains=true` | No brain at all. For a brain run separately against the token file: `tools/brain deploy` (a systemd user unit, panel on 28776) or `pnpm dev:testserver` in `brain/` |
| A jar built without `-PbrainDist`, no property | No brain either; the log says the build carries none |

A separately run brain connects as a tool: it works as before, but `summon` and `roster` need a brain the mod started.

## Uninstalling

Stop the server, delete `aiplayer.jar` from the instance and from `overrides`, remove the corresponding entries in `extras.json` and `migration-policy.json`, and start it.
Its player saves, whitelist entries and `World/aiplayer/` remain in the world without affecting the game, and `$SERVER/aiplayer/` and `config/aiplayer/` stay on disk; delete them by hand if you want it fully clean.
