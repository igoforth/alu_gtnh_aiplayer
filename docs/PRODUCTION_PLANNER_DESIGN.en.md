# Brain-side production line planning tool: design and delivery criteria

*English translation of [PRODUCTION_PLANNER_DESIGN.md](PRODUCTION_PLANNER_DESIGN.md). The Chinese original is authoritative when they differ.*

## Settled goals

Give Alu (小阿露) a production line calculation tool she can really call: she chooses the recipes, machine types, configurations, targets and constraints; the calculator handles machine load, item/fluid flow rates, power use, loops, byproducts and bottlenecks; she revises the plan based on the results. It does not require the owner to draw a diagram first, it does not drive a client GUI, and it certainly does not depend on the owner being online.

Internally it prefers the upstream English API, the FactoryProject plan format, machine type/setting identifiers and the native calculation results. It does not invent a separate Chinese planning language and does not change calculation identities for the sake of display translation. Planning and explaining to the owner are two layers: the talk line then explains in Chinese, and Chinese names can be added as notes but cannot replace internal identifiers.

The user has authorized completing the design, self-review, implementation and the full verification; ordinary technical trade-offs are decided independently, and only major requirement conflicts or risks are escalated. Everything happens on a separate feature branch, with a merge request when finished; nothing is merged into main, pushed, or deployed to the production server ahead of time.

## Choices

- Reuse the TypeScript calculation implementation maintained by the original author, `jackwrichards/gtnh-factory-flow`, pinned at `e493e36a64d5a226e6110fab8a765ae08c3bf7c5`. Upstream states that its plan solver is a line-by-line port of the same design as the Minecraft side and ships a shared dataset.
- `jackwrichards/gtnh-planner-mod` is pinned at beta.3 `69dd09fe21117d7b8558625dc9556723873942ca`, used for the machine catalog / source semantics and as an independent numeric cross-check. Its Java engine has been tested to run outside MC, but it needs JDK 25; that extra JDK requirement is not brought into the main runtime path of the Node 24 brain.
- No dependence on a Chinese-localization jar, the client, Forge, web accounts, cloud services, React/Next services or a browser. Don't copy the whole release jar, images, sounds or game assets.
- The MIT licenses of the calculation source and the HiGHS WASM allow reuse. Keep the corresponding copyright/license and pinned sources; the production tool section of the README explicitly lists the projects used or drawn on. No need to reinvent the wheel or widen the license investigation.
- During development, pinned tool versions generate an auditable local engine bundle; the runtime files are packaged with the brain release, with no network download and no new routine npm install step. Keep the source provenance, generation command, hashes and list of modifications, rather than delivering only an archive of unknown origin.

## Capability boundaries

1. A planning graph is parameterized recipe nodes and material flows, not a world building plan. This module does not automatically place machines, change circuits, connect pipes, write base build instructions or start body tasks.
2. Recipe search and route choice stay with the model. The calculator only computes the graph it is given; it does not quietly add local recipes or treat external supply as already owned.
3. It complements total_materials: that one computes the material tree for a finite batch, while this computes steady-state output per second, machine capacity and whole-line balance. A one-off inventory count cannot be treated as an unlimited continuous supply.
4. Machine math is kept separate from graph balancing. Reuse the machine rules upstream already implements; when required metadata is missing, the machine type can't be confirmed, or a special process isn't supported, list the gaps explicitly instead of applying a generic multiplier to fake support.
5. All results are static predictions. Machine formation, power/steam supply, real inventory, pipe bottlenecks, protection and actual output still require existing world queries and later execution acceptance checks.

## The workflow a user/model can complete end to end

1. Use find_recipes to choose inputs and processes.
2. Call the planning tool's describe to get the stable signatures, ports, available machine types and parameter descriptions of local recipes; matching does not use Chinese display names.
3. The model builds the graph, connects materials, and sets target rates, input caps, machine caps or exact counts, and shared machine groups.
4. Solve. Read the load, the rounded-up build counts (shared groups cannot be rounded per node independently), inputs/outputs, power use, shortages, forced supply/discharge and assumptions.
5. Change the graph or constraints and recompute; run_program can compare several results. Old plans and results are kept, not overwritten.
6. View the full plan and report in the panel / results, and export structured JSON. An external FactoryProject JSON can be a declared static input, but it is not a prerequisite of the main workflow; this batch does not parse gtnh1 encodings or web share links.
7. Once a plan is settled, the model separately checks the site and calls the existing material/execution tools. Importing, computing and viewing never trigger construction.

## Interfaces and responsibilities (for parallel implementation to follow)

### Engine layer (engine worker)

