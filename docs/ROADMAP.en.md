# Roadmap

What is planned next and why. Each entry says where the need came from, what the bot has today, and what is missing. An entry leaves this page when it ships; the in-game record of it goes to a `QA_*.md`.

Entries follow the project's rules: the body does what a player can do, and tools give the model facts and actions, never a ready-made method.

Sources so far: reports `f3`–`f5` that a bot wrote to its feedback book on the first server outside our own (v0.4.0, GTNH 2.9.3, 2026-12-23), and what that server's admin told us the same day.

## Next

### 1. Keys that other mods add (flight of worn armour)

- **Need** (`f5`): the bot wore the Robes of the Stratosphere (`ThaumicTinkerer:ichorclothChestGem`) and could not switch on its flight. The key "Toggle Awakened Armor" is not among the keys `press_key` offers, so `hold_keys` with jump only hopped (1.17 blocks).
- **Today**: `press_key` presses the keys of two mods, Adventure Backpack and Cosmetic Armor; each has a `ModClient` in `mod/.../bot/` that sends what the mod's client sends. `hold_keys` flies a copter pack or jetpack.
- **Found since** (Thaumic Tinkerer 2.12.36's source): the key was not what stopped the flight. The server keeps the armour's switch per player and it is on until switched off. With it on, the robes set `allowFlying`, the flight of creative mode, which a client starts by a double tap of jump and then steers by itself. The body does neither.
- **Written, not yet tested in game or released**:
  - The client's half of that flight, for whatever grants `allowFlying`, with no code per mod: `hold_keys` with `fly` taps jump twice to start or end it, jump climbs and sneak sinks, and it ends on touching the ground.
  - Flight in the path search, as a kind of step beside walking, ladders and elevators: go_to and every task that walks may fly part of the way while the bot may fly. It flies straight runs and aims at the furthest step it can reach, after Baritone's elytra flight ([NAV_DESIGN.en.md](NAV_DESIGN.en.md)). The flight does not count as done before this has been flown in game: take-off, slowing before stops and turns, landing, a route replanned from the air, losing the right to fly on the way.
  - The keys of order 1 in the table below (Thaumic Tinkerer's switch, the seven of AE2 Fluid Crafting, Wireless Crafting Terminal's open key). The terminal keys open the same screen as using the item, so they are of little use before entry 3.

#### Which mods' keys, in what order

From a scan of the 219 mod jars of a 2.9.3 server (2026-12-23): the class files were read for calls that construct a key binding, and the names taken from each jar's `en_US.lang`. It found 159 bindings in 57 jars. Five bindings have ids built at run time and are not named (NEI, AE2, ForgeMultipart, Translocator, GTNHLib's synced keybind). Mods that exist only in a client are not in a server's jars and are not counted; a bot has no use for them.

The order below is our reading of the names, not a result of the scan. The scan cannot yet tell which presses reach the server: looking for a send in the class that polls the key marks 33 jars, and misses Thaumic Tinkerer, IC2 and GraviSuite, where the message is sent one call further on. Following the calls through each whole jar would settle it and name the message a `ModClient` has to send; that is not done.

| Order | Mod: keys | Why |
|---|---|---|
| 1 | Thaumic Tinkerer: Toggle Awakened Armor. AE2 Fluid Crafting: Open Wireless Universal Terminal, and the same for its Crafting, Level, Interface, Pattern and Processing Pattern terminals; Toggle Restock. Wireless Crafting Terminal: Open Wireless Crafting Terminal | Reports `f5` and `f4`. The terminal keys may be the shortest way to entry 3 |
| 2 | Draconic Evolution: Toggle Creative Flight, Toggle Magnet, Toggle Night Vision, Tool & Armor Config GUI, Change Tool Config Profile, Place Item in world. EnderIO dark steel: glider, speed, jump, step assist, night vision, goggles, magnet, yeta wrench mode, staff of traveling. Thaumcraft: Change Wand Focus, Activate Hover Harness, Misc Wand Toggle. Thaumic Boots: its six toggles. GraviSuite: Gravi Fly Key. IC2: Mode Switch, Boost, ALT. CoFH: Empower/Quell Item, Cycle Item Mode. Witching Gadgets: its activation key. Thaumic Horizons: its four toggles. Electro-Magic Tools: Unequip. Tinkers' Construct: its four armour keys. Automagy: Wand Focus: Crafting | Worn gear and tool modes that a player switches to move or to work |
| 3 | Better Builder's Wands, Matter Manipulator, LittleTiles, Crafting Tweaks, Botania (Ring of Loki), Railcraft (locomotive), Baubles Expanded (inventory), Backpack (open), OpenBlocks, Galacticraft (spaceship inventory, sensor goggles), Battlegear (special), BogoSorter (sort, dropoff), ServerUtilities (trash can) | Worth it once the bot uses those things |
| Not planned | Guides, overlays and screens of a client only: GuideNH, NEI, Waila, InGameInfoXML, Visual Prospecting, freecam, HoloInventory, Navigator, TaskNH, Mobs Info, Nutrition, OpenComputers (material costs, paste), GregTech's power goggles screens, Hodgepodge, Salis Arcana | Nothing changes on the server, or a screen opens that only a client has |

