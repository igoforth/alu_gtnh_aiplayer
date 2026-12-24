Read this when you need to put a copter pack, jetpack or adventure backpack on your back or take it off, refuel them, press the keys the mod adds, fly, or hide your armour.

# The slot on your back
- Three things from the Adventure Backpack mod (adventurebackpack) are worn on your back and don't take an armour slot: the copter pack (adventurebackpack:copterPack, flies by burning liquid fuel), the coal jetpack (adventurebackpack:coalJetpack, burns coal to boil water into steam that pushes you up), and the adventure backpack (adventurebackpack:adventureBackpack, a big bag plus two liquid tanks). Only one can be on your back at a time.
- The `Worn on your back` line in get_status is the one on your back: what it is; how much is in its tanks (the tanks a player sees drawn in the corner of the screen); and its own stored data (`its data`, with keys named by this mod and raw values).
- Putting it on: `open_screen { item: { id: "adventurebackpack:copterPack" } }` opens its screen (a player right-clicks it in hand); the screen has an `equip` button ("Shoulder Copter Pack"), and `use_control { key: "equip" }` presses it: it goes onto your back, the screen closes with it, and the result says what is on your back now.
- Taking it off: `press_key { key: "keys.adventureBackpack.openInventory" }` opens the screen of the one on your back, with the button `unequip` ("Unshoulder …"); after pressing it, it goes back into your inventory (the mod itself waits 0.2 seconds before putting it back; if your inventory is full, it drops at your feet).
- An adventure backpack carried (not worn) is a bag you carry: give `bag` to deposit_items / withdraw_items (tested in game: both storing and taking work). When it is worn on your back, open its screen with openInventory, then click_slot.

# Keys
- This mod adds two keys: `keys.adventureBackpack.openInventory` (Open Inventory) and `keys.adventureBackpack.toggleActions` (Toggle Actions). `press_key` presses one once, and `sneak: true` presses it while holding Shift. When an item's tooltip says to press 'NONE', the client hasn't bound a key to it, which has nothing to do with whether you can press it.
- openInventory: opens the screen of what you wear on your back; when you hold an adventure backpack in hand, opens that one; pressing it again while this mod's screen is open closes it.
- What toggleActions does depends on what you are wearing or holding:
  - Copter pack: pressing while sneaking turns it on and off; pressing without sneaking switches between "normal" and "hover" (no effect while off). The game says `CopterPack: Normal Mode.` / `Hover Mode.` / `Off.`. `wearableData.status` in its data is this: 0 off, 1 normal, 2 hover.
  - Coal jetpack: pressing while sneaking turns it on and off (`wearableData.status`).
  - Adventure backpack: without sneaking it toggles the tool cycling, and while sneaking it toggles night vision (only for the kinds that have night vision). While holding the hose: switches which tank the hose draws from.
- The keys can only be pressed when you have no task running.

# Refuelling the copter pack
- Its tank holds 16000 mB. What it can burn is set by the server's configuration (this modpack's defaults include Diesel `fuel`, Bio Diesel, Biofuel, Creosote Oil, Lava, Light Fuel, Heavy Fuel, Nitro-Diesel…). One Diesel cell is 1000 mB.
- The screen has two slots, and the result says which of the things you carry each accepts: the top slot (36) takes cells or buckets holding fuel, and once poured into the tank the empty cell drops into the slot below (37). Shift-click the Diesel cells in your inventory with `click_slot` and the whole stack goes in, pouring until the tank is full (16 fill it exactly); then shift-click 37 to take the empty cells back. When the screen closes, whatever is left in these two slots drops at your feet (that is how this mod works).
- You can refuel from the screen opened in hand or from the one opened on your back. How much is in the tank: the `Worn` line of get_status.
- How fast it burns (Diesel, tested on the test server): no burning while off; about 5 mB per second in normal mode, and about 11 mB while rising in normal mode; about 11 mB in hover mode (the same while rising in hover). A full tank lasts over twenty minutes of hovering. Other fuels burn at different rates (multipliers in the server configuration: Diesel 0.8, Lava 5).

# Flying (copter pack)
- `hold_keys` holds keys down for a while: `jump` is the space bar, `sneak` is Shift, and `toward` holds forward towards a point (turning towards it as it goes). When it lets go: when `seconds` is up; with `y`, when your feet reach that height (rising to it or dropping to it); with `above`, when you are that high above the ground (`above: 10` rises to 10 blocks above the ground, `above: 0` is when you land); with `range`, when you are this close to the `toward` point. Height above the ground is measured from the column under your feet, and the ground changes height as you fly forward.
- On foot, with `toward`: `sprint: true` runs, and `jumpAtEdge: true` jumps on the last step before nothing is left under your feet, whichever way the edge runs, so one hold_keys is a run-up and a jump across a gap. `toward` with whole numbers is the middle of that column; with decimals it is the exact point. The result says which block you ended pressed against, if any. go_to jumps gaps by itself (travel manual); this is for the ones it does not.
- Once it is switched on:
  - Normal mode (1): hold jump to rise (below y 100, 0.18 blocks per tick, 3.6 blocks per second; slower the higher you go, and no more rising above 250); let go and you slowly sink (about 0.19 blocks per tick); hold sneak to descend (0.3 blocks per tick).
  - Hover mode (2): with no keys pressed you stay at that height (still burning fuel); hold jump to rise just the same, hold sneak to descend. There are a few seconds between finishing one step and your next step, so to stop in mid-air and wait, switch to hover; switching to hover on the ground works too.
