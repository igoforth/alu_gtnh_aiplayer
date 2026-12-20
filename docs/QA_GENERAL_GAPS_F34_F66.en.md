# General gaps found in continuous-operation feedback (f34–f66)

*English translation of [QA_GENERAL_GAPS_F34_F66.md](QA_GENERAL_GAPS_F34_F66.md). The Chinese original is authoritative when they differ.*

As of 2026-11-15 04:48, the production feedback book (意见簿) still has 66 entries. This batch checks f34–f66 and does not take titles or model guesses as root causes directly. Development, reproduction and verification all happened on a separate full GTNH instance; no production feedback status was changed, and the production server was not deployed to or restarted.

The user's goal is to fill in general mechanisms and general common sense together: a full inventory, missing materials, insufficient distance/line of sight and the like should first be handled as normal prerequisites, not immediately treated as bugs; but "should have tidied the inventory" must not cover up engine errors such as over-inserting or false success with zero items collected.

## Confirmed and fixed mechanisms

### Quantities, slots and inventory (f36/f42/f43/f55)

- Ordinary slots that can be refilled transfer exactly through native cursor holding / one-at-a-time placement; it no longer inserts a whole stack because there's no free slot to split into, nor clears the pickup shortfall first and then returns a whole stack.
- Output slots that can't be refilled use only real full/half-stack clicks: wanting 2 of 5 where the smallest single take is 3 means taking nothing and reporting the limit; wanting 2 of 4 can take a half stack. With no capacity, missing is kept; moved 0 can't be reported as fully collected.
- When a partial held stack from a drawer needs extra split space, it explicitly reports inventory_full; it doesn't write slots directly or drop items and pick them back up to make up the count.
- Machine outputs are not inferred from "empty slot rejects cobblestone". It reads the native slot declarations where knowable and checks the real acceptable items; an unknown empty restricted slot is conservatively refused by default, or the caller explicitly chooses the slot/fromInputs.
- The merge review caught a reverse regression, which was fixed and tested in game: an empty output slot on an IC2 iron furnace must not let the existing inputs be taken away as if from ordinary storage.

In-game comparison: inserting 2 with a full inventory went from actually 8 to 2, with 6 left on the bot; taking 1 with only 1 empty slot left 4 in the flint chest; the mold chest correctly gave 1; the IC2 iron furnace keeps its inputs by default and only gives them up with fromInputs. Evidence is in `/tmp/aip/gaps3-materials/REPORT.md`.

### Crafting state and recipe semantics (f54/f56)

The old template couldn't be used, a new template failed after one round, and splitting into single rounds also failed. The native crafting table actually accepts the same worn template, so it isn't forbidden by the game, nor is it "the tool display group doesn't take part in crafting". The real cause is that NEI expanded the wildcard into a damage-0 display example, and the local grid lost the native matching constraint.

Only when the product identity/count/NBT, the layout and the other constraints all match does the server restore the durability wildcard that the native recipe explicitly declares, and the real recipe still decides the product in the end; damage is not ignored for all tools across the board. The old meta/durability are kept, and rawDamage/maxDamage and the display range are added; when materials are missing, it can list items it holds whose state doesn't match.

In game, 1 template produced 16 bricks in a row, returned with rawDamage 2; no durability was restored, no return was simulated, and no finished products were handed out. Old data that doesn't match a native constraint still fails under the original constraint.

### Processing monitoring, returning inputs and interfaces (f50/f53)

- A baseline is recorded before inserting, and it observes every tick while inserting, so fast processing that finishes before the GUI closes isn't missed.
- Returning inputs reports the actual result with returnedInputs/inputsNotReturned/returnFailure; being powered and idle is no longer diagnosed as the recipe being definitely wrong.
- When a multiblock lacks an input bus, it can use the controller's own explicit input/output GUI (e.g. the coke oven); without such a GUI it refuses, rather than falling back to writing IInventory directly.

