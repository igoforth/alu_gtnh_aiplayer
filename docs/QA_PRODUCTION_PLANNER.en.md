# Brain-side production line planning: implementation and acceptance

*English translation of [QA_PRODUCTION_PLANNER.md](QA_PRODUCTION_PLANNER.md). The Chinese original is authoritative when they differ.*

2026-11-15. Implementation and acceptance are complete; whether to merge awaits the user's decision. Development branch `feat/brain-production-planner`; the code run for this acceptance is `450f1a6`. main / origin/main stays at `3f9a4fd`; the planner was not pushed or deployed, the body was not replaced, and the production game server was not restarted.

## What was delivered

- A `production_plan` library function, callable by both lines, the research helpers and sandbox programs. The model gets upstream Recipe / Node / machine type configuration from local recipes, builds and modifies the upstream English FactoryProject itself, then computes, saves and compares; the owner doesn't have to draw a diagram first.
- `describe / reference / solve / read / list / export`. reference looks up the complete English declarations and comments by type or field, rather than giving only a simple example; the original graph and results don't go through Chinese item-name localization or deletion of unknown fields.
- The upstream TypeScript machine math and balancer, plus HiGHS WASM, run in a brain-side worker, with no dependence on the client, a JVM, web accounts or online downloads. Input / graph size / actual LP matrix have budgets, and cancellation, busy, timeout, missing assets and failure are all clearly distinguished.
- Upstream totals, actual average power use, integer-machine full-speed power/steam demand, targets, shortages, forced supply/discharge, external supply and one-time setup conditions are recorded separately. Calculation results can't pass themselves off as sufficient inventory or a factory already running.
- Immutable analysis records keep the complete original graph, the current binding snapshot, the upstream report, input/runtime file hashes and per-request receipts. The listing reads only compact metadata; details are paged and fully exportable.
- The panel's "Knowledge → Production planning" (「知识 → 产线规划」) view shows machines, power use, flows, targets, diagnostics, sources and raw data read-only, and downloads the complete analysis or the raw plan; there are no buttons to build, issue tasks or modify existing plans.

