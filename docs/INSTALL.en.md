# Installation

*English translation of [INSTALL.md](INSTALL.md). The Chinese original is authoritative when they differ.*

Alu AI Player is one server mod. It adds an AI player to a GTNH server: a player that a language model directs. Players' clients install nothing.

You need a GTNH server you can restart, on Linux (x64 or arm64, not Alpine), Windows or macOS; about 350 MB of free memory; a model API, or a Claude or ChatGPT subscription; and outbound HTTPS from the server machine to nodejs.org and github.com. It has been tried on GTNH 2.9.0 only.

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
- **A model**: an OpenAI-compatible API (Chat Completions), an Anthropic-compatible API (Messages), a Claude subscription through Claude Code, your own ChatGPT plan through OpenAI's Sign in with ChatGPT, or a Google AI plan through Google's Antigravity CLI. It must support tool calls; the larger the context, the better. For a Claude subscription, Claude Code must be signed in for the account the server runs under: you can do that on the panel, or with `claude auth login` as that account. For a ChatGPT plan you sign in on the panel; read "Using a ChatGPT subscription" below first, because OpenAI's terms limit who the bot may answer. For a Google AI plan read "Using a Google AI subscription" below first.
- **Outbound HTTPS from the server machine**, or the files placed by hand (next section):

  | To | For | When |
  |---|---|---|
  | `nodejs.org` | Node.js 24 | The first start after installing or updating the jar |
  | `github.com`, which redirects to `*.githubusercontent.com` | The pack data (gtnh-almanac) | The brain's first start, and after a pack upgrade |
  | `registry.npmjs.org` | The Claude Agent SDK with Claude Code, about 160 MB | Only when a Claude subscription model is set up |
  | `auth.openai.com`, `api.openai.com` | The ChatGPT sign-in and its models | Only when a ChatGPT plan model is set up |
  | `antigravity-cli-auto-updater-974169037036.us-central1.run.app`, `storage.googleapis.com` | The Antigravity CLI, about 130 MB | Only when a Google AI plan model is set up and the machine has no CLI |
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

Pack data you placed yourself is never replaced by the program. To use a dataset of your own instead of the download, see [PACKDATA.en.md](PACKDATA.en.md).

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

**Opening the panel from the game.** A player who also puts the mod's jar in their own client's `mods` folder can run `/aipanel` in the game. The chat then shows a link that opens the panel in their browser, signed in, for as long as they stay on the server. The panel travels through the game connection to a port on the player's own computer, so the server's panel port stays closed to the outside and the player needs no password. Who may do this is `panelAccess` below: by default the server's operators. Clients without the mod connect as before.

The mod's own settings are in `<server>/config/aiplayer/aiplayer.json`. The mod fills in what is missing and keeps what it does not know.

| Key | Meaning | Default |
|---|---|---|
| `panelHost`, `panelPort` | Where the AI player's panel listens | `127.0.0.1`, `28765` |
| `panelAccess` | Who may open the panel from the game with `/aipanel`: any of `"ops"` (the server's operators), `"whitelist"` (the names in `panelWhitelist`) and `"owners"` (the AI player's owner list, set on the panel; nobody while that list is empty). A player who fits one of them is let in. `[]` lets nobody in | `["ops"]` |
| `panelWhitelist` | The player names `"whitelist"` stands for | `[]` |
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

1. **Models**: add a provider, fill in the interface kind, service URL, API key and model name, and click "Test connection". Then pick a model each for the talk line (it talks to people) and the work line (it operates the body). With a Claude subscription, choose the Claude Code kind; the first use downloads the Agent SDK, which takes a few minutes, and calls wait for it. The provider's card shows who Claude Code is signed in as; "Sign in with Claude" there opens Claude's page and takes the code that page shows. With a ChatGPT plan, choose the ChatGPT kind and sign in on the provider's card (see "Using a ChatGPT subscription" below).
2. **Player**: under "Identity and who it listens to", give it a name and fill in the owner list (your in-game names). Once filled in, only owners can direct it.
3. **Game connection** shows that the game server manages it. There is nothing to set.