In game, the HV macerator had consumed 256 EU and already sent output elsewhere, yet reported not started / inputs returned; after the fix it records 1 round and 1 new rubber pulp in the adjacent chest. For invalid inputs, the actual returns are listed; when the inventory is really full while returning, it actually returns nothing, 1 not returned, and reports inventory_full. A coke oven with no bus was refused before; after the fix the controller takes 4 and starts, with 4 left in the inventory.

### Construction, approach and complete results (f40/f44/f45/f58/f59/f61/f65, touching f64)

- goto/collect and the six construction actions share dig/climb/maxDrop. The brain explicitly defaults to no extra path digging, no stepping up, and a 3-block drop; the body stays compatible with older calls that omit the parameters. Digging an explicitly named target isn't blocked by dig:false, and restocking/unloading/finishing up don't quietly use wider permissions.
- use gains approach:current, which checks reach and line of sight only from the current real eye position and doesn't walk on failure; when hovering near the target it can click, but if it needs to walk closer and stays in the air for 3 game seconds it fails. use's cumulative approach is 60 game seconds, and a single shared navigation leg is 90 game seconds, to avoid repeated false arrivals on empty paths.
- It doesn't automatically fly, land or turn off equipment; the results and manual remind that flying may keep consuming fuel.
- placed 0 distinguishes reasons such as already matching, an occupying block, or unable to make way; the feedback title "a character is in the way" was not taken as the conclusion.
- The range, time, remainder and reasons of each collection round are written as collectionSweeps snapshots. A later success doesn't overwrite an earlier failure; the old remainingDrops refers only to the last round and doesn't claim to be the current state of all historical drops.

In game, the same hover-near-target case was still "going there" after 8 seconds before, and after the fix completed 1 click in 0.65 seconds; unreachable in the air failed in 3.35 seconds, and current on the back face failed in 0.10 seconds. With the merged version, placing a drawer from the current position kept the position unchanged with the front facing east; with the final navigation version, placing glass while hovering really did place the block. In an enclosed corridor with digging forbidden, two dirt blocks were kept; with it explicitly allowed, it dug 2 and placed 1; a named dig still executes; a 10-block drop is refused by default and only walked down with an explicit 12. Previously an occupying stone block gave a silent placed 0; after the fix it reports the actual obstruction; if it was already dirt, alreadyMatches.

A real counterexample was built specifically for cross-round results: the first round left 4 clay, the test removed it between rounds, and the second round succeeded; before the fix, the first round's evidence was lost in the end; after the fix, both rounds' snapshots and their different times are kept, and the disappearance isn't reported as a pickup.

## Interaction and reference data

| Feedback | Verification and handling |
|---|---|
| f38 drawer orientation | meta doesn't represent Dir. inspect_block gives front/source/placement; a real placement on the east side gives meta0/Dir5/east, without editing NBT directly. After the merge, current explicitly keeping the standing position also passes. |
| f39 prospecting wand | open_screen keeps the item and block, side/hit/sneak context. use's original automatic screen closing remains compatible. Tested: putting in 1 copper ore sample, it's still there after closing and reopening, with no copper ore in the inventory and the wand still at 1. |
| f41 stencil table | The native StencilTable selection message is adapted into the existing controls. Choosing the axe head correctly takes out 1 woodPattern/4, and blank patterns go 3→2; not just listing buttons. |
| f47 vending machine | The original export already had 244 entries; the goods were put under other and missed by the index. Semantics are fixed only for the verified handler. Machine/catalyst uses are independent of ingredient uses, keeping the latter's filtering and paging; a regression where filtering was lost was reviewed and fixed. It provides native static costs / retention conditions / cooldown / unlock rules, without inferring current eligibility. What actually exists is 64 crushed copper ore + 50 artisan coins per unit exchanged for 64 copper ore, with a 1200 real-second cooldown; copper ingots never had this trade. No actual exchange was executed. |
| f49 empty-hand left click | It isn't a downgrade to right click; rather, with no empty hotbar slot, it actually clicked 0 times but was misreported as an old version. Normal inventory number-key slot swapping can free the hand, and left/clicks are reported even when preparation fails. With all 9 hotbar slots full and space in the inventory, it was 0 clicks before and 1 after, with no items gained or lost. |
| f57/f66 units and tool notes | See QA_GAME_CONVENTIONS.en.md: GT L = mB, not mL; fluid pipes use the wrench, and cable tools are separate. The original tooltips are kept, with the correct context attached. |

