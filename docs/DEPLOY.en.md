# Deploying to the production server

*English translation of [DEPLOY.md](DEPLOY.md). The Chinese original is authoritative when they differ.*

**The game server has to be stopped once** (installing the mod requires a restart, about a minute, and anyone online is disconnected). Installing the brain service and all later updates don't require stopping the game.

Below, `$SERVER` is your server directory (the one containing `mods/` and `config/`).

## 1. Install the body (mod)

```bash
tools/gradle build
JAR=$(ls -t mod/build/libs/aiplayer-*.jar | grep -vE -- '-(dev|sources)\.jar$' | head -1)

# stop the server, put it in mods, start
cp "$JAR" "$SERVER/mods/aiplayer.jar"
```

It's installed when the startup log shows `Bridge listening on 127.0.0.1:25590`. The first start generates:

- `$SERVER/config/aiplayer/aiplayer.json`: config (port, allowed commands, lists of natural blocks and step-up blocks, whether it is invulnerable by default, whether it sprints on straight level stretches `sprint`, `newBotCommands`).
  To give every bot the same skin, write `"newBotCommands": ["skin {name} set 某个正版用户名"]` in it (the last part is a placeholder for "some premium username"); after a restart this applies to newly created bots.
- `$SERVER/config/aiplayer/schematics/`: the schematics directory. Just put `.schematic` files in it; no restart needed.
- `$SERVER/config/aiplayer/bridge-token.txt`: the bridge token, readable only by its owner.

The bridge listens only on localhost, so no ports need to be opened.

When upgrading the modpack, remember to carry this jar and `config/aiplayer/` over. Before every upgrade, rebuild and retest on a test instance first (it reads the internals of mods such as GregTech and ModularUI through reflection, so a version change may require matching changes).

<details>
<summary>If you manage the server with your own management scripts (our setup, shown only as an example)</summary>

Our production server is managed by a set of management scripts: extra mods go in its `overrides/` and their hashes are registered in `extras.json`, so the upgrade pre-check recognizes them and carries them over automatically during upgrades. `$M` is the management directory.

```bash
cp "$JAR" "$M/overrides/new-server/files/mods/aiplayer.jar"
sha256sum "$M/overrides/new-server/files/mods/aiplayer.jar"
```

Add an entry to `$M/overrides/extras.json` (use the `sha256` computed above):

```json
{
  "path": "overrides/new-server/files/mods/aiplayer.jar",
  "sha256": "…",
  "sides": ["server"],
  "policy": "Server-only AI player body (alu_gtnh_aiplayer). Rebuild and re-test on the test instance before each GTNH upgrade."
}
```

Add a line `"config/aiplayer"` to `preserve_paths` in `$M/overrides/migration-policy.json`, so its config and bridge token are kept across upgrades. Then stop the server, copy the jar into the instance's `mods/`, and start it:

```bash
systemctl --user stop gtnh.service
cp "$M/overrides/new-server/files/mods/aiplayer.jar" "$M/instances/new-server/mods/aiplayer.jar"
systemctl --user start gtnh.service
journalctl --user -u gtnh.service -f | grep -m1 'Bridge listening'
```

</details>

## 2. Install the brain

The brain has its own directory outside the repo, following the Capistrano / Mina approach: one command builds a new release directory from committed code, points `current` at it, and restarts the service.

The machine needs pnpm: a deploy uses it to install dependencies, run the tests and build the web panel (a static export the brain serves; the build tools are dev dependencies, so the release itself gets only the runtime ones). Then record in `tools/local.env` (not committed) where things live on this machine:

```bash
AIPLAYER_LIVE_ROOT=/srv/aiplayer                    # the brain's directory; setup creates it
AIPLAYER_LIVE_SERVER=/path/to/your/server           # the game server with the mod installed (the bridge token is in its config/aiplayer/)
AIPLAYER_LIVE_BRIDGE_PORT=25590
AIPLAYER_LIVE_PANEL_PORT=28766                      # panel port; don't collide with the test instance's
```

```bash
tools/live setup        # once only: create directories, install the systemd user service (aiplayer-brain)
tools/live deploy       # ship the committed code on main: run the tests and build the panel first, switch and restart only if both pass
tools/live enable       # start with the machine (to run even when nobody is logged in: loginctl enable-linger $USER)
tools/live log | grep 'panel password'      # the panel password printed on first start
```

From then on, every update is a single `tools/live deploy` (you can give a commit or tag: `tools/live deploy v0.2.0`). If something goes wrong, `tools/live rollback` returns to the previous one. Brain updates don't require stopping the game.

**The production planner ships with the brain.** Keep the runtime files, machine catalog and licenses in `brain/vendor/gtnh-planner/`; copying only `src/` is not enough. The full brain packaging done by `tools/live` and `tools/brain` includes them and installs the runtime dependencies with `pnpm install --prod`; there is no JDK 25, client, or extra network download step. The required assets and hashes are defined by `vendor/gtnh-planner/provenance.json`. When the brain exits it cancels and reclaims planning workers, and unfinished safety analyses save a failure record. Plans are kept in `production-plans/` in the shared data directory and are not deleted automatically on rollback.