Then click **Go online** on the player card at the top left, and it appears at spawn. To have it appear right next to you, an admin runs `/aiplayer spawn <name>` in game.

To let it work in the game:

- **Give it tools**: in GTNH, vanilla and GT pickaxes and shovels can't dig anything, so give it Tinkers' Construct tools. Drop them at its feet and it picks them up itself.
- **Teams, land claims, quests and vending**: run `/aiteam` in game (`aiteam [invite [bot|all] | status [bot]]`, no operator permission required). It invites the bots to your **ServerUtilities** claim team, **GTNH Team** (shared Vending Machine team wallet and ore veins), and **BetterQuesting** quest party (shared quest progress and Vending Machine trade unlocks) using your normal player permissions, and online bots accept right away. Bots share human teammates' quest reward claims and Vending Machine cooldown quotas instead of multiplying them.
- **Skin**: in the panel, "Settings → Player", fill in the Skin field with the name of a premium Minecraft account; it wears that account's skin. (A server with a skin mod of its own can also use that mod's command, for example `skin <its name> set <premium username>`; GTNH itself has none.)

Then just say its name and talk to it in game.

### Using a ChatGPT subscription

The **ChatGPT** kind uses your own ChatGPT plan through OpenAI's [Sign in with ChatGPT](https://developers.openai.com/siwc) programme. You sign in on the panel, and the brain sends its requests to OpenAI's public Responses API (`api.openai.com/v1/responses`) with the token of that sign-in. There is no API key, and nothing is downloaded. OpenAI offers plan use this way to open-source programs that run on the user's own machine. It calls the programme a preview, so the models, the limits and the terms can change. Everything in this section is as OpenAI's pages read on 2026-12-23.

**Read the terms before you turn it on. They bind you, the account holder.** The [Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/) say, in section 3.1 on ChatGPT plan usage:

- "**User authorization.** Requests must be for the authenticated user and arise from their activity or expressly authorized automations or background processes. Obtain express consent before background use. Another user's activity must not trigger requests to the authenticated user's account."
- You must not enable or encourage "Using one user's subscription to fulfill another user's requests", nor "Pooling, transferring, reselling, gifting, or sharing ChatGPT plan usage or Authentication Tokens".
- "**User control.** Requests must originate from the user's local runtime or a remote runtime only that user controls." And in section 1: "Any persistent storage of Authentication Tokens must be local and under the user's control, not in a remote or managed environment."
- "**No charge.** Users must be able to use their ChatGPT plan through SIWC without paying you or upgrading to a paid version of your application."
- In section 1: "Use your app's own name during sign-in and activation." In section 7: OpenAI "may suspend or disable your application's access to SIWC if it violates these Terms".

What that means for an AI player on a game server. This is our reading, not legal advice, and the decision is yours:

- **Other players.** A bot that answers whoever talks to it lets other people's activity cause requests on your plan, which the terms forbid in so many words. Put only your own player name in the owner list (Settings → Player). Then only you can direct it and only your messages start it thinking; what others say in chat is still sent to OpenAI as background, inside requests that you caused. With an empty owner list, or with other people on it, do not use this kind: use an API key. The panel shows who can direct it next to the sign-in.
- **While you are away.** The bot keeps working when you are offline: tasks that end, reminders, watchers and squad members make it think. That is the "background use" the terms allow only with your express consent. The panel asks for that consent before the first sign-in and records when you gave it (`aiplayer/shared/chatgpt/consent.json`, and a line in the log).
- **Where it runs.** Your own machine, or a server only you control, such as a VPS you administer yourself; OpenAI's guide has a page for [self-hosted VMs](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms). A game host where the hosting company runs the machine and can read your files is not a runtime only you control. The tokens stay in `<server>/aiplayer/shared/chatgpt/`, readable only by the account the server runs under.
- **Cost.** Requests count against your plan's own limits; this project charges nothing. For Plus the five-hour limit is shared with everything else you do with ChatGPT. Under ChatGPT → Settings → Usage you can see this app's share and cap it.
- **Which plans.** OpenAI's help page names Go, Plus, Pro and Business for apps, and says open-source tools "remain available to all ChatGPT users". A Free account was nevertheless turned away at sign-in when the maintainer tried one (October 2026, in another program with the same sign-in); a Plus account worked.

