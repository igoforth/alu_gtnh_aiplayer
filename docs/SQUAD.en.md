# A squad: several bots with a leader

*English translation of [SQUAD.md](SQUAD.md). The Chinese original is authoritative when they differ.*

One bot is one brain process with its own data directory, model settings, memory, to-do list, history and panel. A squad is several such brains that share one folder: one **leader** says who does what, the **members** do it and say how it went. They deal with each other as players do, in whispers and public chat: there is no job system between them. The owner talks to the leader, and can still talk to any member directly.

The game server runs the squad. Its mod starts the leader's brain, keeps each member as a stored **identity**, and starts and ends a member's brain when the leader or the owner asks. At most **6 members** run at once, besides the leader; that number is fixed in the mod, and `maxSubordinates` in its configuration can only lower it.

Code: `store/squad.ts` (the shared file), `agent/squad.ts` (one bot's link to it), `tools/squad.ts`, `squadSection` in `agent/prompt.ts`, `panel/gateway.ts` (one panel for all); tests in `test/squad.test.ts` and `test/gateway.test.ts`. `store/identity.ts` makes a member's config from its identity. A bot in no squad has none of the squad's tools, and its prompt does not mention squads.

## Identities, and what starts and stops a brain

An identity is a member as the game server keeps it: an id that never changes, a name, and optionally a **job** (what it mainly does in the squad, at most 600 characters), a **speaking style** (at most 2,000) and a **skin** (the name of a Minecraft account). Each has its own data directory under the server's `aiplayer/bots/<id>/`, with the mod's `identity.json` in it beside the brain's own files. Up to 24 identities are kept. None is ever deleted by the program: removing one is the admin's doing, in the file manager.

| What happens | What it does |
|---|---|
| The leader calls `summon` with a name, or the owner presses **Start** on the Squad page | The mod starts that identity's brain (`squad.start`). The brain connects, joins the squad and brings its body into the game by itself: its process running means it was summoned |
| `summon` with `new: true`, or **New member** on the Squad page | The mod creates the identity and starts it. Its first start makes its config from the leader's (below) |
| `summon` with `leave: true`, or **Send out** on the Squad page | The mod takes the body out of the game and ends the brain (`squad.stop`). Memory, to-do list and settings stay for the next start |
| The game server stops | Every brain ends with it. The mod remembers which members were running and starts them again with the leader |
| A member's brain ends unasked | The mod starts it again, waiting longer each time; after five quick failures it is marked failed, and a new start tries again |

A stopped member uses no memory and no tokens. A running one is a whole brain (about 350 MB) that spends tokens whenever it thinks. A seventh start is refused, by the tool before it asks and by the mod in any case.

**A new member's config.** On its first start a member has no `config.json`. The brain makes one from the leader's (`AIPLAYER_SEED_FROM` names the leader's data directory): the model providers with their keys, which model each line uses, the owners, the language, the server's name and rules, the limits and the wake settings. To these it adds the identity's name, job, speaking style and skin. The keys are copied from file to file on the host and never go over the Bridge. The panel password is the member's own. The copied name and rules are only what the config holds for a body that reports no world: with world ids, "This world" is a file of the squad's folder that every bot reads (below), so a member has the owner's current name and rules for the world from its first turn and whenever they change, not a copy made once. After that the member's settings are its own: the leader changing a model or a key later changes nothing for a member that exists.

**Model providers** (changed 27 Dec 2026; not yet tested in the game). The providers, their keys and the models saved under each are kept once for the squad, in `providers.json` of the squad's folder; a bot's own `config.json` keeps only which provider and model its work line, its talk line and its helpers use. A provider or model added, changed or removed on one bot's panel is there for every bot within a few seconds. A bot whose `config.json` still holds providers (from before, or copied from the leader when it was made) brings them into the shared file when it starts: the same service (kind, address, key, options) becomes one provider and the same model under it one model, anything else is added beside what is there, and what the bot's lines had chosen follows to where it now is. The file as it was is kept as `config.json.own-providers.bak`. Removing a provider or model that another bot uses leaves that bot on the first model of the provider, or of the first provider, as when its own was removed.

**Changing a member.** `summon` with `job`, `style` or `skin` for a member that exists, and the same on the Squad page, changes it from its next start on: the mod writes the wish into `identity.json` (`pending`), and the brain takes it over once when it starts. What the owner writes on the member's own settings pages stays until the identity is changed again. A skin is looked up at Mojang when the brain starts; when that fails the member starts with the skin it had, and the next start asks again.

**Environment.** The mod sets these for every brain it starts; nobody sets them by hand in a managed squad.

| Variable | Meaning |
|---|---|
| `AIPLAYER_MANAGED` | `1`: the mod started this brain (the token comes on standard input, see `brain/README.en.md`) |
| `AIPLAYER_IDENTITY` | The identity's id; the member writes it into `squad.db`, which is how the leader's panel matches the two |
| `AIPLAYER_DATA_DIR` | The identity's data directory, with `identity.json` in it |
| `AIPLAYER_SEED_FROM` | The leader's data directory, read once to make a new member's config |
| `AIPLAYER_SQUAD_DIR` | The folder all brains of the squad share |
| `AIPLAYER_SQUAD_ROLE` | `leader` or `member` (the default) |

For development and tests a brain can still be started by hand with `AIPLAYER_SQUAD_DIR` and `AIPLAYER_SQUAD_ROLE` and a token in its environment. Such a brain is in the squad's shared folder and whispers like any other, but the mod neither starts nor stops it, and `summon` and `roster` work only for the leader the mod started. The squad is no longer an entry of `config.json`.

A second leader, or a second brain for the same name, stops a brain from starting while the first one is running. A bot is known in the squad by an id kept in its data directory (`squad-id`), not by its name: renamed on the panel or while its brain is down, it is still the same bot. Two bots of a squad cannot have the same name.

## What is shared

| Shared | Each bot's own |
|---|---|
| Who is in the squad, what each is doing, where each one's panel is (`squad.db`, SQLite) | Memory, to-do list, conversations, reminders: each bot's own, and one set per world |
| The ChatGPT sign-in (`chatgpt/`), when models of the ChatGPT kind are used: one account for all, signed in on any bot's panel. Its token is renewed by whichever brain needs it, one at a time (`refresh.lock`), and the others read what was written | Which model each line uses |
| The base's methods (`methods.json`: how the base makes things, its locations and its setups; one per world) and the owner's manuals (`manuals/`, for every world): the leader copies in its own when the folder has none. "This world", the owner's name and rules for the loaded world (`world-settings.json`, one per world). The feedback book (`feedback.jsonl`): each bot's own earlier entries are moved in at its first start, renumbered where a number is taken. Saved production analyses (`production-plans/`): each bot's own are moved in the same way | Model choice and keys (copied from the leader once, when the member is made), limits, speaking style, job, daily token limit |

**Per world, and for every world** (added 23 Dec 2026; not yet tested in the game). When the body reports which world the server has loaded, what the squad shares is split by it. In the squad's folder of the loaded world, `worlds/<worldId>/`: the base's methods with their locations and setups (`methods.json`) and "This world" (`world-settings.json`). Directly in the squad's folder, the same in every world: who is in the squad (`squad.db`), the manuals, the feedback book, the saved production analyses (they hold recipes and rates, no positions), the ChatGPT sign-in, and "This server" (`server-settings.json`: the time zone of the clock the bots read). So a place one bot records as a location is known to all of them in that world, and to none of them in another; a manual holds everywhere, which is why it carries no coordinates. Memory is not shared at all: `remember` is a bot's own working notes, kept per world in its own data directory. The first start that knows a world id moves the squad's existing `methods.json` into that world's folder, once, whichever brain gets there first (the others wait at a lock); the leader's brain then writes what its `config.json` held as the server's name and rules into that world's "This world". Details in `docs/BRAIN_SPEC.en.md`, "Worlds".

## How they talk

Three tools, all the talk line's: `whisper`, and for the leader `summon` and `roster`. Everything else is what any player has.

- **`summon`** `{name, leave?, new?, job?, style?, skin?, say}` starts the member of that name, makes a new one with `new: true`, or sends one out with `leave: true`. Its result says what happened, or why not: no member of that name (with the names there are), a name that exists already, the cap reached, a name the game server refuses (a person has played under it), a runtime that is still being prepared.
- **`roster`** lists every identity the game server keeps: whether it runs, whether its body is in the game, its job and skin, and how many run of the most allowed.
- **Whose decision.** The leader's prompt says that which members run is the owner's decision. A member's prompt shows its job, when it has one.
- **A body from before managed squads** answers `unknown_method`; both tools then say that the mod on the game server is too old to start or stop a member.

- **Whispers.** In a squad, `whisper` to a squad-mate goes out as one `/tell` of up to 4,000 characters with its line breaks, at once (`bot.tell` in the protocol: the body hands it straight to the command system, so it is not held to a chat line or to the pace of chat). To a player it is the ordinary whisper. The receiving bot's talk line reads it as "X, a bot of your squad, whispers to you", exactly where a player's whisper would be, and what it hands to its work line carries the words as they were whispered.
- **Authority.** A member's prompt says that what the leader whispers carries the owner's authority, and that the owner comes first. Members are equals among themselves.
- **Keeping track.** Nothing but the bots themselves remembers what was asked of whom: the prompt tells both sides to use their own to-do list, which already reminds a bot of what is open when it stops.
- **Waking.** A squad-mate's whisper wakes the talk line, at most 20 times an hour per sender. Beyond that it arrives as background, so that two models cannot keep each other going unattended. Whispers from bots outside the squad wake no one, as before.
- **Public chat.** What a squad-mate says in public chat is heard like any other bot's: as background, without waking. The mod queues blocks with a screen (containers, crafting tables, machines, and multiblocks keyed by their controller) in arrival order and holds a machine for a running batch until its products leave or the claim lapses, while raw stocks and materials across containers remain unreserved so bots still coordinate shared stock plans via chat or whispers.
- **A body from before `bot.tell`** sends a whisper to a squad-mate as a player's whisper goes, 220 characters at most, and refuses a longer one with the reason.

## One panel for all of them

The leader's panel shows every bot. The bots of the squad stand in its side bar (on a phone, in a bar at the top), the leader first, each with what it is doing; the one shown has its full card there, the others a small row. Choosing one shows that bot, with all of its pages and settings. The **Squad** page has all of them at once: what each is doing, stopping one or everyone, and a line to the leader. Every member the game server keeps is there, running or not, with its job: **Start** starts its brain, **Send out** ends it, and **New member** makes one from a name, a job, a speaking style and a skin. The leader itself is brought into the game or taken out as before. A bot's own settings have its job (for a member), and say that the game connection is managed by the game server, with nothing to set. The leader's login is enough for all.

How it works:

- What the browser asks about a member goes to the leader's panel as `/bots/<id>/api/…` (`id`: the member's `squad-id`). The leader checks the login and the Origin, then passes it on to that member's own panel and streams the answer back.
- Each member writes its panel's address and a key into `squad.db` when its panel starts; the key is a new one every time. The member takes a request that shows the key as one from its leader. The browser never gets the address or the key, and a member's own login, logout and password are not reachable this way.
- `GET /api/squad` answers `{ squad: { members, managed? } }` on the leader, `{ squad: null }` on any other bot. `managed` is `{ max, running, identities }` from the mod's `squad.list`, without the speaking styles; it is absent when the game is not connected or its mod is from before managed squads. A member's `identity` is the id of its entry there.
- `POST /api/squad/start` takes `{ id, job?, style?, skin? }` or `{ create: { name, job?, style?, skin? } }`, and `POST /api/squad/stop` takes `{ id }`. Both exist only on the leader's panel and go through the leader's connection to the game. What the mod refuses comes back with its reason: 409 `refused`, 404 `no_such_bot`, 400 `bad_request`, 503 `preparing`, 501 `old_body`.
- The bot shown is in the page's address (`?bot=<id>`; none: the leader), and changing it stays on the page: the panel forgets everything it holds about the bot shown before, makes its pages anew, and drops any answer still on its way, so nothing of one bot can end up under another.
- A member whose brain is not running answers 503 `bot_down`; its page says it cannot be reached and recovers by itself.

A member's own panel still works at its own port (in a managed squad, one the system picks on `127.0.0.1`) with its own password: only the leader's needs to be reachable.

## Not there yet

- An identity cannot be renamed or deleted from the panel or by the leader. A member renamed on its own panel keeps its identity's id; the mod's list may still show the old name.
- A job changed on a member's own settings page is not written back to its identity, so the Squad page and `roster` show the job the identity has.
- Daily token limits are per bot; there is no limit for the squad as a whole.
- Nothing waits for a member that is not running: a whisper to it fails, and the sender is told so.
- What was asked of whom is kept only on each bot's own to-do list, and the panel does not show it.
- Sharing per world (above) has not been tested in the game either.
- None of the managed squad has been tested in the game yet: the brain's side is verified against the mock body only.
