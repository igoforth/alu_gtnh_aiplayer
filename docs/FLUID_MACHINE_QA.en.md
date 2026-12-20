# f26 / f27 / f29: fluid and machine information acceptance

*English translation of [FLUID_MACHINE_QA.md](FLUID_MACHINE_QA.md). The Chinese original is authoritative when they differ.*

## Causes and boundaries

- **f26 (11-13 15:51:02)**: in the log, the large stainless steel fluid cell had only a name, which can't prove it was empty. In the installed ModularUI 2.3.94, `FluidSlotSyncHandler.readOnServer(1)` already goes through native container fill/drain, and GT 5.09.54.265 `MetaBaseItem.fill` supports partial filling. On the test server, the old body code clicked the same output widget with a genuinely empty 32408 cell and took all 10368 mB of rubber in one go. So what is fixed is the gap in contents/capacity information; the current save cannot establish what was filled at the time, and no remote fluid transfer is added.
- **f27 (16:10:32)**: the brain correctly planned a pure-fluid recipe with the mold already present as inputs:[]; the body rejected the empty array. Just removing the rejection would also lead into the pouring path with no input hatch. A separate zero-input observation path is added: it doesn't change circuits, doesn't take the mold, and doesn't call the activity it observes a batch it newly started itself.
- **f29 (16:56:57)**: the local recipe book has only base values. Optional machine/tier was added, calling the installed GT's `EUOverclockDescriber.createCalculator / OverclockCalculator`, the same calculation path as standard single-block NEI; it doesn't copy one formula and pass it off as any machine. With special describers or incomplete multiblock parameters, it explicitly doesn't calculate.

## f28: treating leave as waiting for the whole batch is a call misuse

In the production log at 11-13 16:12:23, routine r13 called `process_items {..., leave:true}` at the end of its loop but recorded the return as "chemical reactor waiting" (“反应釜等待”), then went into the next round of fluid draining. The ed455c9 manual at the time of the incident already said plainly "with leave, drop it off and go" (“带 leave 是放下就走”) and "the task ends as soon as the machine starts working" (“机器一开工任务就结束”); the current semantics are unchanged. This is not a failure of the wait action; no new prompt rule is added, and leave is not quietly redefined to wait for processing to finish. The previous routine being blocked by f27's zero-input restriction is context; what this patch fills is that gap, and it distinguishes observing existing processing, actually collecting output, and starting a new batch. It has not been proven that the model won't pick leave wrongly again in future.

## What was tested

In-game entry point: `brain/test/live-fluid-machine.ts`, a real brain process, a scripted model on 127.0.0.1, and the worktree's own test server; no real model key. The script sets up test scenes around (10,100,10) and runs only in a test world that can be cleaned up.

- Same chemical reactor with 10368 mB of rubber, same kind of 64000 mB large cell: an empty container accepts 10368; one that already holds water refuses mixing; one full of the same fluid accepts 0; one with 60000 of the same fluid accepts 4000. Repeated read-only queries don't change the real container; the amounts on the machine side and the cursor side match.
- Rubber sheet in a real MV solidifier: the base 8 EU/t, 32 ticks (1.6 seconds) is unchanged; the query predicts 32 EU/t, 16 ticks, and the running machine's own mEUt/maxProgress is also 32/16.
- Calling `process_items recipe:208950 rounds:63 moldInside:true` with the mold already present, 9072 mB of rubber, and the machine already running: 3 sheets were already there on arrival, 60 rounds were observed completing, and 63 sheets were actually collected; `startedByTask:false`, without the original rounds/made, and the mold stays in the input slot.
- Output slot already holding 5 sheets when only 2 are wanted: the existing general pickup path would first Shift-take 5 and then try to put the excess back into the input slot; the in-game regression caught the over-collection. Observation mode now uses only native full-stack/half-stack clicks: the smallest single take is 3, so all 5 sheets stay in place, and it fails explicitly with invalid + pickupLimited:{minimum:3,wanted:2} instead of waiting idly.
- Output slot holding 4 sheets when 2 are wanted: the right-click half stack succeeds, collecting 2 and leaving 2 in place; observedRounds is 0 and the mold doesn't move.
- Machine actually using an ingot mold to make rubber bars, while rubber sheets are requested: fails with invalid, doesn't count a different recipe as done, and the ingot mold stays in place.
- Overclock query on a multiblock blast furnace: returns unknown furnace temperature/parallels/amperage/multiplier etc., and returns no predicted ticks.

Local regression: `brain/test/fluid-machine.test.ts` checks from the tool entry point that actual container contents are visible, the zero-input plan and collection counts, the separate existing/observed/collected columns, and that machine predictions are kept apart from base values. Temporarily removing the container display or the overclock result attachment makes the corresponding checks fail; the fix has been restored. The body over-collection regression failed before bounded clicks were enabled and passes after.

