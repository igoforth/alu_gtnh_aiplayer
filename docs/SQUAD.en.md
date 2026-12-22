# A squad: several bots with a leader

*English translation of [SQUAD.md](SQUAD.md). The Chinese original is authoritative when they differ.*

One bot is one brain process with its own data directory, model settings, memory, to-do list, history and panel. A squad is several such brains that share one folder: one **leader** gives out jobs, the **members** do them and report back. The owner talks to the leader, and can still talk to any member directly. The body (the mod) already runs several bots at once (`maxBots`, 4 by default) and needs no change.

Code: `store/squad.ts` (the shared file), `agent/squad.ts` (one bot's link to it), `tools/squad.ts`, `squadSection` in `agent/prompt.ts`; tests in `test/squad.test.ts`. A bot in no squad has none of the tools, and its prompt does not mention squads.

## Setting it up

For each brain, set the folder and the role, in `config.json` (`squad: { dir, role }`) or in the environment. They are read at start-up; `dir` is relative to `brain/`, and an empty one means no squad.

| Variable | Meaning |
|---|---|
| `AIPLAYER_SQUAD_DIR` | The folder all brains of the squad share. All of them run on the same machine |
| `AIPLAYER_SQUAD_ROLE` | `leader` or `member` (the default) |

Every brain also needs its own `AIPLAYER_DATA_DIR`, `AIPLAYER_PANEL_PORT` and bot name. A second leader, or a second role for the same name, stops the brain from starting while the first one is running.

A bot is known in the squad by an id kept in its data directory (`squad-id`), not by its name: renamed on the panel or while its brain is down, it keeps its jobs, messages and claims. Two bots of a squad cannot have the same name.

## What is shared

| Shared | Each bot's own |
|---|---|
| Jobs, messages about them, claims, who is in the squad (`squad.db`, SQLite) | Memory, to-do list, conversations, reminders |
| The base's methods (`methods.json`) and the owner's manuals (`manuals/`): the leader copies in its own when the folder has none | Model choice, limits, speaking style, daily token limit |

## Coming into the game

A member's brain can wait outside the game: it uses memory (about 350 MB) but no tokens. The leader calls it in with `summon` and sends it out with `leave: true`; its tool says to do so when the owner asks. The member's brain does it, exactly as "Go online" and "Go offline" on its panel would, and tries again every 30 seconds when it fails. The leader cannot start a brain that is not running.

What is sent to a member outside the game waits until it is in. One that went offline by itself (automatic presence) comes back for a job by itself.

## Jobs

1. Either line of the leader gives a job with `assign_job`, under a codename it picks (no two open jobs share one). It goes straight to the member's **work line**; the member sees only that text.
2. The member reports with `report_job`: `progress` (background for the leader), `question` (wakes the leader), `done` or `failed` (ends the job and wakes the leader). What comes back goes to the leader's line that gave the job, or last wrote about it.
3. The leader answers with `job_message` and takes a job back with `cancel_job`; `stop: true` also stops everything the member's body is doing.

- A member that stops while a job is open and not waiting for an answer is reminded of it, in the same way and at the same pace as of open to-do items.
- Messages wait in the file until the brain they are for has taken them, so nothing is lost while a brain restarts. A message may arrive twice if a brain dies at the very moment it takes it.
- When the member's model interface fails, the leader is told (at most every 30 minutes). When a member with open jobs has had no running brain for a few minutes, the leader is told once.
- Questions and answers about one job wake the other side at most 20 times an hour. Beyond that they arrive as background, so that two models cannot keep each other going unattended.
- What the work line leaves after a leader's job does not wake its own talk line: the leader has the result already.

## What the players hear

Orders and reports travel through the shared file, out of sight. The tools that send them also take `say`: one short line the bot speaks in public chat in the same call, in its own speaking style, calling the job by its codename. It costs no extra model call; an empty `say` is silent. If the body is offline the order still goes out, and the result says the line was not spoken.

How they sound is set only by each bot's speaking style (panel, Settings): the tools and the prompt add no flavour of their own. For example, a style can say: "Name operations after the night and its creatures. When you give an order or report, say only the gist and leave the rest to the dossier, the sealed orders or the statement of work."

The bots do not read each other's lines back: chat from the squad's own bots is kept in the chat log and the activity log, not in the conversation. The work line, which otherwise never speaks, gets the bot's speaking style for this.

## Claims

`claim` marks a machine, a chest, an area or a stock of material as in use. Another bot claiming the same name is refused and told who has it. Claims are only a note: nothing in the game is locked, and two different names for the same machine do not collide. A claim made for a job goes when the job ends; the leader can release anyone's.

## Not there yet

- The panel does not show jobs or claims, and `squad` cannot be set there.
- Daily token limits are per bot; there is no limit for the squad as a whole.
- Members cannot write to each other; what one needs from another goes through the leader.
