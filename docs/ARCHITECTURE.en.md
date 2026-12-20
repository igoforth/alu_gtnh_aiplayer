# Architecture

*English translation of [ARCHITECTURE.md](ARCHITECTURE.md). The Chinese original is authoritative when they differ.*

Goal: an AI player on a GTNH server that works by survival rules (leveling ground, digging, filling, building, hauling) and keeps going whether or not the owner is online.

```
┌──────────── Minecraft server process ─────────┐        ┌──────────────── brain process (brain/) ─────────────────┐
│  mod/  "body"                                 │        │                                                         │
│                                               │  TCP   │  bridge client ── tools                                 │
│  AI player entity (a real EntityPlayerMP)     │  one   │        │                  │                             │
│  action layer: pathfinding, dig, place, chests│  JSON  │        ▼                  ▼                             │
│  task layer: goto / flatten / fill / haul …   │◄──────►│   agent loop  ──────►  model call layer (llm/)          │
│  perception: status, terrain scan, chests,    │  per   │   event → one turn     OpenAI-compatible /              │
│              chat                             │  line  │   of decisions         Anthropic-compatible             │
│  bridge server (listens on localhost only)    │        │        │                                                │
└───────────────────────────────────────────────┘        │   memory, history, config (local files)   web panel     │
                                                         └─────────────────────────────────────────────────────────┘
```

## Division of labor

- **The body doesn't understand language; the brain doesn't touch the world.** The body only executes deterministic actions and tasks; the brain observes and gives orders only through the methods in `docs/PROTOCOL.md`.
- **Anything that takes time is a task.** Once the brain starts a task, that turn of decisions ends; when the task finishes, the body sends an event and the brain wakes up again. No model calls are spent while the bot is working.
- **The body can finish the job on its own.** The task queue is stored in the world save, so if the brain crashes, the model API goes down, or the server restarts, tasks already issued carry on regardless.
- **Act by player rules.** Mining goes through the vanilla mining flow (time, tool durability and drops all count as normal), placing needs a face to attach to, actions have a reach distance, and items come from the inventory and chests.
- **Changing the brain doesn't restart the game.** Prompts, models and decision logic all live in the brain process.

## Layers inside the brain

| Layer | Responsibility | Not allowed to |
|---|---|---|
| `llm/` model call layer | Translates a unified "messages + tools" request into one vendor's API and parses the response back; retries, timeouts, usage accounting | Know about Minecraft or the agent |
| `agent/` loop | Receives events, assembles context, calls the model, executes tool calls until the turn ends; step and budget limits; history compaction | Send HTTP directly, or read/write the socket directly |
| `tools/` tools | The definition of every action the model can use (name, parameter schema, execute function), calling the bridge internally | Contain strategy |
| `bridge/` | Protocol client: connect, reconnect, requests, event stream | – |
| `panel/` | The web panel and its HTTP API | – |
| `store/` | Persisting config (including keys), memory and history to disk | – |

Adding a new model API = adding one adapter file in `llm/` and registering it; the agent loop doesn't change.

## Repository layout

```
mod/         Forge 1.7.10 server-side mod (official GTNH template)
brain/       brain service (TypeScript / Node)
docs/        architecture, protocol, run logs
tools/       development scripts (build, test server, bridge debugging)
testserver/  full GTNH test instance, not checked in
```