Delivery checks: `npm test`, `npm run typecheck` and `tools/gradle build -q` all pass. The test server was stopped normally via RCON; nothing was deployed to the production server, and the feedback book (意见簿) entry has not been marked as handled.

## Not yet proven, and remaining limits

- There is no evidence that pins down the real contents of that container at the time of f26; this is not a confirmation of a defect in the original operation.
- In zero-input mode, rounds is a conversion from the expected collected quantity, not proof of batch ownership or of production completing. Output sent elsewhere, and processing finished before observation started, are not back-calculated. This mode doesn't automatically collect from output chests. When a non-leave collection target isn't fully collected, idle and timeout both fail and keep the shortage details.
- Bounded pickup is used only in this zero-input observation path; this batch makes no claim to fix the "take the whole stack, then put the excess back" behavior of other older `withdraw` / `process` with inputs, which should be handled as a separate case. There is no direct slot editing, event bypassing, or dropping and picking back up.
- Non-GT machines don't support zero-input observation; multiblock observation and spanning several output buses have not been accepted in game yet. NEI special calculations beyond standard single blocks, parallels, and recipes changing dynamically midway have not had comprehensive in-game coverage.
- This script does not replace acceptance of planning by a real model.

## Tool list

No new model tools. Adding machine/tier to find_recipes adds 340 characters to each line; the empty-input/expect description for process_items adds a net 32. work 58,299 → 58,671, cap 58,700; talk 29,039 → 29,379, cap 29,400. The main integrator rechecks everything after merging the other workers.

## Local evidence paths (not in Git)

- `/tmp/aip-fluid2/`: GT/MUI javap checks, build/test logs, the mutation check `mutant.log`.
- `/tmp/aiplayer-fluid-machine-JziVbU/`: four container kinds succeeded in game; then the first solidifier GUI wasn't stable yet and the driver read slots too early and failed; waiting for the real GUI was added afterwards.
- `/tmp/aiplayer-fluid-machine-cPupDd/`: MV prediction vs. actual, 63 sheets passed in game; the extra 5-sheet fixture afterwards ran short of power, which was not counted as a product failure.
- `/tmp/aiplayer-fluid-machine-IFFuFv/`: before the bounded-click fix, evidence of the failure where wanting 2 of 5 actually took 5.
- `/tmp/aiplayer-fluid-machine-v9y4Tm/`: after bounded clicks, 2-of-5 safely refused and 2-of-4 succeeded; the later wrong-recipe fixture initially used the wrong mold meta and was changed to 32306, confirmed by query.
- `/tmp/aiplayer-fluid-machine-gW8xUR/`: real ingot-mold wrong-recipe rejection, multiblock unknown parameters passed.

Every directory has the transcript, the real brain log and `logs/runs/routine-*.jsonl`. The script supports `--only-process`, `--only-limit` and `--only-wrong` to rerun only the relevant scenarios instead of the whole suite every time.

## Follow-up review: stopping observation is not the same as finishing collection

The main integrator pointed out that two observation stops in the first version still called done: although requestedOutputsCollected:false was set, when the machine went idle or timed out without the expect target fully collected, it still emitted a successful task. The follow-up fix unifies the wrap-up: when a non-leave expect target isn't met, it fails with invalid and adds missingOutputs and stopReason (machine_idle / wait_limit / pickup_limited), keeping the outputs already collected. Pure observation with an empty expect, and leave snapshots, are still allowed to be done.

Before switching output buses, pickupLimited is saved first (together with that bus's coordinates); if it still isn't made up at the end, it fails with the saved reason, so switching trips doesn't lose the evidence before a retry. It can succeed when another bus makes up the amount; spanning multiple buses still hasn't been accepted in game.

Targeted in-game run `node test/live-fluid-machine.ts --only-shortfall`:
- Before the fix, `/tmp/aiplayer-fluid-machine-HI8mGq/`: 1 sheet already present, 2 requested; it got 1 and still reported done, failing the target check.
- After the fix, `/tmp/aiplayer-fluid-machine-yGxyMJ/`: the same scenario failed, with outputs 1, missingOutputs 1, stopReason machine_idle; requesting 63 sheets with a 5-second limit failed, actually took 8, missing 55, stopReason wait_limit; pure observation with no expect and leave snapshots still report done, and neither falsely claims production completed.
- Only the new target scenarios and the fluid-machine/controls/recipes related tests, typecheck and gradle build were run, all passing, and the test server was stopped normally; the full in-game scenario suite and the full npm suite were not rerun. Logs: `/tmp/aip-fluid2/shortfall-*.log`.
