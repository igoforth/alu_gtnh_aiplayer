# A squad: several bots with a leader

*English translation of [SQUAD.md](SQUAD.md). The Chinese original is authoritative when they differ.*

One bot is one brain process with its own data directory, model settings, memory, to-do list, history and panel. A squad is several such brains that share one folder: one **leader** says who does what, the **members** do it and say how it went. They deal with each other as players do, in whispers and public chat: there is no job system between them. The owner talks to the leader, and can still talk to any member directly. The body (the mod) already runs several bots at once (`maxBots`, 4 by default) and needs no change.

Code: `store/squad.ts` (the shared file), `agent/squad.ts` (one bot's link to it), `tools/squad.ts`, `squadSection` in `agent/prompt.ts`, `panel/gateway.ts` (one panel for all); tests in `test/squad.test.ts` and `test/gateway.test.ts`. A bot in no squad has neither tool, and its prompt does not mention squads.

## Setting it up

For each brain, set the folder and the role, in `config.json` (`squad: { dir, role }`) or in the environment. They are read at start-up; `dir` is relative to `brain/`, and an empty one means no squad.

| Variable | Meaning |
|---|---|
| `AIPLAYER_SQUAD_DIR` | The folder all brains of the squad share. All of them run on the same machine |
| `AIPLAYER_SQUAD_ROLE` | `leader` or `member` (the default) |

Every brain also needs its own `AIPLAYER_DATA_DIR`, `AIPLAYER_PANEL_PORT` and bot name. A second leader, or a second role for the same name, stops the brain from starting while the first one is running.

A bot is known in the squad by an id kept in its data directory (`squad-id`), not by its name: renamed on the panel or while its brain is down, it is still the same bot. Two bots of a squad cannot have the same name.

## What is shared

| Shared | Each bot's own |
|---|---|
| Who is in the squad, what each is doing, who is called into the game (`squad.db`, SQLite) | Memory, to-do list, conversations, reminders |
| The base's methods (`methods.json`) and the owner's manuals (`manuals/`): the leader copies in its own when the folder has none. The feedback book (`feedback.jsonl`): each bot's own earlier entries are moved in at its first start, renumbered where a number is taken. Saved production analyses (`production-plans/`): each bot's own are moved in the same way | Model choice, limits, speaking style, daily token limit |

## Coming into the game

A member's brain can wait outside the game: it uses memory (about 350 MB) but no tokens. The leader calls it in with `summon` and sends it out with `leave: true`; its tool says to do so when the owner asks. The member's brain does it, exactly as "Go online" and "Go offline" on its panel would, and tries again every 30 seconds when it fails. The leader cannot start a brain that is not running.

A member outside the game hears no whisper, and nothing waits for it: the leader calls it in first.

## How they talk

Two tools, both the talk line's: `whisper`, and for the leader `summon`. Everything else is what any player has.

- **Whispers.** In a squad, `whisper` to a squad-mate goes out as one `/tell` of up to 4,000 characters with its line breaks, at once (`bot.tell` in the protocol: the body hands it straight to the command system, so it is not held to a chat line or to the pace of chat). To a player it is the ordinary whisper. The receiving bot's talk line reads it as "X, a bot of your squad, whispers to you", exactly where a player's whisper would be, and what it hands to its work line carries the words as they were whispered.
- **Authority.** A member's prompt says that what the leader whispers carries the owner's authority, and that the owner comes first. Members are equals among themselves.
- **Keeping track.** Nothing but the bots themselves remembers what was asked of whom: the prompt tells both sides to use their own to-do list, which already reminds a bot of what is open when it stops.
- **Waking.** A squad-mate's whisper wakes the talk line, at most 20 times an hour per sender. Beyond that it arrives as background, so that two models cannot keep each other going unattended. Whispers from bots outside the squad wake no one, as before.
- **Public chat.** What a squad-mate says in public chat is heard like any other bot's: as background, without waking. That is how a bot says which machine, chest or stock it is using; nothing in the game or the program reserves it.
- **A body from before `bot.tell`** sends a whisper to a squad-mate as a player's whisper goes, 220 characters at most, and refuses a longer one with the reason.

## One panel for all of them

The leader's panel shows every bot. The bots of the squad stand in its side bar (on a phone, in a bar at the top), the leader first, each with what it is doing; the one shown has its full card there, the others a small row. Choosing one shows that bot, with all of its pages and settings. The **Squad** page has all of them at once: bringing each into the game or taking it out, stopping one or everyone, and a line to the leader. The leader's login is enough for all.

How it works:

- What the browser asks about a member goes to the leader's panel as `/bots/<id>/api/…` (`id`: the member's `squad-id`). The leader checks the login and the Origin, then passes it on to that member's own panel and streams the answer back.
- Each member writes its panel's address and a key into `squad.db` when its panel starts; the key is a new one every time. The member takes a request that shows the key as one from its leader. The browser never gets the address or the key, and a member's own login, logout and password are not reachable this way.
- `GET /api/squad` answers `{ squad: { members } }` on the leader, `{ squad: null }` on any other bot.
- The bot shown is in the page's address (`?bot=<id>`; none: the leader), and changing it loads the page afresh, so nothing of one bot can end up under another.
- A member whose brain is not running answers 503 `bot_down`; its page says it cannot be reached and recovers by itself.

A member's own panel still works at its own port with its own password, and can stay on `127.0.0.1`: only the leader's needs to be reachable.

## Not there yet

- `squad` cannot be set on the panel.
- Daily token limits are per bot; there is no limit for the squad as a whole.
- Nothing waits for a bot that is outside the game or whose brain is down: a whisper to it fails, and the sender is told so.
- The leader cannot stop a member's body; the owner can, on the panel.
- What was asked of whom is kept only on each bot's own to-do list, and the panel does not show it.