## Don't falsely claim "every original site is now reachable"

- **f34/f35/f37/f51/f64**: at the time there were 6/9/5/8/2 empty slots respectively, so they can't all be lumped together as a full inventory. The Collector did have a classification gap of "no capacity at all, yet top-level unreachable"; that was fixed with inventory_full and per-stack capacity. Having space but no path should still be refused. remaining adds facts about the item's block and the block above, without inferring from two blocks that the whole path is unsolvable forever.
- **f35**: in the copy of the live world, rebuilding the gravel at the historical coordinates with an empty 36-slot inventory is still unreachable; the drop is in a cavity only one block high, and refusing under no-dig is reasonable. This is a copy plus rebuilt entities, not a historical per-tick restoration. The other historical entities weren't rebuilt one by one, and there's no claim that all underwater/cave/tree-canopy paths are fixed.
- **f52**: clicking a bottom face requires a valid standing position and a reachable face; clicking through the floor wasn't added. Whether the original site had a suitable standing position is still unproven. The new current can explicitly choose a prepared standing position, but doesn't guarantee that a blocked face can be clicked.
- **f60**: two layers of OpenBlocks scaffolding aren't a ladder. With the old body, adding a step next to it was enough to climb to the top normally; it wasn't given a fictional isLadder capability.
- **f61**: the original location has changed in the live copy, so it can't be confirmed that a person was in the way historically; the old body already made way when it really occupied the space itself. The proven problem is that other occupying blocks were silently treated as success.
- **f46/f48/f62**: tilling near water, hoeing far from water and the side effects of pouring water are game mechanics; general common sense was added, and world rules weren't changed. Nor is it claimed that grass definitely grew back naturally in those 44 seconds.
- **f63**: native water filling of an ItemCell requires a block click. In deep water with no solid block under the crosshair, the cell doesn't fill but a bucket can; in shallow water hitting the bottom face, the cell can fill. The note that registry ≠ interaction capability was fixed; no cheat water filling was added.

## Verification scope and delivery

- After the merge, the full brain tests, typecheck and Java build pass; old assertions were updated to match the new explicit movement defaults, the item+block opening style and the accurate results, and wrong behavior wasn't restored to make tests pass. The crafting manual had duplicate examples squeezed out to stay within the 12k body limit.
- Post-merge smoke test of real tools → isolated server body: current drawer facing/position unchanged, item-click context with a persistent GUI, raw damage, GT units, and native vending machine rules coexisting in the same version. The overnight scenarios weren't rerun.
- No real model was called, and script/tool-entry verification is not described as autonomous model planning. The general inventory self-check has been injected, but there's no guarantee the model will tidy up or convert correctly every time from now on.
- Tool list: work 62,053 (cap 62,200), talk 29,519 (cap 29,600); what's new are general options on existing actions, with no new always-on dedicated model tools.
- The old f26 still has no evidence of the historical container contents; this batch doesn't retroactively confirm the root cause of that incident. Production feedback statuses wait until actual deployment and will be handled within the confirmed scope; the whole batch can't be marked resolved indiscriminately.

Local evidence: `/tmp/aip/gaps3-materials/REPORT.md`, `/tmp/aip/gaps3-navigation/REPORT.md`, `/tmp/aip/gaps3-interfaces/report.md`, `/tmp/aip/gaps3-parent/merged-smoke.jsonl` and the corresponding before/after logs. The rerunnable entry points are `brain/test/live-materials.ts` and `tools/live-navigation.py`; run them only in an isolated test world.