**Signing in**

1. Settings → Models → **Add provider**, kind "ChatGPT". It has no URL and no key. Save it.
2. On the provider's card, read the notice, tick the box and click **Continue with ChatGPT**.
3. Open the link the panel shows, in your own browser. Sign in to ChatGPT and approve. ChatGPT asks what to call the app: keep "Alu AI Player".
4. The browser is sent to an address that starts with `http://127.0.0.1:<port>/auth/callback`. OpenAI's flow requires that address, which is the machine the browser is on.
   - Browser and server on the same machine: the page says "Sign-in received" and the panel shows you as signed in.
   - Server somewhere else (the usual case): the browser says it cannot connect. That is expected. Copy the whole address from the address bar, paste it into the box on the panel and click **Finish sign-in**. The address holds a one-time code that is useless without a secret the brain kept, and it stops working after this attempt.
   - Or, with SSH access, forward the port the panel shows before you open the link, `ssh -L <port>:127.0.0.1:<port> <server>`, and the browser reaches the brain itself.
5. If ChatGPT's page says "A required permission is unavailable", your plan does not include using it in other apps. The panel then says that ChatGPT registered the app but did not let it use your plan. Upgrade, then click **Continue with ChatGPT** again: the sign-in goes on with the same account.
6. Add a model: "Fetch from the API" shows the models your account offers. Click "Test connection", then pick the model for the lines.

OpenAI's own guide for a remote machine is to sign in on your computer and copy the credential file to the server. Pasting the address does the same without moving a token: the brain started the attempt, so it holds the PKCE verifier, and it exchanges the code with the identical redirect address. OpenAI's pages do not describe the paste itself; the SSH forward in step 4 is the route that matches them to the letter.

**Afterwards**

- One sign-in serves every bot of the server: the leader and its squad read the same `aiplayer/shared/chatgpt/credentials.json`, and whichever needs a fresh token renews it for all of them. Never copy that file to a second server that also runs: the first of the two to renew its token ends the session for the other (`refresh_token_reused`), and you sign in again.
- The sign-in lasts as long as the bot is used: the token is renewed by itself, and expires after 30 days without a renewal.
- **Sign out** on the provider's card ends the session at OpenAI and removes the tokens. To remove the app from your account altogether: ChatGPT → Settings → Security and login → Login connections → Sign in with ChatGPT → Disconnect.
- A model's output limit and temperature have no effect with this kind: the plan route refuses those fields, so they are not sent. How hard it thinks is the model's "effort" option.
- This kind has not been run against a real ChatGPT account by this project yet. The sign-in and the request format follow OpenAI's pages and what the maintainer measured with the same flow in another program; expect rough edges, and report what the log says.

### Using a Google AI subscription

The **Antigravity** kind uses a Google AI plan (Pro or Ultra, on a personal Google account) through Google's [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli), `agy`. The brain starts the CLI in its headless mode as its model: the bot's own instructions are the CLI's custom agent, and the bot's tools reach it as a tool server on the same machine. There is no API key. Requests count against the plan's own weekly and five-hour limits, which the panel shows.

**Read the terms before you turn it on. They bind you, the account holder.** Section 6 of the [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) forbids "using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software" and "repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend", and permits "running the unmodified Antigravity harness through its supported interfaces", among them "using the Antigravity CLI in headless mode" and configuring it with custom agents and MCP servers. This program never touches the CLI's tokens and runs the CLI unmodified through those interfaces, but it does use it as the bot's model, with the bot's own instructions and tools in place of Antigravity's. Whether Google counts that as the permitted use or the forbidden one is not settled; this is our reading, not legal advice, and the decision is yours. The terms say a violation "may result in suspension of your Antigravity access with an appeal path for re-enablement" and has "no impact on your broader Google account". By default Google uses what is sent to improve its products; Antigravity's settings turn that off.