`brain/src/planner/engine.ts`, with no dependency on PackData or BridgeApi.
- Accepts plain JSON in the upstream FactoryProject shape and calls upstream calculateThroughput (full machine math + plan-mode calculation). It can also export the raw SolveInput for cross-check tests.
- Exposes `PlannerEngine.calculate(project: unknown, options?: {timeoutMs?:number; signal?:AbortSignal}): Promise<unknown>`, `info()`, `close()`. Results keep the full native report; the outer layers must not judge that a target is met from a single solved boolean alone.
- Node worker_threads isolate the CPU work. A solve timeout terminates the worker, and later calls can start it again. Bounded queue, input size and output size limits, with explicit busy/timeout/invalid/error; no silent fallback to a long solve on the main thread.
- HiGHS loading / algorithm fallback status must be visible; it must not claim to be using the pinned engine when that's unknown. Paths are based on import.meta.url, so changes to the release or working directory don't affect locating the WASM.
- Initial default solve limit of 30 seconds, adjustable by config within a reasonable range; a single timeout does not break other brain work. The worker is closed when the application exits.
- The engine interface declarations and usage examples are committed first, so the adapter and tool layers can connect to them. Vendored code is excluded from this project's strict/noUnused checks, but our own wrapper layer must comply.

### Local data adapter and planning model (adapter worker)

`brain/src/planner/model.ts`, `catalog.ts`, `adapter.ts`, `report.ts`; they do not operate on the world and do not manage the panel directly.
- The main input stays the upstream native `FactoryProject` JSON (schemaVersion/recipes/nodes/storages/edges etc.); don't reinvent a second ProductionPlan language. describe converts the selected local recipe refs into records that can go straight into the native project.recipes, and gives the matching FactoryNode templates and machine type/control options; the local source signatures go in separate metadata. The model directly uses the upstream English settings, port handles and constraint semantics. Edges, shared machine groups, targets, supply etc. follow the upstream format; extra checks don't rewrite the original plan.
- describe(refs) gives the local ports (input/output, item id/meta or fluid registry name, amount, probability, ore dictionary / candidates), machine type options, required settings and supported scope; when the same resource has multiple ports, it must be possible to specify one explicitly rather than picking any by name.
- Create local recipe snapshots. A ref is only the line number in the current file; a persisted plan keeps the full signature (handler / inputs and outputs and candidates, fluids, slots, EU/t, ticks, special/circuit, probability, fake). Recomputing a plan bound to local recipes checks the data version/signature and does not silently swap recipes. Upstream/external or model-written native recipes can also be declared calculation inputs, clearly marked declared/unverified and not falsely claimed to match this server; this is a static calculation, and not being bound is no reason to cripple the expressiveness of upstream graphs. A stale local binding by default requires a refresh or an explicit calculation under the old assumptions.
- count-0 molds/catalysts/circuits cannot be treated as continuous consumption flows; list them separately as one-time setup conditions. Ore dictionary entries must be made concrete or explicitly kept as an equivalence class; one possible option must not be treated as already chosen.
- Bind the machine catalog/rules explicitly. Prefer upstream stable profile/map ids and block item id/meta; Chinese names are for display only. Keep upstream parameters and defaults, but state in the results which default model was used, and don't treat the default machine type as something already present in the world. How many ordinary machines/multiblocks can be covered is determined by real models with complete parameters; unknowns must not be guessed.
- Pass FactoryProject and the native results through as unchanged as possible, doing only local source binding, validity and constraint checks. The calculation base units are item/s and mB/s (GT L = mB); upstream view's /tick, /min etc. are handled only by their original meaning, not translated into another unit protocol. Probabilistic products are explicitly expected values, with no guarantee of being collected in short batches.
- Keep the full native English report, and attach a clear status explanation: valid and meets the given targets; still needs external supply / not met; infeasible; missing information / unsupported; calculation failed. Machine load, integer build requirements, flows, power, shortages, external supply/discharge flows, assumptions and diagnostics must not be removed; Chinese is a display note and does not rewrite the algorithm's conclusions.
- Fixed targets and machine caps must not be silently overridden by upstream pin priority; hard capacity constraints must map to a pool / the correct upstream constraint. Unconnected ports are explicitly treated as external demand/discharge, not as free real resources.

### Tools, records and manual (tool worker)