Local recipes are loaded only at startup. After replacing packdata you must restart the brain. When the planner sees that the file identity has changed it reports `PACKDATA_RELOAD_REQUIRED`; re-running describe alone must not certify the old index as the new data. The pinned version of the calculation model and the machines actually on this server are still two separate layers, so results cannot replace on-site acceptance checks.

**First-person image viewing (`view_area {view:"eyes"}`) is an optional runtime capability.** The body must include the read-only `bot.snapshot`, and the brain machine needs Chrome/Chromium and local `packdata/textures/atlas.{json,png}`; it does not need a Minecraft client or the owner keeping a web page open. You can point at the program with `AIPLAYER_VIEW_CHROME=/path/to/chrome`; otherwise common install locations are probed. Missing dependencies don't affect brain startup or other tools; only this mode reports that it is unavailable. No software is installed automatically.

The renderer starts only on the first request. It uses its own temporary profile, an anonymous CDP pipe and a loopback-only static asset server, and does not connect to the user's browser. It is reused afterwards and is shut down and cleaned up together on exit; after a cancellation, timeout, or a startup or process failure, it may be rebuilt on the next request. The whole view request defaults to 45 seconds: a cold start measured about 11–26 seconds on this machine, and the body query also has to fit. You can adjust it with `AIPLAYER_VIEW_TIMEOUT_MS` in the service environment (a positive integer in milliseconds, subject to Node's timer limit of 2147483647). One renderer handles only one image at a time and says so explicitly when busy. Keep `src/vision/` and `src/render/viewer3d.js` in the full brain release directory.

This is a block-level reconstruction of the scene: the JPEG and the sketch PNG are saved together under pictures in the data directory and displayed by media type. Complex machines, pipes and doors may have approximate shapes, and missing textures show as magenta; don't treat the image as an exact basis for wiring or clearances. The original sketch mode needs no Chrome and keeps working.

What the directory contains:

| | |
|---|---|
| `releases/<time>-<commit>/` | The code of each release, taken only from committed content; the latest 5 are kept |
| `current` | Points at the release currently running |
| `data/` | Shared by all releases: config (including API keys), memory, history, manuals, logs. **The production server and test server do not share it** |
| `packdata/` | Shared by all releases: packdata. If a release finds that the repo's copy has changed, it replaces the whole set |
| `mod/` | The body built by `tools/live mod` (from the same commit as the running brain), and it tells you whether the game server has this exact one installed |
| `service.env` | Optional: environment variables only this machine needs, e.g. `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY=…` when the model API must go through a proxy |

The panel is at `http://<this machine's address>:28766/` (reachable on the LAN, password required). To allow only local access, add `AIPLAYER_LIVE_PANEL_HOST=127.0.0.1` to `tools/local.env`, run `tools/live setup` again, and then use SSH forwarding.

If you'd rather not use this script and write your own service file, `brain/aiplayer-brain.service` is a commented template.

## 3. First time online

1. In the "Models" (模型) section of the panel's "Settings" (设置) page: add a provider (interface kind, service URL, API key, model name) and click "Test connection" (“测试连接”); then pick one model each for the talk line and the work line (they can also be changed on the two line cards on the left).
2. In the "Player" (玩家) section of the panel's "Settings" page: give it a name and fill in the owner list (your in-game names); click "Go online" (“上线”) on the player card at the top left. It appears at spawn.
   To have it appear right next to you: run `/aiplayer spawn <name>` in game (requires admin permission).
3. Give it tools: drop a Tinkers' Construct pickaxe, shovel and axe at its feet.
4. If your base is in claimed chunks, run `/team status <name> ally` to make it an ally. Otherwise its digging, placing and chest opening inside the claim will all be denied, and it will truthfully tell you it was "denied" (“被拒绝”).
5. Skin: on the panel ("Settings → Player", the Skin field). Otherwise, with PierceSkinRestorer: set automatically if `newBotCommands` is configured, or the console or an admin runs `skin <name> set <premium username>`. Use one of the two (see brain/README.en.md).
6. Say its name and talk to it in game.

## Updating

- **Brain-only changes** (prompts, models, decision logic): `systemctl --user restart aiplayer-brain`. The game is unaffected, and so is the task it is working on.
- **Mod changes**: rebuild, replace `overrides/.../aiplayer.jar` and the same-named file in the instance, update `sha256` in `extras.json`, and restart the game server. Tasks it hadn't finished continue after the restart.
- **GTNH upgrades**: run through it on a test instance first (re-run `tools/testserver` setup against the new version), confirm it can go online, walk and dig, then upgrade the production server.

## Uninstalling

Stop the server, delete `aiplayer.jar` from the instance and from `overrides`, remove the two corresponding entries in `extras.json` and `migration-policy.json`, and start it.
Its player save, whitelist entry and `World/aiplayer/` remain in the world without affecting the game; delete them by hand if you want it fully clean.