Already pressed today: Adventure Backpack and Cosmetic Armor. BetterQuesting's key is listed to the model as one that only opens a client's screen.

### 2. Dropping an item on the ground

- **Need** (`f3`): the owner said "drop the terminal"; the bot had no way to. `give_items` tosses to a named player only, and no key drops.
- **Today**: `GiveTask` tosses towards a player.
- **Missing**: a tool that drops chosen items from the inventory where the bot stands, as the drop key does, and reports where they came to rest. Add it to the `containers` manual.

### 3. ME terminals held in the hand

- **Need** (`f4`): a linked `ae2fc:wireless_ultra_terminal` opened as `ContainerCraftingTerm`, 51 slots in all, of which 15 were listed (view cells, crafting grid, output). The network's list and a way to search it were not there. The bot fell back to a wired terminal, which worked.
- **Today**: `MeNetworks` reads the list and makes the clicks for terminals that are parts on a cable (`appeng.*` plain, crafting, pattern). It finds a terminal from a block face.
- **Missing**: the same list and clicks for whatever open screen is an ME monitorable container, however it was opened, so that wireless terminals (AE2's own, and those of AE2 Fluid Crafting) work as the wired ones do. Tools that take a container position need a way to mean "the terminal I carry".

### 4. Other ways off the ground

- **Need** (maintainer, 2026-12-23): the slimesling and slime boots of Tinkers' Construct, and the jetpacks other than Adventure Backpack's.
- **Today**: Adventure Backpack's copter pack and coal jetpack are worn, switched and flown with `hold_keys`, tested in game (`wear` manual). Routes do not steer them.
- **Slimesling** (read in Tinkers' Construct 1.14.126-GTNH): hold right-click while standing and looking at a block, let go, and it throws the player away from that block, harder the longer it was held (full after 1.8 s). `use_item` holds an item until the game ends the use by itself; it cannot let go at a chosen moment or hold a chosen aim. **Missing**: holding use for a given time while looking at a given point, then letting go. Bows need the same.
- **Slime boots**: the server itself bounces a player who lands in them, and sneaking stops it, so the body should need nothing. Not tried in game. Routes do not know that a fall in them is harmless.
- **Other jetpacks** in the pack: IC2's and GraviSuite's (with the GraviChestPlate), GalaxySpace's, ProjectRed's. Nothing is done for any of them and how each takes its keys has not been read. Their keys are in order 2 of the table in entry 1; whatever among them grants `allowFlying` flies with entry 1's flight once its key can be pressed.

## Later

### 5. Patterns and interfaces

- **Need** (admin): "tell it to implement everything for craft x": encode the patterns a craft needs and put them where the network uses them, through the pattern terminal and the interface terminal.
- **Today**: storing and taking through terminals; the production planner knows the recipe tree.
- **Missing**: actions for the pattern terminal (set a recipe, encode onto a blank pattern), for the interface terminal (which interfaces there are, what patterns each holds, put one in or take one out), and for asking the network to craft. Which patterns a craft needs stays the model's decision.

### 6. OpenComputers, as well as an outside assistant does it

- **Need** (admin): they program OpenComputers with a chat assistant on their own machine, which has the mods' sources checked out, uploads files over SFTP and reads the logs. The bot works inside the game only.
- **Today**: the bot types at a computer and reads its screen (`Computers`, the `computers` manual).
- **To find out first**: what the bot lacks in practice. Candidates: reading the sources and docs of the mods it programs against, and getting a long program into a computer without typing it (an OpenComputers drive holds 4 MB by default, so a large repository does not fit).

## Setting up a server

### 7. The panel before anyone has joined

- **Need** (admin): on a fresh install the admin set `panelHost`, started the server and found the panel's port closed. The leader's brain starts when the first player joins; the log did not say so.
- **Missing**: a log line at server start that says it (written, not yet released). Undecided: start the leader's brain with the server from the first boot, since the admin wants to enter the model settings before joining.

### 8. DeepSeek without a hidden switch

- **Need** (admin): DeepSeek's API wants every earlier `reasoning_content` sent back when a request carries tools, and answers 400 otherwise (their docs, read 2026-12-23). The brain always sends tools, and `replayReasoning` of the OpenAI-compatible kind is off by default.
- **Missing**: either turn it on by itself for services known to need it, or name DeepSeek in the option's description and in the install guide. Unverified: what DeepSeek answers when an earlier assistant message has no reasoning to send back (history from another model, or from before the option was on).