`brain/src/tools/production.ts`, `brain/src/planner/store.ts`, `workspace.ts`, tool entry tests, and manuals/production.md.
- One library function, `production_plan`, added to the existing tool library index, callable by both lines and by the research helpers, rather than adding a row of dedicated always-on tools.
- actions: `describe` (recipes/machine types/ports), `reference` (paged lookup of upstream English types, fields and comments, not limited to the examples), `solve` (a given plan), `read` (saved plans/results, paged by section), `list`, `export` (machine-readable JSON). By default describe requires explicit arguments, and solve never implicitly builds. Integrate with the adapter types; don't implement balancing or machine math again yourself.
- A solve produces an immutable analysis record (plan, resolved recipe snapshots, engine/source versions, report, time, optional parent record). The same plan can be cached by content signature; a modification produces a new record and does not overwrite old results. It is an analysis artifact, not an operation sent to the server; helpers only produce analysis records and don't change existing plans.
- The raw JSON is saved in full; the text given to the model is paged by node/flow/diagnostic, with explicit total/more. Truncating the JSON must not drop the final shortages/warnings. The most important unmet conditions must be in the summary.
- Input IDs/filenames are strictly validated; it doesn't read arbitrary local paths from the caller and doesn't execute instructions in plan comments. Externally shared plans are just data.
- The manual teaches building the graph yourself → solving → adjusting → recomputing, and the differences between inventory and rates, actual machine count and load, input assumptions and real supply; it must not degrade into "please have the owner import a planner file first".

### Main integration

- Assemble PlannerWorkspace and inject it into ToolContext / both lines / helpers; close the engine when the run stops, and include the required static runtime files in the deployment package.
- The panel provides a read-only plan list, full report / JSON download and a simple node/flow display, which can reuse the existing styles; don't bring in the whole Next/ReactFlow site, and don't cram it into the voxel Draft. No complex interactive canvas is needed to deliver the brain tool.
- Keep the README and third-party notices, runtime diagnostics/versions, tool index budget, and public protocol/docs in sync.

## Self-review conclusions

This design directly satisfies "a brain-side tool, AI builds the graph on its own, reliable calculation, independent of the game client". It reuses the upstream calculation module, does not rewrite the math, and does not let the brain manipulate a UI. Data adaptation, the explanation of external supply / unmet conditions, and failure isolation are the main risks, and must be verified through the real tool entry point rather than only proving that one formula computes.

Not doing: automatically searching all recipes and choosing the route for the model, one-click construction of a whole factory, cloud sync/accounts, depending on a player client to solve, or changing GT game mechanics. These are features different from the current tool's role and are not prerequisites for this batch's delivery.

## Implementation wrap-up

- Keep upstream Build/Plan/Solve/Pool; upstream total EU/t, actual average power, integer-machine full-speed power and steam are recorded separately. Machine capacity uses valid upstream pin/pool semantics, rejecting zero pins that upstream would ignore and planning zero seeds that would produce a false zero-power result.
- A shared card requires not just the same machine type: the resolved actual voltage tier, coils and machine configuration must also match. When defaults differ, the model must explicitly choose a common setting; the highest tier is not picked automatically.
- A single input defaults to 8 MiB; expanded sections/edges/ports and the actual LP size each have their own budget. The main thread checks the same budget before preparing, and preparation time counts toward the total deadline. Default 30 seconds, at most 120 seconds; one item runs and two wait. Timeout, cancellation, missing WASM and busy are returned explicitly.
- `reference` lets the model page through the complete English FactoryProject/Recipe/FactoryNode and solver types, so complex upstream parameters aren't dropped just because the examples are simple. It reads only pinned docs, accepts no file paths, and doesn't execute code in them.
- Hot-replacing the recipe library requires restarting the brain: it detects when the loaded source and the current path's identity disagree, and doesn't sign old fd contents as new data. When required data such as NBT / cultures / fusion startup is missing, it explicitly blocks verified local binding; external declarations can still be computed under assumptions.
- The panel only provides viewing, paging and download; records are immutable. A static loop doesn't prove that the startup material already exists; material preparation, logistics, construction and actual operation are still accepted separately by the existing tools.

## Acceptance (the full suite, not replaced by small probes)

- The real upstream calculation engine, with the math not mocked out: ordinary chains, coproduct byproducts, loops/returned material, shared machines, conflicts between machine caps and targets, source supply caps, islands/unanchored nodes, probabilistic outputs and the interpretation of integer machine counts.
- Machine calculation: representative configurations such as normal/perfect overclocking and parallels/coils cross-checked against upstream golden data or the Java native entry point; missing settings / version conflicts are explicitly rejected, without filling in default fake numbers.
- Choose several meaningful recipes from real local packdata and go through the full describe → build graph → solve → read report → change constraints and recompute; without a real model key. A scripted model goes through the same flow via the real brain tool entry point, verifying that the information it gets is enough to take the next step.
- Data version changes, wrong resource connections, non-finite values, timeouts, concurrency/cancellation, reading plans after a restart, WASM/engine availability under the release directory, and still being able to compute with no client / bridge offline.
- Actually view reports and downloads in the panel; clearly separate static calculation from on-site facts. The tool itself must not be able to trigger task.start.
- Deliver after the full test / typecheck / packaging checks and an independent read-only review; fix only real failures and don't lock in wrong old behavior. Finally request a merge, without merging into main automatically.
