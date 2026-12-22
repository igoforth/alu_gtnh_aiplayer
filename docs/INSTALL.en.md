# Installation

*English translation of [INSTALL.md](INSTALL.md). The Chinese original is authoritative when they differ.*

Alu AI Player is one server mod. It adds an AI player to a GTNH server: a player that a language model directs. Players' clients install nothing.

You need a GTNH server you can restart, on Linux (x64 or arm64, not Alpine), Windows or macOS; about 350 MB of free memory; a model API or a Claude subscription; and outbound HTTPS from the server machine to nodejs.org and github.com. It has been tried on GTNH 2.9.0 only.

## Quick install

1. Download `aiplayer-<version>.jar` from the [Releases](https://github.com/igoforth/alu_gtnh_aiplayer/releases) page. Its SHA-256 is in the `.sha256` file beside it.
2. Stop the server, put the jar into its `mods/` directory, and start it again.
3. Join the server once. The first time a player joins, the mod starts the AI player's program (its "brain"). The very first start takes a few minutes: the mod downloads Node.js 24, and the brain about 90 MB of pack data. Then this line appears in the server's console and log:

   ```
   AI player panel: http://127.0.0.1:28765/ (password: panel.password in <server>/aiplayer/bots/leader/config.json)
   ```

4. Type `aiplayer panel` at the server's own console to see the panel's password (in the game and over RCON the command is refused). The password is also `panel.password` in the file the line names.
5. Open the address in a browser on the server machine, or from your own computer through an SSH tunnel (`ssh -L 28765:127.0.0.1:28765 <server>`), and log in. Under **Settings**:
   - **Models**: add your model provider, test the connection, and choose a model for the talk line and for the work line.
   - **Player**: give the AI player a name and list its owners, the in-game names of the people it obeys.

   Then press **Go online** on the player card.

The AI player appears at spawn. You install nothing else: Node.js and the pack data are fetched by the program itself and checked against hashes fixed in the jar. The rest of this page has the details, including how to install on a machine that cannot reach those sites and how to open the panel to other computers.

## What you need

- **A GTNH 2.9.0 server** where you can put a file into `mods/` and restart. Other versions have not been tried; the pack data exists for 2.9.0 to 2.9.3.
- **A supported machine.** The mod runs the brain on the official Node.js build, which exists for Linux x64 and arm64 (glibc), Windows x64 and arm64, and macOS x64 and arm64. On anything else, Alpine Linux (musl) included, the mod loads, says `unsupported platform` in the log and starts no brain.
- **Memory**: about 350 MB for each brain, beside what the game server itself takes. There is one brain for the AI player and one for each squad member you call in later (at most 6).
- **Disk**: under 1 GB in `<server>/aiplayer/` for Node.js, the pack data (about 260 MB) and, with a Claude subscription, Claude Code (about 320 MB).
- **A model**: an OpenAI-compatible API (Chat Completions), an Anthropic-compatible API (Messages), or a Claude subscription through Claude Code. It must support tool calls; the larger the context, the better. For a Claude subscription, the account the server runs under must be logged in to Claude Code.
- **Outbound HTTPS from the server machine**, or the files placed by hand (next section):

  | To | For | When |
  |---|---|---|
  | `nodejs.org` | Node.js 24 | The first start after installing or updating the jar |
  | `github.com`, which redirects to `*.githubusercontent.com` | The pack data (gtnh-almanac) | The brain's first start, and after a pack upgrade |
  | `registry.npmjs.org` | The Claude Agent SDK with Claude Code, about 160 MB | Only when a Claude subscription model is set up |
  | Your model provider | The model | Always |
  | `api.mojang.com`, `sessionserver.mojang.com`, `textures.minecraft.net` | A skin, when you give the AI player one | When the skin is set |

- Optional: Chrome or Chromium on the server machine. Only the "take a look through her eyes" picture needs it.

Everything downloaded is checked against a hash that came with the jar (SHA-256 for Node.js and the pack data, SHA-512 for the Agent SDK). A file that does not match is not used, and the log names it.

**Behind a proxy:** set `"brainProxy": "http://host:port"` in `<server>/config/aiplayer/aiplayer.json` and restart the server. It is used for the Node.js download and by the brains for everything they fetch.

### Installing without internet access

Download the files on another machine and put them where the program looks. They are checked against the same hashes. The log line of a failed download names the exact URL and directory, so you can also start the server once and copy them from there.

| What | File to download | Where to put it |
|---|---|---|
| Node.js | The official archive for your machine from `https://nodejs.org/dist/v<version>/`: `node-v<version>-linux-x64.tar.gz`, `-linux-arm64.tar.gz`, `-darwin-x64.tar.gz`, `-darwin-arm64.tar.gz`, `-win-x64.zip` or `-win-arm64.zip`. The version is the one the log names (24.22.2 at the time of writing) | `<server>/aiplayer/runtime/downloads/`, under its own name |
| Pack data | `gtnh-<pack version>.sqlite.zst` and `gtnh-<pack version>.images.sqlite.zst` from the `data-<pack version>` release of [gtnh-almanac](https://github.com/igoforth/gtnh-almanac/releases). Decompress both (`zstd -d`) | `<server>/aiplayer/packdata/data.sqlite` and `<server>/aiplayer/packdata/images.sqlite` |
| Claude Agent SDK (Claude subscription only) | The two `.tgz` files the error message names, from `registry.npmjs.org`: `claude-agent-sdk-<version>.tgz` and the one for your machine, such as `claude-agent-sdk-linux-x64-<version>.tgz` | `<server>/aiplayer/runtime/addons/`, under their own names |

A server that can reach a mirror of nodejs.org instead can name it: `"nodeMirror": "https://mirror.example/node/dist"` in `aiplayer.json`.

Pack data you placed yourself is never replaced by the program. To use an export of your own instead of the download, see [PACKDATA.en.md](PACKDATA.en.md).

## Install

Stop the server, put `aiplayer-<version>.jar` into `mods/` (only one `aiplayer*.jar`), and start it. The body is in when the log shows:

```
Bridge listening on 127.0.0.1:25590
```

In the background the mod unpacks the brain and downloads Node.js; the log says `Installed Node …` when that is done. The brain itself starts when the first player joins. From then on it starts with the server, whether or not anyone is online, until you stop it with `aiplayer brain stop`.

When the brain is connected, the log shows the panel line from the quick install above. The password is never written to the log. To get it:

- at the server's own console, `aiplayer panel` prints the address and the password to the console only;
- or read `panel.password` in `<server>/aiplayer/bots/leader/config.json`. The same file is where you change it by hand.

**Opening the panel from another computer.** By default it listens on `127.0.0.1:28765`, the server machine only. Either tunnel to it (`ssh -L 28765:127.0.0.1:28765 <server>`), or set `"panelHost": "0.0.0.0"` (and `"panelPort"` if you like) in `<server>/config/aiplayer/aiplayer.json` and restart the server. The panel is plain HTTP behind one password: put it behind a reverse proxy with TLS before you expose it beyond your own network.

The mod's own settings are in `<server>/config/aiplayer/aiplayer.json`. The mod fills in what is missing and keeps what it does not know.

| Key | Meaning | Default |
|---|---|---|
| `panelHost`, `panelPort` | Where the AI player's panel listens | `127.0.0.1`, `28765` |
| `maxSubordinates` | How many squad members may run at once; 6 at most, a lower number lowers it, 0 allows none | `6` |
| `maxBots` | How many bots may be in the game at once, the leader included; 7 at most | `7` |
| `brainProxy` | An HTTP proxy for the Node.js download and for everything the brains fetch | none |
| `nodeMirror` | A base URL that serves what `https://nodejs.org/dist` serves | none |
| `bridgeHost`, `bridgePort` | Where the body listens for its brains; local only | `127.0.0.1`, `25590` |
| `allowedCommands` | The server commands a bot may run (see below) | |

Console commands, for operators (permission level 2):

```
aiplayer brain status                  every brain: its state, its panel, its log file
aiplayer brain start|stop|restart [id] the leader's brain, or a squad member's by its id
aiplayer panel                         the panel's address and password; the server's own console only
aiplayer list | spawn <name> | despawn <name> | stop <name>
```

## First configuration in the panel

Open the panel, log in, and go to **Settings**:

1. **Models**: add a provider, fill in the interface kind, service URL, API key and model name, and click "Test connection". Then pick a model each for the talk line (it talks to people) and the work line (it operates the body). With a Claude subscription, choose the Claude Code kind; the first use downloads the Agent SDK, which takes a few minutes, and calls wait for it.
2. **Player**: under "Identity and who it listens to", give it a name and fill in the owner list (your in-game names). Once filled in, only owners can direct it.
3. **Game connection** shows that the game server manages it. There is nothing to set.

Then click **Go online** on the player card at the top left, and it appears at spawn. To have it appear right next to you, an admin runs `/aiplayer spawn <name>` in game.

To let it work in the game:

- **Give it tools**: in GTNH, vanilla and GT pickaxes and shovels can't dig anything, so give it Tinkers' Construct tools. Drop them at its feet and it picks them up itself.
- **Land claims**: if your base is in chunks claimed with ServerUtilities, the team owner runs `/team status <its name> ally`. Otherwise its digging, placing and chest opening will all be denied.
- **Skin**: in the panel, "Settings → Player", fill in the Skin field with the name of a premium Minecraft account; it wears that account's skin. (A server with a skin mod of its own can also use that mod's command, for example `skin <its name> set <premium username>`; GTNH itself has none.)

Then just say its name and talk to it in game.

## The squad

The AI player you just set up is the **leader**. It can have up to **6** more bots beside it, its squad members. Each is a brain process of its own (about 350 MB, and it spends tokens whenever it thinks) with its own name, memory and settings. The mod starts and stops them; you never start one by hand.

- **From the game**: tell the leader to bring someone in. It has two tools for that: `summon` starts a member, makes a new one, or sends one out, and `roster` lists the members the server has stored.
- **From the panel**: the **Squad** page lists every member, running or not. **New member** makes one from a name, a job, a speaking style and a skin; **Start** starts a stored one; **Send out** takes its body out of the game and ends its brain. Its memory and settings stay for the next start.

A new member gets its model settings, owners and language from the leader once, when it is made. The leader's panel shows every member, so only that one address and password are needed. A seventh start is refused. `maxSubordinates` in `aiplayer.json` lowers the number, and members that were running when the server stopped come back with it. More in [SQUAD.en.md](SQUAD.en.md).

## Where the data lives, and what to back up

Everything the AI players own is in `<server>/aiplayer/`, outside `config/`, so that replacing `config/` during a pack upgrade does not touch it.

| Path | Contents | Back up? |
|---|---|---|
| `aiplayer/bots/leader/` | The leader's settings (`config.json`, with **API keys and the panel password**), memory, history, to-do list, its own logs | **Yes** |
| `aiplayer/bots/<id>/` | The same for each squad member, with its `identity.json` | **Yes** |
| `aiplayer/shared/` | What the squad shares: the base's methods, your manuals, the feedback book, saved production plans | **Yes** |
| `aiplayer/squad-state.json` | Which brains were running, so that they start again with the server | With the rest |
| `aiplayer/packdata/` | The pack data | No: it is downloaded again. Yes if you placed your own |
| `aiplayer/runtime/` | The unpacked brain, Node.js, Claude Code | No: it is made again from the jar and by download |
| `aiplayer/logs/<id>.log` | What each brain prints; a file over 10 MB is set aside at the brain's next start, and 5 old ones are kept | No |
| `config/aiplayer/aiplayer.json` | The mod's settings | **Yes**, and carry it over when you upgrade the pack |
| `config/aiplayer/schematics/` | Schematics the bots can build from | If you put any there |
| `config/aiplayer/bridge-token.txt` | The token for debugging tools that connect to the body | No: a new one is made. **Show it to no one** |

`aiplayer/bots/` and `aiplayer/shared/` hold keys and what the bots remember: don't commit them to git and don't send them to anyone. To remove a squad member for good, delete its `aiplayer/bots/<id>/` directory while the server is stopped; nothing in the program deletes one.

## What to know once it's installed

- By default it is invulnerable and doesn't lose hunger; you can turn this off in the panel.
- Emergency stop: an admin runs `/aiplayer stop <name>` to cancel all its tasks, and `/aiplayer despawn <name>` to take it offline. `aiplayer brain stop` ends the leader's brain itself; it stays stopped until `aiplayer brain start` or until a player joins.
- The server commands it may run are whitelisted. By default only `home` `sethome` `delhome` `homes` `spawn` `back` `tell` `msg` `w` `tpa` `tpaccept` `team join` `chunks claim` `chunks unclaim` `chunks load` `chunks unload` `chunks info` (the last five claim, give up and chunkload the ServerUtilities chunk it stands in, for the team it is on). To add more, edit `allowedCommands` in `config/aiplayer/aiplayer.json` on the server and restart the server.
- When the server has a whitelist on, it is added automatically the first time it goes online.
- Inside spawn protection it is like an ordinary player: it can't click or dig anything.
- Schematics: put `.schematic` files in the server's `config/aiplayer/schematics/`, or upload them in the panel. It doesn't place blocks with a facing or contents yet, such as chests, stairs and machines; it lists them and leaves them for a person.
- It counts as an online player. If the server skips the night based on the number of players online, it is counted too.
- The brains stop with the server and never outlive it.
- Known issues:
  - It can't open redstone doors such as iron doors; when it needs to get into an area fenced off with fences, it may tunnel its way in.
  - AE2 wireless terminals have not been tested in game; fluids and crafting requests on the ME network are not implemented yet.

## Updating

Replace the jar in `mods/` with the new one and restart the server. That is the whole update: the brain is inside the jar, so the two always match, and a change to the brain alone also needs the restart. On the first start with a new jar the mod unpacks the new brain, removes the old one, and downloads Node.js again if its version changed. Settings, memory and unfinished tasks carry on.

After a GTNH pack upgrade the brain fetches the pack data for the new version by itself, as long as it placed the current one; data you placed yourself is yours to replace.

If you ran an earlier version, where the brain was a separate program started with `pnpm start`: `tools/migrate-managed` in the repository copies its data directories into `<server>/aiplayer/` and prints every step, without changing anything until you pass `--apply`. See [DEPLOY.en.md](DEPLOY.en.md).

## When something goes wrong

Start with `aiplayer brain status` at the console, then the brain's own log, `<server>/aiplayer/logs/leader.log` (a squad member's is `logs/<id>.log`). What the mod itself says is in the server log, on lines from `aiplayer`.