**Setting it up**

1. Nothing to install: where the system user the game server runs as has no Antigravity CLI, the brain downloads the current one from Google (about 130 MB, 360 MB unpacked) into `aiplayer/runtime/` when you sign in or first use a model of this kind. The brain looks for `~/.local/bin/agy` first, then for `agy` on the PATH; `AIPLAYER_ANTIGRAVITY_PATH` names another one.
2. On the panel, add a provider of the Antigravity kind. Its card says whether the CLI was found and who is signed in. To sign in there, choose "Continue with Google", open the page it links to, and paste the authorization code Google's page shows. Running `agy login` yourself as that user does the same.
3. "Fetch from the API" lists what the plan offers; a model's name carries its thinking effort, as in `gemini-4-neon-high`.

Each conversation the bot holds is one `agy` process of about 300 MB while it waits for a tool or rests between turns, and at most four are kept for each bot. Pictures are not passed to the model, so leave "This model can see pictures" off. This kind has been run against the CLI 1.6.1 on Linux only.

### Using a locally hosted model

A model you run yourself (Ollama, llama.cpp, vLLM, LM Studio) is a provider of the kind **OpenAI-compatible**: the base URL of its server (`http://127.0.0.1:11434/v1` for Ollama), any text as the key if the server wants none, and the model's name as the server knows it. Two things then decide whether it works:

- **Set "Context window (tokens)" on the model** to the context length the server really runs it with: `num_ctx` in an Ollama Modelfile or `OLLAMA_CONTEXT_LENGTH`, `-c` for llama.cpp, `--max-model-len` for vLLM. Ollama's own default depends on the card (4k under 24 GiB of VRAM, 32k from 24 GiB, 256k from 48 GiB), cannot be set through this API, and a request that is too long is not refused there: the oldest messages are dropped without a word. With the window set, the brain stays inside it by its own count: the history is compacted earlier, a tool result is cut shorter, the handoff note is smaller, and a request that would not fit is compacted first.
- **Give it at least 32,000 tokens; 64,000 is comfortable.** Every request carries about 10,000 tokens before any history on the work line and about 7,000 on the talk line (the prompt, the table of manuals, the loaded tools, the current state). At 64k the work line keeps about 30,000 tokens of history between compactions; at 32k about 9,000, which is a few turns of work, so it compacts often and long jobs lean on the todo list and memory. Below 16,000 the setting is not accepted.

What the window changes, for a model set to 64,000 and to 32,000 (output limit unset):

| | No window set | 64,000 | 32,000 |
|---|---|---|---|
| History threshold, work / talk | 240,000 / 120,000 (the limits in settings) | 39,936 / 39,936 | 18,602 / 18,602 |
| One tool result, characters | 20,000 | 20,000 | 12,000 |
| Handoff note, characters, work / talk | 20,000 / 10,000 | 17,971 / 10,000 | 8,370 / 8,370 |
| Transcript the note is written from, characters at a time | 240,000 | 96,000 | 48,000 |

The limits in settings stay upper bounds: a window never raises one. Leave the field empty for a hosted model with hundreds of thousands of tokens.