- Flying forward: at most about 0.7 blocks per tick in the air (14 blocks per second). After you let go, you keep gliding forward: tested in game, letting go at full speed glided another 7.7 blocks before stopping. Giving `range` about 8 lets go early so you glide to about that point; or press `toward` once more to come back.
- `hold_keys` doesn't find a path: if there is a hill or a tree ahead, you fly into it and stop. Before flying, look with scan_area at how high the ground is along the way. Walking tasks such as go_to find paths on the ground; when you are flying, land first and then use them.
- Falling into water switches it off by itself. When out of fuel: on the ground it switches off, and hover drops back to normal (slowly sinking). While it is on you take no fall damage.
- Example (tested on the test server): pressing toggleActions while sneaking switched it on, pressing again without sneaking switched to hover; `hold_keys { seconds: 15, jump: true, above: 10 }` rose to 10.08 blocks above the ground in 2.8 seconds and stayed there; `hold_keys { seconds: 3 }` hovered for 3 seconds without moving at all; `hold_keys { seconds: 15, toward: { x: 33, z: -10 }, range: 8 }` flew 22.5 blocks west (2 seconds) and let go, then while coming down glided on to 0.05 blocks from the centre of that point; `hold_keys { seconds: 20, sneak: true, above: 0 }` landed in 1.7 seconds; pressing toggleActions while sneaking switched it off. The whole trip used 115 mB of Diesel.

# Flying as in creative mode
- Some things you wear or carry let you fly the way a player flies in creative mode (the Robes of the Stratosphere, for one; whatever grants it works the same). get_status then says `able to fly`.
- A player starts that flight by tapping jump twice. `hold_keys { fly: true }` taps for you: from the ground the first tap is a jump, and the flight starts once your feet have left it. `fly: false` ends it and you fall.
- In flight, hold jump to climb and sneak to sink; with neither you stay at that height, also between tasks. `toward` flies forward, with no path finding. The flight ends by itself when you touch the ground.
- You seldom need to fly by hand: while you are able to fly, go_to and the tasks that walk somewhere fly by themselves where it helps (travel manual).
- The result of hold_keys says whether you are flying. If it says nothing lets you fly, look at what you wear: its own switch may be off (a key in press_key), or it may need something it lacks.

# Coal jetpack
- Its screen has two slots for adding water (water buckets and water cells pour into the 8000 mB water tank, and the empty ones drop into the slot below) and one fuel slot (coal and other things that burn). The other tank is steam (16000 mB).
- While on (press toggleActions while sneaking) it burns fuel and the temperature slowly rises (`temperature` in its data; tested in game, going from 0 to 100 took over 80 seconds), and above 100 it starts boiling water into steam (tested in game, about 80 mB more per second).
- Holding jump (`hold_keys { jump: true }`) pushes you up with steam, using 13 mB per tick; below y 135 at most about 0.37 blocks per tick (tested in game, rising from y 86 to 108 in 3 seconds), and above 185 it can't push you any more.
- It has no hover and no slow fall: let go of jump and you fall as usual, faster and faster (tested in game, letting go 22 blocks above the ground, you were back on the ground in 1.5 seconds), and you take fall damage just as you would falling from that height (no damage while your invulnerability setting is on). Distance while being pushed up doesn't count as falling.

# Hiding armour (Cosmetic Armor)
- The Cosmetic Armor mod changes how the armour you wear looks to everyone, not what it does. `press_key { key: "cos.key.openCosArmorInventory" }` opens its screen; pressing it again closes it.
- Hiding a piece: the screen has four switches, `hideArmor:head`, `hideArmor:chest`, `hideArmor:legs`, `hideArmor:feet`. `use_control { key: "hideArmor:head" }` flips one, and with `value: true` or `false` it is set. On means nothing is drawn there and your skin shows.
- Wearing a cosmetic piece: slots 9–12 are the cosmetic slots (head, chest, legs, feet), and slots 5–8 the armour you wear. A piece put in a cosmetic slot with `click_slot` is drawn in place of the one worn there; where the switch is on, neither is drawn.
- Protection comes only from the armour you wear. A cosmetic piece protects from nothing, and when you die it drops like the rest of what you carry.
- `inspect_entity {player}` tells what others see: a worn piece that is `hidden` or `shown as` another, and a cosmetic piece where nothing is worn.