| Symptom | Cause, and what to do |
|---|---|
| No `AI player panel` line | Nobody has joined since the install: the first brain starts with the first player (or `aiplayer brain start`). Otherwise `aiplayer brain status`: `starting (not connected yet)` means it is still downloading |
| `unsupported platform: there is no official Node … build for …` | The machine is not one of those listed under "What you need" (Alpine and other musl systems, 32-bit, other processors). No brain can run there; run the server on a glibc Linux, Windows or macOS |
| `cannot download https://nodejs.org/…` | No route to nodejs.org. Set `brainProxy` or `nodeMirror`, or put the archive the message names into `aiplayer/runtime/downloads/`. The mod tries again by itself, waiting longer each time (up to 5 minutes), and at once on `aiplayer brain start` |
| `… is not the official archive (sha256 …, expected …)` | What was downloaded, or a file you placed, is not the pinned one: something on the way changed it, it is cut short, or it is another version. A download is tried again by itself. A file you placed in `aiplayer/runtime/downloads/` stays refused: replace it with the right one, or delete it so that it is downloaded |
| `… is not the official Node … binary` or `the brain in … is not what this jar carries` | Something under `aiplayer/runtime/` was changed. Delete the file or directory the message names (or all of `aiplayer/runtime/node` and `aiplayer/runtime/brain`) and run `aiplayer brain start`; it is installed again |
| `this build carries no brain` | The jar was built from source without the brain. Use a release jar, or build as described below |
| `leader.log`: `Cannot download the GTNH … dataset`, or `sha256 mismatch` | github.com cannot be reached, or the file is not the pinned one. The brain runs without pack data meanwhile (names in English, few recipes) and tries again at its next start. Or place the two files by hand, as the message says |
| `leader.log`: `No dataset is downloaded: … pins none for pack version …` | The server runs a GTNH version this release has no pack data for. Export your own: [PACKDATA.en.md](PACKDATA.en.md) |
| The brain keeps restarting: `… ended by itself after N s (exit code 1) …; starting it again in N s` | The reason is at the end of `aiplayer/logs/leader.log`. The usual one is the next row |
| `leader.log`: `EADDRINUSE` | The panel's port is taken, by another program or by a second server on the same machine. Set another `panelPort` in `config/aiplayer/aiplayer.json` and restart the server |
| A squad member is `failed` | Its brain ended five times in a row within a minute each. Read `aiplayer/logs/<id>.log`, then start it again from the Squad page or with `aiplayer brain start <id>` |
| `… refused to start as it was set up (exit code 78)` | The brain did not get its token from the mod. Restart the server; if it stays, report it with the log |
| Model "Test connection" fails | Service URL, key, model name; behind a proxy, `brainProxy` |
| Claude Code model: `cannot download the Claude Agent SDK` or `integrity mismatch` | registry.npmjs.org cannot be reached, or the file is not the pinned one. The message names the two files and where to put them |
| Names are all English and there are few recipes | No pack data: see the two dataset rows above |
| It can't do anything in the base | Land claim permissions: `/team status <its name> ally` |
| It can't dig blocks | It hasn't been given Tinkers' Construct tools |
| Forgot the panel password | `aiplayer panel` at the console, or `panel.password` in `aiplayer/bots/leader/config.json` |

## Building from source

Needs JDK 25, Node 24 with [pnpm](https://pnpm.io/installation), and internet access; the first build downloads Minecraft and Forge development dependencies, several hundred MB. On Windows, run it in Git Bash or WSL.

```bash
git clone https://github.com/igoforth/alu_gtnh_aiplayer.git
cd alu_gtnh_aiplayer/brain
pnpm install --frozen-lockfile
pnpm build:panel                               # the web panel
pnpm dist                                      # packs the brain: brain/dist/brain.zip and manifest.json
cd ../mod
./gradlew build -PbrainDist=../brain/dist      # the jar with that brain inside
```

The output is in `mod/build/libs/`; use the jar whose name does not contain `-dev` or `-sources`. Without `-PbrainDist` the jar builds but carries no brain, and says so when the server starts.
