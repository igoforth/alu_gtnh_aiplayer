# Game units, inventory preparation and general self-checks (f46/f48/f57/f62/f66)

*English translation of [QA_GAME_CONVENTIONS.md](QA_GAME_CONVENTIONS.md). The Chinese original is authoritative when they differ.*

This batch comes from feedback during continuous operation of the production server at 794836d. The goal is not only to fix actions, but also to fill in information that makes it easy for the model to apply real-world common sense, or to treat ordinary game difficulty as a malfunction. No production server config, feedback status or game rules were changed.

## f57: mB is not mL, and GT's L should not be multiplied by an extra 1000

The "self-correction" in the feedback doesn't hold: a small wooden fluid pipe is rated at 200 L/s, which corresponds to 200 mB/s, not 200,000 mB/s. mB is millibucket (a thousandth of a bucket), not millilitre; 1 bucket = 1000 mB = 1000 GT L.

Checked against the installed `gregtech-5.09.54.265.jar`, rather than derived from real-world volume units:

- `LoaderMetaPipeEntities.registerFluidPipes`: the `mCapacity` of the small, normal and large wooden pipes 5101/5102/5103 is 10/30/60 respectively.
- `MTEFluidPipe.getDescription` passes `mCapacity × 20` to `gt.blockmachines.fluidpipe.capacity.desc`, whose language entry displays `Fluid Capacity: %s L/sec`. The official export tooltips correspond to 200/600/1200 L/s.
- `getInfo/getCapacity` and `distributeFluid` use the Forge `FluidStack.amount` directly, with no 1000× conversion up to mB. `onPostTick` checks every 5 ticks and also looks at the receiving direction/state; one distribution cycle can't be used to back out the actual steady throughput of the whole pipeline, and the nominal per-second basis in the tooltip is still 20 ticks.
- `/s`, `/sec` and `/t` must share a common time basis. The nominal pipe flow rate is not the measured throughput of a whole production line; this document doesn't verify whether the boiler water demand of 750 mB/s estimated in the feedback is itself correct, and doesn't use it to pick a pipe for the model.

Changes:
- When `find_item` encounters a GT item tooltip containing a fluid L amount, the original tooltip is kept verbatim with a unit note attached; program results gain `unitNotes`. This doesn't rewrite packdata values into a guessed "correct value".
- When the original GT scanner text in `inspect_block detail` contains the same kind of unit, a note is added outside the original text too.
- The gregtech/crafting manuals explain buckets, mB, GT L and time bases. Units with unclear meaning in other mods still need separate verification; the GT convention isn't pushed onto all mods.

Actual data check: using the original `find_item` tool implementation with real local packdata, 5101, 5102, 5103 and an apple were looked up. After the change, the raw tooltip/data.items are the same as before, the three GT pipes have an additional unit note, and the apple result is completely unchanged. No verbatim-locking tests were added for the wording; the related tool/manual/context checks and typecheck cover the wiring.

## f66: telling fluid pipes, cables and machines apart

The production config has `gt6Pipe=true` and `gt6Cable=true`. The installed `MTEFluidPipe.onWrenchRightClick` determines the face from a 3×3 grid in normal tool mode: without sneaking it calls the connection toggle, and while sneaking it calls the input-disable toggle. `MTECable`, on the other hand, has connection operations with wire cutters and a soldering iron. The wrench connection changes in quest 47a and on the production server's top pipe are also consistent with this.

So the gregtech manual was corrected: fluid pipes use the wrench, with connection and input-disable kept distinct; the cable operations with wire cutters/soldering iron are no longer loosely called "pipes and cables". This doesn't add a dedicated action or change GT rules.

## Inventory and ordinary difficulties: general common sense the user explicitly asked for

- The work line's core prompt gains brief pre-work preparation and self-checks: for continuous work, first store things not needed for now, leaving room for new stacks, products, returns and splits; on failure, address the prerequisite according to the reason instead of retrying unchanged over and over, and don't report a bug right away.
- Detailed operations go in the containers/failures manuals: Tools and Inventory are just display groupings of the same 36-slot inventory; one empty slot isn't necessarily enough for multi-product/return operations, and zero empty slots doesn't necessarily mean stackable items can't be received. Capacity and unreachability are kept apart; clearing the inventory isn't done mechanically in place of checking the path.
- Over-inserting, under-taking while reporting success, and receipts contradicting real inventory are still engine anomalies to report; "should have tidied up" can't be an excuse for wrong quantities. Capacity classification and exact hauling at the action layer are handled by other fixes in this batch.

## f46/f48, f62: normal mechanics; the game isn't changed to fit a misunderstanding

Quest 6 states explicitly that tilling only works near water, and that hoeing grass far from water can turn it into dirt and yield seeds. The grass/dirt difference between two queries may be affected by natural changes; the existing logs don't prove the receipt was misread, nor do they prove that grass grew back in those specific 44 seconds.

Pouring water washing away torches and affecting fragile ground nearby is a side effect of the game, not a malfunction of the bucket action. The inventory manual adds enclosing the water channel, checking the neighborhood, rechecking the site after picking the water back up, and that before/after snapshots of the target block don't represent all later world changes. No water flow predictor was added, and normal water pouring isn't blocked.

## Evidence and unproven scope

Local evidence: javap, before/after unit JSON and logs in `/tmp/aip/gaps3-parent/`; the production feedback and site copy are in `/tmp/aip/feedback-research-20261115-033006/`.

The above confirms the native unit/tool rules and the visibility of the new notes in actual queries; it doesn't prove that the model will from now on always tidy its inventory, convert correctly, or pour water safely. Checking the notes is not passed off as acceptance of real-model autonomous planning.
