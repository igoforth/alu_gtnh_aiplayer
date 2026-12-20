# f31: digging a path when picking up drops from a lake bed

*English translation of [QA_COLLECT_F31.md](QA_COLLECT_F31.md). The Chinese original is authoritative when they differ.*

## Findings

Production server log `activity-2026-11-13.jsonl`:

- 18:51:47, `dig_blocks` named 6 clay blocks; task `tmweshp9u` dug 6 blocks and finished, reporting no extra path digging.
- 18:52:05, `collect_items {x:-448,y:61,z:111,radius:6}` started task `tmweshp9v`.
- 18:52:47, `done`, `pickedUpStacks:1`, but `dugOnTheWay` was 20 grass/dirt blocks, with the feet at `(-448,58,111)`; the inventory had 11 clay, and later observation showed 13 more clay nearby.
- The second collect dug another 2 dirt, `pickedUpStacks:0`, and still reported done.

The problem here isn't only "item pickup allows path digging by default":

1. The Collector uses the map goal `Goal.near(item's block, range=0)`. It requires walking into **the item's column**, yet allows a foot height difference of ±2. The integer ±2 is neither the real pickup range nor does it allow swimming up from the side: for example, a drop measured at y60.78, with feet at y58, the collision box plus pickup range only reaches y60.3 and still can't pick it up; approaching underwater from the side, on the other hand, can.
2. The original pathfinding treated only a water surface with "water at the feet, air at the head" as a standing spot, with no movement up or down a water column; when following a path, entering water always pressed jump. After failing to find a suitable pickup position, it would try to dig the terrain instead of swimming over from an adjacent water block.
3. `target.isDead` was counted as picked up. Items also die when merged, despawned or taken by someone else. And after an unreachable target was skipped, CollectTask was unconditionally `done`.

In GTNH, drops move/float up; that's also why just putting a drop in an ordinary empty pool can't be claimed as a reproduction. In the copy of the live production save, the relevant layers are mud at y60, clay at y61, and water or mud at y62, and a drop under adjacent cover settles at y60.78. There is no historical per-tick record of the target, so **it is not proven how each path among the historical 20 blocks was chosen**.

## Changes

- The pickup Goal follows the actual MC 1.7.10 query: the player collision box expanded by 1 horizontally and 0.5 vertically, intersected with the item's collision box; at runtime it judges using the actual player position, not the rounded foot block. If the drop moves more than half a block, it re-plans the path.
- The Collector may plan underwater adjacent blocks and up/down movement in water columns. While following, it presses jump or releases to sink according to the target height, instead of always floating up. Ordinary goto etc. do not enable this underwater mode; the original water surface routes and stair/ladder logic are unchanged.
- The successful pickup count comes from **FML `PlayerEvent.ItemPickupEvent`**, not the cancellable Forge pre-pickup event. Items still within range are all listed in `remaining`, and any remainder means failure; when a target disappears with no confirmed pickup and no same-kind stack nearby to continue picking up, it reports `interrupted`.
- `collect` gains `dig` / `climb`. When older body calls omit them they remain true/true; the brain's `collect_items` explicitly passes false/false by default, and the model can turn them on. `dig:false` doesn't dig even for the old step-up, and `climb:false` doesn't place new step blocks. Normal digging/stepping up is not banned across the board.
- For a non-invulnerable player, when underwater air drops below 80 ticks it stops collecting with `interrupted`, stating it is still underwater and has not returned to the surface. This is not an automatic lifesaving strategy; actual death is still interrupted by the existing task driver.
- Tool list: work grows by 161 characters, 58,299 → 58,460; with the main integrator's agreement, this branch's cap is 58,600. talk is unchanged.

## In-game verification

Entry point: `brain/test/live-collect.ts`, real brain `src/main.ts` → local scripted model → real GTNH body. No real model API was used. The test server uses only this worktree's `tools/local.env` (game 10286, RCON 25577, bridge 25592).

The fixed scenario `--pond` rebuilds the test world at `x -452..-444, y56..65, z108..114` and clears the existing scattered items on this isolated test server. It is not an operation on the production server. A drop of 24 clay sits under adjacent cover on the mud lake bed; the actual inventory, drops, task results and a block-by-block before/after comparison of the lake bed are checked.

```sh
cd brain
node test/live-collect.ts --pond --terrain --out /tmp/aip/collect2-covered-final.json
node test/live-collect.ts --pond --out /tmp/aip/collect2-covered-default.json
node test/live-collect.ts --pond --blocked --out /tmp/aip/collect2-covered-blocked.json
node test/live-collect.ts --pond --lost --out /tmp/aip/collect2-covered-lost.json
```

- **Before the change, same fixed scenario**: the old body, with digging/stepping up explicitly allowed, got the 24 clay in about 60 seconds but dug an extra 6 dirt; acceptance failed on `dugOnTheWay=6`. Evidence: `/tmp/aip/collect2-covered-before.json` and the `.log` of the same name. This is a real failure of the old implementation, not a mock proving itself.
- **After the change, digging/stepping up allowed**: collected all 24 clay in about 1.4 seconds, with 0 dug/placed; the dirt, stone, clay and mud in the world comparison are all unchanged. The wrong route isn't being hidden by banning digging.
- **After the change, default no digging and no stepping up**: likewise collected all 24 clay with terrain unchanged. The tool arguments the scripted model actually sent didn't include dig/climb, and the body received false/false.
- **Compatibility with old body calls**: `--terrain` also sends a collect directly to the body with dig/climb omitted; the second batch of 24 clay also goes into the inventory, result done, with no extra path digging.
- **Ordinary water surface goto**: starting at the liquid surface and walking to another water block: done, no extra path digging; the unrelated stair/ladder suite isn't rerun.
- **Unreachable**: with the target walled in, the 24 clay stays in the world, inventory 0, dug 0; `failed/unreachable`, message `items remain; see their positions and reasons`; `remaining` carries the item, count, actual coordinates and `unreachable: no way to get there`.
- **Target disappears**: the drop is removed from this test world during pathfinding, inventory 0, pickup count 0; `failed/interrupted`, message `an item target disappeared without a confirmed pickup`, `disappearedTargets:1`, with no false pickup report.

The output JSON keeps the full text the scripted model saw, task results, position/drop samples, and before/after terrain. General check logs: `/tmp/aip/collect2-npmtest.log`, `collect2-typecheck.log`, `collect2-final-build.log`. `npm test`, `npm run typecheck` and `tools/gradle build -q` pass.

## Not proven / remaining

- After restoring the 6 clay and the 22 dirt recorded in the incident in the copy of the live save, replaying dig → collect with the old body dug 1 extra grass and did not reproduce the exact historical 20 blocks. The fixed scenario proves the same class of wrong route and its fix; it doesn't claim to restore all the drop entities, random motion and every pathfinding step from that time.
- Ordinary goto **starting underwater** may still go around via the shore and dig dirt: the test initially waited idly for 300 ms after teleporting at the liquid surface, the player sank first, then goto was issued, and 1 extra dirt was seen being dug. This is recorded separately as an old problem; this change only enables underwater mode for pickup and does not make "all in-water pathfinding fine".
- The low-air stop condition is guarded in code, but this in-game test didn't drain a non-invulnerable player's air; the existing respawn/interruption after underwater death wasn't retested either. No strategy for automatically returning to the surface was designed.
- The rule allowing terrain changes midway with progress ≥ 8 blocks wasn't changed; there's no evidence attributing this incident to that threshold, and navigation wasn't rewritten in passing.
- Not deployed to the production server, feedback f31 not marked as handled, and not accepted with a real model.
