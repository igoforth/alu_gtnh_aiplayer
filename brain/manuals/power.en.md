Read this before you lay or power GregTech cables or place a generator, transformer, battery buffer or energy hatch.

# Voltage, amperage and loss
- Tiers: ULV 8 V, LV 32 V, MV 128 V, HV 512 V, EV 2048 V.
- A cable given more than its Max Voltage turns into fire at once and drops nothing.
- A cable carrying more than its Max Amperage burns after about 2 seconds at twice its rating, sooner for a bigger overload.
- Each cable block is judged by its own rating: one thin cable in a thick line is the one that burns. Read Max Voltage, Max Amperage and Loss in the tooltip with find_item for every cable type in the run.
- Each cable block subtracts its Loss from the voltage, per ampere. When the total loss reaches the voltage, nothing arrives, so keep runs short.
- A machine that accepts a voltage above its tier explodes at once and pushes its stored EU out at 8192 V, which burns the cables attached to it. The check happens when it accepts power, so a full machine survives until it next has room.
- Uninsulated wires hurt anything touching them while current flows. Use insulated cables where you walk.

# What each block gives and takes
- Single-block machine: takes power on every face except its front. A cover can block a face.
- Generator: gives 1 A at its tier from its front only (a wrench turns it); fuel and covers go on the other five faces.
- Battery buffer: gives from its front only, 1 A per battery inside; takes on the other five faces, 2 A per battery. Empty, it passes nothing.
- Energy hatch: takes 2 A at its tier, front only. Dynamo hatch: gives 1 A at its tier from its front.
- Transformer of a tier, stepping down: its front takes 1 A of the next tier up, and the other five faces give 4 A at its own tier. A ULV transformer takes 32 V and gives 8 V.
- Count the amps a line has to carry from what its sources can give at most, not from what the loads draw now: a generator gives 1 A, a transformer 4 A on its low side, a battery buffer 1 A per battery, a dynamo hatch 1 A. Choose a cable rated for the total.

# Transformers
- Stepping down is the working state. A transformer that is stopped steps up instead: the five faces take its own tier and the front gives the next tier up, which destroys a lower-tier cable or machine there at once.
- A soft mallet changes the mode, and so does anything else that stops the transformer. Keep it working, and confirm its state and facing with inspect_block before the source is connected.
- Point the front at the higher-voltage line only.

# Multiblocks
- One energy hatch: the machine works at that hatch's tier, 1 A.
- Two or more hatches: the amps add, and recipes overclock by volts times amps. Two MV hatches make 512 EU/t and run as HV. No setting limits this; use a single hatch to stay at the tier.
- If the machine cannot draw its energy mid-recipe, it stops, switches itself off (`SWITCHED OFF (Shut down due to power loss.)` and `POWERFAIL` in find_machines / inspect_block) and loses that run's inputs. Make sure the supply covers the recipe before starting; afterwards switch it back on in its screen (powerSwitch) or with a soft mallet.
- A single-block machine that runs out of EU or steam mid-recipe loses its progress, reports `POWERFAIL` in find_machines / inspect_block, and waits 5 seconds before trying again; process_items with collect: true fails and collects any finished outputs and remaining inputs when a machine powerfails or shuts down mid-batch. Use watch with trigger `{ kind: "machine", at, state: "powerfail" }` (or `"switched_off"`) to monitor continuous machines.
- Keep the block in front of the muffler hatch as air, or the machine stops with a pollution failure.
- Give a multiblock generator dynamo hatches whose combined volts times amps cover its output. If it produces more, the controller and every hatch explode.

# Rain and fire
- Rain can set fire to exposed machines, generators, transformers, battery buffers and hatches, and can explode one that holds 20% or more of its charge; thunder makes an explosion likelier. Cables and pipes are safe.
- A block is exposed when the sky is open above it, or above the space next to any of its four sides. Roof the block and the four spaces beside it before placing it.
- Fire next to a machine holding 20% or more of its charge can explode it. Search with find_blocks for minecraft:fire; put a fire out by placing a block into it, then dig that block out.

# Order of work
1. Build the rain shelter.
2. Place the machines, then lay and join the cable while no source exists.
3. Check the run with trace_network: it shows what the cable is joined to and where two cables side by side are not joined. inspect_block shows the sides one cable is joined on.
4. Compare the source's voltage and amps with every cable and machine on the run.
5. Add the source last.
6. Check that the cables still exist, that stored energy rises in inspect_block, and that find_blocks finds no fire.