- Only the tools a line uses most are in its tool list; it looks the others up with `find_tools` and runs them with `use_tool`. That is what makes room in a small window, and it is the same for every model.
- Whether a given local model searches when it should, and writes a found tool's input correctly from the schema it is shown, has not been measured by this project. Watch the activity log for `find_tools` calls and for "Invalid arguments" results in the first hours.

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
| `aiplayer/shared/` | What the squad shares: the base's methods, your manuals, the feedback book, saved production plans, and in `chatgpt/` the ChatGPT sign-in (**its tokens**) | **Yes**; a restored `chatgpt/` may hold a sign-in that has ended, and you sign in again |
| `aiplayer/squad-state.json` | Which brains were running, so that they start again with the server | With the rest |
| `aiplayer/packdata/` | The pack data | No: it is downloaded again. Yes if you placed your own |
| `aiplayer/runtime/` | The unpacked brain, Node.js, Claude Code, the Antigravity CLI | No: it is made again from the jar and by download |
| `aiplayer/logs/<id>.log` | What each brain prints; a file over 10 MB is set aside at the brain's next start, and 5 old ones are kept | No |
| `config/aiplayer/aiplayer.json` | The mod's settings | **Yes**, and carry it over when you upgrade the pack |
| `config/aiplayer/schematics/` | Schematics the bots can build from | If you put any there |
| `config/aiplayer/bridge-token.txt` | The token for debugging tools that connect to the body | No: a new one is made. **Show it to no one** |
| `aiplayer/bots/<id>/worlds/<world id>/` | What that bot keeps for one world: memory, to-do list, reminders and watchers, the conversations of both lines, helpers | **Yes**; it is inside the bot's directory |
| `aiplayer/bots/<id>/world.json` | Which worlds the bot has been in, and which one last | With the rest |
| `aiplayer/shared/worlds/<world id>/` | What the squad keeps for one world: the base's methods with their locations and setups (`methods.json`), and your name and rules for the world (`world-settings.json`) | **Yes**; it is inside `aiplayer/shared/` |
| `aiplayer/shared/server-settings.json` | What you set for the whole server: the time zone of the clock the bots read ("This server" on Settings → Player; the machine's zone while unset) | **Yes**; it is inside `aiplayer/shared/` |
| `aiplayer/shared/providers.json` | The model providers of the server, with their keys, and the models saved under each: one list for every bot of the squad, so a provider or model added on one bot's panel is there for all of them. Each bot's own `config.json` keeps only which of them its lines use | **Yes**; it is inside `aiplayer/shared/` and holds API keys |
| `aiplayer/bots/<id>/worlds/adoption-backup/`, `aiplayer/shared/worlds/adoption-backup/` | A copy of the files as they were before the first start with world ids moved them into a world's folder | Keep it while you may still go back to an older version; after that you can delete it |
| `<world save>/aiplayer/world-id` | The world's id, kept inside the save | It goes with the world's backup. Keep it with the save: a save without it gets a new id, and the bots take it for a world they have never been in |

`aiplayer/bots/` and `aiplayer/shared/` hold keys, the ChatGPT sign-in and what the bots remember: don't commit them to git and don't send them to anyone. To remove a squad member for good, delete its `aiplayer/bots/<id>/` directory while the server is stopped; nothing in the program deletes one.

**Worlds** (added 23 Dec 2026; not yet tested in the game). The bots keep what they know about a world with that world, and tell worlds apart by the id in the save, not by the folder's name: renaming, moving or restoring a save changes nothing for them.

- **The server loads a new world** (another `level-name`, a fresh save). The bots start empty there: memory, to-do list, reminders, conversations, the base's methods and "This world" on Settings → Player. Their settings, keys, skins, manuals, feedback book, production plans and logs are the same as before. Both lines are told once that this is another world, and the activity log says so. Nothing of the other world is deleted or moved.
- **The server comes back to an old world.** The bots find everything of that world as they left it, and are told that they are back.
- **The first start after the update.** The files the bots already have belong to the world that is loaded then. Each brain moves its own into `worlds/<world id>/`, and the squad's are moved into `aiplayer/shared/worlds/<world id>/`, once; a copy of each is put into `worlds/adoption-backup/` first and stays there. What you had written as the server's name and rules becomes that world's "This world". You do nothing for this; the brains' logs (`aiplayer/logs/<id>.log`, lines starting with `[world]`) say what was moved. Load the world the bots have been working in for this first start: the files go to whichever world is loaded then.
- **Going back to an older version.** An older version looks for these files directly in `aiplayer/bots/<id>/` and `aiplayer/shared/` and does not see what was moved. With the server stopped, copy them back: from `worlds/adoption-backup/` for the state at the update, or from `worlds/<world id>/` for the current state of one world.
- **A save that lost its `aiplayer/world-id`** gets a new id at the next start, and the bots start empty. What they kept is still in the folder named by the old id: stop the server, write that id into the save's `aiplayer/world-id`, and start again.

## What to know once it's installed

- By default it is invulnerable and doesn't lose hunger; you can turn this off in the panel.
- Emergency stop: an admin runs `/aiplayer stop <name>` to cancel all its tasks, and `/aiplayer despawn <name>` to take it offline. `aiplayer brain stop` ends the leader's brain itself; it stays stopped until `aiplayer brain start` or until a player joins.
- The server commands it may run are whitelisted. By default only `home` `sethome` `delhome` `homes` `spawn` `back` `tell` `msg` `w` `tpa` `tpaccept` `team join` `gtnhteam accept` `gtnhteam deny` `gtnhteam info` `chunks claim` `chunks unclaim` `chunks load` `chunks unload` `chunks info` (the last five claim, give up and chunkload the ServerUtilities chunk it stands in, for the team it is on). To add more, edit `allowedCommands` in `config/aiplayer/aiplayer.json` on the server and restart the server.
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

If you ran an earlier version, where the brain was a separate program started with `pnpm start`: `tools/migrate-managed` in the repository at the tag `v0.5.0` copies its data directories into `<server>/aiplayer/` and prints every step, without changing anything until you pass `--apply`. See [DEPLOY.en.md](DEPLOY.en.md).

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
| `leader.log`: `No dataset is downloaded: … pins none for pack version …` | The server runs a GTNH version this release has no pack data for. Build your own with gtnh-almanac: [PACKDATA.en.md](PACKDATA.en.md) |
| The brain keeps restarting: `… ended by itself after N s (exit code 1) …; starting it again in N s` | The reason is at the end of `aiplayer/logs/leader.log`. The usual one is the next row |
| `leader.log`: `EADDRINUSE` | The panel's port is taken, by another program or by a second server on the same machine. Set another `panelPort` in `config/aiplayer/aiplayer.json` and restart the server |
| A squad member is `failed` | Its brain ended five times in a row within a minute each. Read `aiplayer/logs/<id>.log`, then start it again from the Squad page or with `aiplayer brain start <id>` |
| `… refused to start as it was set up (exit code 78)` | The brain did not get its token from the mod. Restart the server; if it stays, report it with the log |
| Model "Test connection" fails | Service URL, key, model name; behind a proxy, `brainProxy` |
| Claude Code model: `cannot download the Claude Agent SDK` or `integrity mismatch` | registry.npmjs.org cannot be reached, or the file is not the pinned one. The message names the two files and where to put them |
| ChatGPT model: `not signed in to ChatGPT` or `the ChatGPT sign-in has ended (…)` | Sign in on the provider's card in Settings → Models. A sign-in ends after 30 days without use, when you disconnect the app in ChatGPT's settings, or when a copy of its files was used on another server |
| ChatGPT sign-in: "This ChatGPT plan does not include using it in other apps" | The account's plan does not offer plan use in other apps (seen with a Free account). Use an account with a paid plan, or an API key |
| ChatGPT model: `subscription_sharing_usage_limit_exceeded` | Your plan's usage limit, or the cap you set for this app, is reached. ChatGPT → Settings → Usage shows which and when it resets. The brain does not repeat the refused request and sends nothing for five minutes after it; later turns fail the same way until the limit resets. Signing out and in again lifts the five-minute pause |
| ChatGPT model: `subscription_sharing_unsupported_capability … (param …)` | The plan route refuses the named field. If it is one of your model's "extra request parameters", remove it; otherwise report it with the message |
| ChatGPT model: `subscription_sharing_user_not_eligible` | OpenAI does not allow plan use for this account or workspace (for Business, an administrator has to allow the app) |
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
