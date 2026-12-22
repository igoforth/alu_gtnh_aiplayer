# Installation

*English translation of [INSTALL.md](INSTALL.md). The Chinese original is authoritative when they differ.*

Once installed, it looks like this: the server has one extra mod, and a Node program (the brain) runs next to it. You open the brain's panel in a browser, fill in the model, click "Go online" (“上线”), and it appears in the game.

## What you need

- A GTNH 2.9.0 server where you can put files in `mods/` and restart it. Other versions have not been tried.
- A machine to run the brain, with Node 24 and [pnpm](https://pnpm.io/installation) installed. Putting it on the same machine as the game server is easiest.
- Only if you build the mod yourself: JDK 25 and internet access. The first build downloads Minecraft and Forge development dependencies, several hundred MB.
- A model API: either OpenAI-compatible (Chat Completions) or Anthropic-compatible (Messages). It must support tool calls; the larger the context, the better.
- Recommended: the GTNH 2.9.0 client modpack zip and Python 3, used to generate the Chinese quest book, item names and recipes.
- Optional: Chrome or Chromium on the brain machine. Only the "take a look through her eyes" image feature needs it; nothing else is affected without it.

## Step 1: install the body

Download the latest version from [Releases](https://github.com/aruru-project/alu_gtnh_aiplayer/releases):

- `aiplayer-<version>.jar`: the body; put it in the server's `mods/`.
- The source archive (Source code): once extracted, the `brain/` inside is the brain, used in step 2.

To build the mod yourself:

```bash
git clone https://github.com/aruru-project/alu_gtnh_aiplayer.git
cd alu_gtnh_aiplayer/mod
./gradlew build
```

Point `JAVA_HOME` at JDK 25 first. On Windows, run it in Git Bash or WSL. The output is in `mod/build/libs/`; use the jar whose name does not contain `-dev` or `-sources`.

Stop the server, put the jar in the server's `mods/`, and start it again. It's installed when this line appears in the log:

```
Bridge listening on 127.0.0.1:25590
```

Two new files appear in the server directory:

- `config/aiplayer/aiplayer.json`: the mod's config, e.g. the port and which commands it is allowed to run.
- `config/aiplayer/bridge-token.txt`: the token the brain uses to connect to the body. **Don't show it to anyone**: whoever has it can fully control this AI player.

The body listens only on localhost, so you don't need to open any firewall ports.

## Step 2: start the brain

The brain itself needs no build; its web panel does. Install the dependencies and build the panel before the first start:

```bash
cd alu_gtnh_aiplayer/brain   # if you used the source archive, it's the brain/ under the extracted directory
pnpm install                 # run once the first time and after each update
pnpm build:panel             # builds the web panel; also after each update
pnpm start
```

The first start prints the panel address and a random password:

```
[panel] panel address: http://127.0.0.1:28765/
[panel] first start: generated the panel password: …
```

- By default the panel can only be opened from the local machine. To open it from other computers on the LAN, set the environment variable `AIPLAYER_PANEL_HOST=0.0.0.0` before starting.
- If the model API must go through a proxy, set `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY=http://…` before starting.
- To keep it running in the background long-term: on Linux, use the systemd template `brain/aiplayer-brain.service` in the repo; the file says which lines to change. On Windows, keep it running yourself with Task Scheduler or similar; we haven't tested that.

## Step 3: generate packdata (recommended)

The brain runs without packdata, but then item names and recipes can only come from the server: they are all in English and the recipes are incomplete.

The two below need only the client modpack zip and Python 3, and each takes under a second. Run from the repo root:

```bash
python3 tools/make-packdata.py quests --client <client-pack.zip> --out brain/packdata   # quest book
python3 tools/make-packdata.py guide  --client <client-pack.zip> --out brain/packdata   # in-game guide (the book opened with G)
```

The item table, the full recipe book and the icons have to be exported from a real game client. That needs a desktop environment and takes ten-odd minutes. The steps are in the "How to export" section of [PACKDATA.en.md](PACKDATA.en.md); so far this has only been done on Linux.

After generating or updating packdata, restart the brain so it picks it up.

## Step 4: configure it in the panel

Open the panel, log in with the password above, and go to **Settings** (设置):

1. **Game connection** (游戏连接): for the token file, enter the full path of `config/aiplayer/bridge-token.txt` in the server directory. The port defaults to 25590; leave it unless you changed it.
2. **Models** (模型): add a provider, fill in the interface kind, service URL, API key and model name, and click "Test connection" (“测试连接”). Then pick one model each for the talk line and the work line.
3. **Player** (玩家): under "Identity and who it listens to" (“身份和听谁的”), give it a name and fill in the owner list (your in-game names). Once filled in, only owners can direct it.

Then click **Go online** (上线) on the player card at the top left of the panel, and it appears at spawn. To have it appear right next to you, an admin runs `/aiplayer spawn <name>` in game.

API keys, memory and chat history are all stored in `brain/data/`. Don't commit it to git and don't send it to anyone.

## Step 5: let it work in the game

- **Give it tools**: in GTNH, vanilla and GT pickaxes and shovels can't dig anything, so give it Tinkers' Construct tools. Drop them at its feet and it picks them up itself.
- **Land claims**: if your base is in chunks claimed with ServerUtilities, the team owner runs `/team status <its name> ally`. Otherwise its digging, placing and chest opening will all be denied.
- **Skin**: in the panel, "Settings → Player", fill in the Skin field with the name of a premium Minecraft account; it wears that account's skin. (A server with a skin mod of its own can also use that mod's command, for example `skin <its name> set <premium username>`; GTNH itself has none.)

Then just say its name and talk to it in game.

## What to know once it's installed

- By default it is invulnerable and doesn't lose hunger; you can turn this off in the panel.
- Emergency stop: an admin runs `/aiplayer stop <name>` to cancel all its tasks, and `/aiplayer despawn <name>` to take it offline.
- The server commands it may run are whitelisted. By default only `home` `sethome` `delhome` `homes` `spawn` `back` `tell` `msg` `w` `tpa` `tpaccept` `team join` `chunks claim` `chunks unclaim` `chunks load` `chunks unload` `chunks info` (the last five claim, give up and chunkload the ServerUtilities chunk it stands in, for the team it is on). To add more, edit `allowedCommands` in `config/aiplayer/aiplayer.json` on the server and restart the server.
- When the server has a whitelist on, it is added automatically the first time it goes online.
- Inside spawn protection it is like an ordinary player: it can't click or dig anything.
- Schematics: put `.schematic` files in the server's `config/aiplayer/schematics/`, or upload them in the panel. It doesn't place blocks with a facing or contents yet, such as chests, stairs and machines; it lists them and leaves them for a person.
- It counts as an online player. If the server skips the night based on the number of players online, it is counted too.
- Known issues:
  - It can't open redstone doors such as iron doors; when it needs to get into an area fenced off with fences, it may tunnel its way in.
  - AE2 wireless terminals have not been tested in game; fluids and crafting requests on the ME network are not implemented yet.

## When something goes wrong

| Symptom | Check first |
|---|---|
| The panel's top left says "Game not configured yet" (“游戏还没配置”) | The token file isn't filled in under Settings, or the path is wrong |
| The panel says it can't connect to the game | Whether the server log contains `Bridge listening`; whether the mod is installed on the server rather than the client |
| Token rejected | The `bridge-token.txt` you entered is not from this server |
| Model "Test connection" fails | Service URL, key, model name; if you need a proxy, whether you set `NODE_USE_ENV_PROXY=1` |
| Names are all English and there are few recipes | Packdata not generated; see step 3 |
| It can't do anything in the base | Land claim permissions; see step 5 |
| It can't dig blocks | It hasn't been given Tinkers' Construct tools |
| Forgot the panel password | `panel.password` in `brain/data/config.json` |

## Updating

After pulling the latest code:

- **Only the brain changed**: run `pnpm install` and `pnpm build:panel` in `brain/` once, then restart the brain; no need to stop the game.
- **The body changed**: get the new jar (download from a Release or build it yourself), replace the old jar in the server's `mods/`, and restart the server. Tasks it hadn't finished continue after the restart.

On our own Linux production server we release and roll back the brain with `tools/live`; see [DEPLOY.en.md](DEPLOY.en.md) for how.
