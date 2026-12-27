# Telemetry

Opt-in. A brain that has been told where a collector is sends it what the brain already records for its owner, so that what goes wrong across many bots can be found and fixed: the feedback book and the programs the bots write. Without `telemetry.json` nothing is sent, and no release ships one.

Two programs: the sending side is part of the brain (`brain/src/telemetry/`), and the collector is its own service (`telemetry/`, with `deploy/telemetry/compose.yaml`).

## Opting in

Put `telemetry.json` in the folder the squad shares (`<server>/aiplayer/shared/`; a bot in no squad keeps it in its own data folder):

```json
{ "endpoint": "https://collector.example", "token": "…" }
```

The collector's operator issues the token (`register` below); it stands for one install, that is, one server's bots. Every brain reads the file again when it changes, so removing it stops the sending without a restart. What was recorded before opting in is sent too, as far back as the brain still has it.

## What is sent

Every record has the same envelope, one JSON object:

| Field | Contents |
|---|---|
| `schema` | `1` |
| `id` | 8 to 64 characters of `A-Z a-z 0-9 _ -`. The same thing always has the same id, so a record sent twice is kept once |
| `kind` | What the body is: see below |
| `time` | When it happened, milliseconds since 1970 |
| `bot` | The bot's name |
| `version` | `{brain, mod?}` |
| `body` | An object, by kind |

The install is not in the record: the collector takes it from the token.

| Kind | One record per | Body |
|---|---|---|
| `feedback` | line of the feedback book (`feedback.jsonl`) | The line as it stands: `{t: "report", id, report}` for a new entry with its context (what woke the turn, the latest tool calls and results), `{t: "again", id, time}`, `{t: "status", id, time, status}`. In a squad the leader's brain sends the book |
| `program` | finished run of a program a bot wrote (`run_program`, a routine) | `run`, `type` (`program` or `routine`), `name`, `code` (the source), `status`, `ending` (cut at 2,000 characters), `endedAt`, `calls`, `tasks`, `errors`, `value` (what it returned, cut at 4,000 characters), `tools` (per tool: `calls`, `errors`, `ms`), `steps` (the first 400 calls in order: `tool`, `ok`, `ms`, `task?`), `failures` (the first 20 failed calls: `n`, `tool`, `input`, `text`), `logs` (the first 40 lines it logged). What the calls that worked returned is not sent. A run whose file has no end and has not changed for a day is sent with status `cut_off` |

A feedback entry's context can hold what a player said to the bot, and a program's source can hold coordinates and names. Sending to a collector you do not run sends those too.

## How it is sent

`POST <endpoint>/v1/records`, `Authorization: Bearer <token>`, the body newline-delimited JSON (one record a line), optionally `Content-Encoding: gzip`. Limits: 2,000 records and 8 MB a batch as sent, 32 MB decompressed, 1 MB a record.

| Answer | Meaning | What the brain does |
|---|---|---|
| 200 `{accepted, duplicate, rejected: [{id, reason}]}` | Kept. A rejected record was not, and never will be | Goes on after the batch |
| 400, 413 | The batch cannot be read, or is too big | Sends a smaller batch; a single record refused this way is left out |
| 401 | The token is not known, or its install was turned off | Tries again later |
| anything else, or no answer | | Tries again later |

"Later" starts at a minute and doubles up to an hour. A brain sends once a minute, at most 100 records a batch and five batches a source, and a source moves on only when the collector has answered 200, so a collector that is down loses nothing: the files on disk are the queue (`telemetry-state.json` in the bot's data folder says how far the collector has them).

## The collector

Node 24 and Postgres. `telemetry/src/main.ts` applies the migrations in `telemetry/db/migrations/` and listens; it keeps no state of its own. Settings: `DATABASE_URL` (required), `TELEMETRY_HOST` (127.0.0.1), `TELEMETRY_PORT` (28780). `GET /healthz` says whether Postgres answers.

**What it takes.** Each record is checked against a strict schema before it is kept (`telemetry/src/schemas.ts`, zod): only the kinds listed above; in the envelope and in every object of a body, a field that is not named refuses the record; every string and list has a maximum length; names of tools and ids match a pattern; values such as a status are one of a fixed set. A refused record is answered with where it was wrong (`body.steps[0].tool: …`) and never with what it held. The bounds follow what the brain writes, with room for the note it leaves where it cuts a text; a brain that sends a new field or a new kind needs a collector that knows it first.

Two tables: `installs` (id, the SHA-256 of the token, a label, when it last sent, disabled) and `events` (the envelope's fields as columns, `body` as `jsonb`), partitioned by the month of the record's own time, with `(install, id, time)` as the key.

```bash
cd telemetry && pnpm install
pnpm test                                               # the HTTP side against a store in memory
TELEMETRY_TEST_DATABASE_URL=postgres://… pnpm test      # also the store against a real Postgres; it drops the collector's tables in that database first
DATABASE_URL=postgres://… node src/cli.ts register <label> [endpoint]   # a new install: prints its telemetry.json, the only copy of the token
DATABASE_URL=postgres://… node src/cli.ts installs      # who is registered, and when each last sent
DATABASE_URL=postgres://… node src/cli.ts disable <install> [--erase]   # stop taking an install's records; --erase also removes what it sent
DATABASE_URL=postgres://… node src/cli.ts counts        # records kept, by kind
```

`deploy/telemetry/compose.yaml` runs it in a container beside a Postgres on the host, listening on 127.0.0.1; a reverse proxy or tunnel in front gives it its public address.

## Not there yet

Walks, tool errors, task outcomes and turn statistics as kinds; a setting for which kinds to send and how much of each; scrubbing of names and of what players said; a page on the panel; quotas per install.