Sources, authors and MIT licenses are credited in the corresponding section of the root README, in NOTICE, and in the vendor license files. It uses upstream [GTNH Factory Flow](https://github.com/jackwrichards/gtnh-factory-flow) `e493e36a`, the catalog/reference from [GTNH Planner](https://github.com/jackwrichards/gtnh-planner-mod) `69dd09fe`, and HiGHS 1.15.2; it doesn't depend on a Chinese-localized release. Modifications and input/output hashes are in `brain/vendor/gtnh-planner/provenance.json`. The vendor's original bytes are kept unchanged and Git marks these files as vendored/generated; upstream whitespace isn't reformatted.

## Entry points actually run

| Entry point | What was verified | Result and evidence scope |
|---|---|---|
| Upstream calculator | 31 stored inputs plus platline-x4/x10; full solution, alternatives, spares, compared by upstream's 1e-6 rule | All consistent; not just checking a solved flag |
| Machine math | Normal/perfect overclocking at LV/MV/HV, representative machine golden samples; compared with an independent Java no-MC probe | Covered samples consistent; no claim that every special machine on this server has been verified in game |
| Real local packdata → tool | Clay ball → brick, a two-stage clay chain, concrete water amounts, probabilistic byproducts, EBF; describe → build graph → solve → read → change target and recompute | Count-0 molds treated as non-consumed conditions; fluids in mB; probability explicitly a long-run expectation; old records not overwritten |
| Real Lines and Helpers | Scripted model builds graphs through the actual run_program / library function entry points; both lines and a helper each produce records; after a work turn stops, that calculation is cancelled and the next turn can compute again | Real sandbox, real engine and records; the model/game boundary is scripted; no body actions such as task.start |
| Standalone brain process + HTTP model adapter | Fresh data directory, no game token; instruction sent from the panel → local scripted HTTP model → look up English types → look up local recipes → assemble the upstream graph itself → solve → read → export from panel | Actually exercises the whole main assembly and the OpenAI-compatible HTTP adapter, with no real model key and no game client/body connection |
| Release directory | Committed brain packaged with the same exclusion rules as tools/live, node_modules/test/packdata deleted, started from another cwd; pointed read-only at real local packdata | The whole-process flow in the previous row passes on the release copy; WASM, machine catalog, reference docs and licenses complete, no JVM or runtime npm install |
| Panel in a browser | Real Chrome logged into an isolated panel; conflict state, the tail of 28-node paging, power use, full analysis / raw plan download endpoints, 393px narrow screen | Last page 26–28 readable; both downloads contain all 28 nodes, and the analysis also contains the full report; no horizontal page overflow, tables scroll horizontally on their own; HTML style names are treated as text only, with no script/image execution |
| Lifecycle / limits / storage | Cancelling active/queued, deadline, busy, real LP size over the limit, missing WASM, worker recovery, different cwd; reading after restart, invalid IDs/symlinks, corrupt records, full paging, waiting for writes to land on exit | Explicit failures, no degrading to false success; preparation before the main thread is also bound by the same input budget, and preparation time counts toward the total time limit |

### A quantitative example from the release copy

The final standalone-process acceptance used the clay ball → brick recipe from that run's local export (ref `114719` for that run, not an ID stable across exports). The scripted model built the graph after reading the actual tool return values, with a target of 1 brick/s, and the result was:

- Continuous supply: 1 clay ball/s; both the upstream input cap and the output target are met.
- Under the LV configuration, continuous load of 10 machines, build count 10; average 20 EU/t, integer machines at full speed 20 EU/t.
- Source status `local-current`; the report is still `needs-external-supply`, and doesn't say the base already has the materials/mold ready.
- Two local HTTP model calls, 5 actual HiGHS calls, 0 simplex calls, no fallback; the result keeps SHA-256 hashes of the input, runtime and WASM.

This verifies the interfaces, calculation and data path. The flow was orchestrated by a script; **it is not acceptance of "a real model autonomously chose an optimal process for the whole line and built the factory successfully"**.

## Problems caught and fixed in self-review

1. The original tool argument validation dropped native object fields, and result formatting changed English names: now the full JSON is kept only for explicit native payloads, and old tool behavior is unchanged.
2. The upstream schema missed the kind/control fields, and parallel was rounded: validation no longer quietly changes the caller's original graph, and explicit integers / required fields are checked at the boundary.
3. Upstream could still satisfy output with forced supply flow even when the given source was at its cap: the summary must read forced/terminal/source rather than looking only at deficit or the target number.
4. A planning zero seed could produce output while reporting zero power; a zero pin, even with Exactly, could be ignored by upstream: these invalid expressions are explicitly rejected, and a hard limit can't be falsely claimed to be in effect.
5. In a shared card, the default machine type, operating tier, coils, or configuration resolved per recipe may each differ: now the actual resolved configurations are verified to match; the highest tier isn't picked for the model automatically. An explicitly unknown machine type can't quietly fall back either.
6. A special omitted by the GT export is 0, not unknown: upstream's zero heat requirement semantics are restored while keeping the raw snapshot; when NBT instances, cultures, Fusion startup etc. are genuinely missing, it is explicitly restricted.
7. Build keeps nameplate flows while Plan/Solve pre-scale; a steam engine's 0 EU doesn't mean 0 energy use: actual amounts, average vs. full speed, and steam are reported separately by upstream rules.
8. Pool's negative sign, source defaulting to Exactly, and a dormant product 0 can't be guessed from the wiring: upstream's role/target rules are reused directly.
9. The internal ID space of hatch-supply and shared sections could hide inputs or overwrite results: the input boundary rejects reserved spaces/conflicts.
10. After the data was replaced by a rename, the old RecipeBook still held the old fd: the loaded source's identity is detected and a restart is required, without signing the old contents with the new data hash.
11. Preparation work used to happen before the engine's limits/time limit applied: now the same budget and cancellation are checked first, then a bounded snapshot is built, and preparation time is deducted from the total deadline.

The core items above went through independent read-only review, fixes and targeted rechecks; the final recheck found no remaining blockers within its defined scope. Non-consumed conditions still need to be prepared per integer machine and actual configuration; the shared-time calculation doesn't implement recipe/mold switching schedules on site for you, and doesn't count real logistics or switching delays.

## Full checks and reruns

- `npm test`: 951 passed, 0 failed, 0 skipped.
- `npm run typecheck`, the panel JS syntax check, and `git diff --check` pass.
- The vendor directory was rebuilt in a different directory after installing the build tools offline from the pinned lock, and the runtime/catalog/test-support/provenance bytes are identical.
- The always-on tool index and the per-turn tool budget of both lines were not raised; the list of names in the single unknown-tool error only gains the new library function name.
- No mod code was changed, and the body doesn't need replacing; the existing Java/math cross-checks are not described as an in-game factory acceptance for this round.

```sh
cd brain
npm run typecheck
npm test
# any packaged brain directory; works without node_modules or a game connection.
AIPLAYER_QA_BRAIN_ROOT=/path/to/release node --test test/planner-process.test.ts
# optionally also point read-only at that run's local packdata and a valid ref, to go through the local binding path:
AIPLAYER_QA_BRAIN_ROOT=/path/to/release \
AIPLAYER_QA_PACKDATA=/path/to/packdata AIPLAYER_QA_RECIPE_REF=114719 \
AIPLAYER_QA_RECEIPT=/tmp/planner-process-receipt.json \
node --test test/planner-process.test.ts
```

Local evidence: `/tmp/aip/planner-acceptance-all.log`, `planner-final-packaged-process.log`, `planner-final-release-WmCoTM/receipt.json`, `planner-ui-qa/`. The isolated UI service has been stopped and the test tab closed; no production model key was used and no production bot was dispatched to run tasks.

## Remaining boundaries

- What's computed is a static process graph under a pinned-version model. Existing inventory is not continuous supply, loops may need startup material, and actual power/steam/logistics and machine formation must be verified separately.
- When required facts such as NBT, cultures or startup energy are missing, it doesn't pretend to be exact; external declarations can be computed under assumptions but can't falsely claim to match this server.
- It accepts upstream FactoryProject JSON and doesn't parse gtnh1 share encodings or web links; the whole website / client GUI wasn't brought over, and there's no one-click construction.
- The next step is the user's decision on whether to merge. Production deployment is a separate operation and was not performed this time.
