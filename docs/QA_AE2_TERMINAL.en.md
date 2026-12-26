# AE2 ME terminals: implementation and verified scope

*English translation of [QA_AE2_TERMINAL.md](QA_AE2_TERMINAL.md). The Chinese original is authoritative when they differ.*

2026-11-15. Branch `feat/ae2-me-network`, based on `e8fdc55` on main. Tested in game on a local test instance freshly created from the official GTNH 2.9.0 server pack (AE2 `rv3-beta-1095-GTNH`, a fresh world, no other players). Not the production server, and not run long-term.

## What was done

An ME terminal is treated as "a container holding the whole network" and plugged into the existing viewing and storing/retrieving, with no new tools.

- **Body** `mod/…/act/MeNetworks.java` (new): recognizes terminal parts on cables (terminal, crafting terminal, pattern terminal) and reads the items stored in that terminal's network without opening the GUI; once the GUI is open, it reads the list and clicks an entry in the list. AE2 appears only in this class's inner classes, so it isn't loaded when AE2 isn't installed.
- **Storing/retrieving** `ContainerSession`: when the container position is a cable with a terminal, it finds which face the terminal is on, clicks that face to open the GUI, and goes through a new stage (phase 6). Retrieving: Shift+left-click when a full stack is enough; for less than a stack, pick up a stack, put down the wanted count, and return the rest to the list. Storing: Shift+left-click its own slot for full stacks, and split partial amounts with the cursor. When `ContainerTrip` arrives and isn't in front of the terminal, it walks around to the front (as with drawers).
- **Viewing**: `world.containers` lists terminals (`kind:"me_terminal"`), `world.stock` counts the network, and the "what it's pointing at" in `world.player` recognizes terminals. Among several terminals on the same network, only the one nearest the center carries the contents; the others carry `sameNetworkAs`.
- **Brain**: `list_containers` / `list_stock` / `find_in_containers` recognize `me_terminal`; when a query is split into several chunks, results are merged again by `network`, so one network isn't counted twice. The `containers` manual gained an "ME networks" section.
- **Compile dependencies**: `mod/dependencies.gradle` adds AE2 `rv3-beta-1095-GTNH` and GTNHLib `0.11.54` (both `compileOnly`, the versions in the GTNH 2.9.0 manifest; AE2's part interfaces extend GTNHLib types, so it's needed at compile time).

Clicking an entry in the list uses `ContainerMEMonitorable.setTargetStack` + `doMonitorableAction`: these are exactly the two steps the server performs when it receives a `PacketMonitorableAction` from the client, so power use, security permissions and how much is handed over at once are all computed by AE2 itself. Nothing is injected into or extracted from the network directly.

## What was actually run

| Entry point | Contents | Result |
|---|---|---|
| `tools/gradle build` | Compile the whole mod against the AE2 rv3-beta-1095 dev jar | Pass |
| brain `npm test`, `npm run typecheck` | Full suite, including 5 new tests (the "ME terminal" group in `test/storage.test.ts`) | 956 tests: 954 pass, 2 skipped (before the change, 951: 949 pass, the same 2 skipped) |
| Tool list caps | work 62,125 / 62,200, talk 29,559 / 29,600 | Not exceeded; caps unchanged |
| Real body + real AE2: `tools/live-ae2.py` | 23 items, see below | All 23 pass |
| Real brain + real model | Two instructions given from the panel, see below | Both done correctly; quantities checked item by item and consistent |

### Body: `tools/live-ae2.py`

RCON only sets up the site (a stone platform at y=200, a creative energy cell, an ME drive, a chest) and gives items. The storage cell is put into the drive by the bot with an ordinary `deposit`, and the three cable segments and three terminals are placed by it with ordinary `use` (placing the first segment against the drive requires sneaking, otherwise it opens the drive's GUI). After that everything goes through `world.containers` / `world.stock` and `deposit` / `withdraw` / `haul` tasks, and quantities are reread from the body and checked at every step.

- Both terminals are listed as `me_terminal`, on the south face, powered, on the same `network`; only the nearer one carries contents, the other carries `sameNetworkAs`.
- Storing 100 of 200 cobblestone: the network has exactly 100, and exactly 100 remain on the bot; the unnamed iron ingots are untouched. `world.stock` finds it in the network once, recorded on the nearest terminal.
- Starting from behind a terminal and retrieving 70 through the other terminal: walks around to the front, gets exactly 70, and 30 remain in the network.
- Asking for 500 when the network has only 30: gets 30, task `done`, with `missing` saying 470.
- Storing everything with no list: all 200 cobblestone and 10 iron ingots go in.
- Retrieving with all 36 inventory slots full: `inventory_full`, the network loses nothing.
- 1k cell (at most 63 types): storing another 32 types fits; storing a further 32 types gets 29 in, `container_full`, and the 3 that didn't go in are still on the bot.
- Removing the energy cell: terminals are listed as `online:false` with no contents; both retrieving and storing fail with `denied` and state that it is unpowered, and the items in hand are untouched. With the energy cell put back, the original items are all there.
- The ordinary chest next to it still accepts deposits. `haul` from the terminal with no list: refused, the network isn't emptied.
- Storing 5 of a stack of 64 (the other split path): the network gains exactly 5, and 59 remain on the bot.
- Crafting terminal: also listed as an `me_terminal` on the same network; retrieving 7 through it gets exactly 7.

The first run was 12/19: the 7 failures were all the script setting up the site wrong (placing cable without sneaking, expecting a 36-slot inventory to carry 64 item types), and the mod wasn't changed; that run's "second terminal not connected to the network" actually tested "retrieving from a terminal with no channel fails with `denied`". After fixing the script it was 20/20, and 23/23 after adding the last two groups.

```sh
tools/testserver start
python3 tools/live-ae2.py --out /tmp/ae2.json
```

### Brain + real model

The brain ran this branch's commit (`tools/brain deploy`), with both lines on DeepSeek's `deepseek-flash` (OpenAI-compatible interface). **No local packdata**, so item names were in English. Instructions were sent from the panel, without giving the terminal's coordinates.

1. "There's an ME network (AE2) near you. Look at what's stored in this network right now and tell me how much cobblestone and how many iron ingots there are." (“你附近有一个 ME 网络（AE2）。看看这个网络里现在存着什么，告诉我圆石和铁锭各有多少。”)
   The talk line called `list_containers` and a program that called `list_stock`, and after 2 model calls answered: cobblestone 200, iron ingots 10, noting that the chest next to it held another 2 iron ingots that weren't in the network. Consistent with what the body read.
2. "Take 20 cobblestone and 3 iron ingots out of the ME network and put them in the chest next to it. Then store all the redstone you're carrying into the ME network. Tell me the result when you're done." (“从 ME 网络里取 20 个圆石和 3 个铁锭，放进旁边那个箱子里。然后把你身上的红石全部存进 ME 网络。做完告诉我结果。”)
   The talk line handed it to the work line; the work line first read the `containers` manual, then `withdraw_items` (the container given was the cable carrying the terminal, with no `side`) → `deposit_items` into the chest → `deposit_items` 32 redstone into the terminal, in 10 model calls, with each of the three tasks succeeding on the first try. At the end it checked by itself: chest 20 cobblestone, 5 iron ingots; network 180 cobblestone, 7 iron ingots, 32 redstone. Consistent with what the body read.

This is one model, two instructions, and a small network with only twenty-odd item types. It shows that the tool descriptions and manual were enough for it to get through in one go, not that every model and every phrasing will work.

## Not verified

- **Security terminal**: the three failures when the network has a security terminal and the bot lacks permission (terminal doesn't open, can list but can't retrieve, can't store) were written from the AE2 source; no network with a security terminal was built.
- **Wireless terminal**: when the GUI opened by `container:{item:{…}}` is a terminal, it goes through the same code; not tried.
- **Pattern terminal**: same base class as the crafting terminal; not tried separately.
- **Terminals facing up or down**: only side-facing ones were tried.
- **Large networks**: only tried with a few dozen item types. The truncation note for more than 2000 types has only unit tests.
- **Deduplication across chunked queries**: the case where two chunks each have a terminal on the same network has only unit tests (the test site was in one chunk).
- **Servers without AE2, or with a different AE2 version**: the path that falls back to the original behavior was never actually run.
- None of: the production server, other players using terminals at the same time, long-term operation.

## Boundaries

- Items only. Fluids in the network are not listed or retrieved. Storing and taking do not list what the network can craft; ordering is a separate path (`order.offers`, the `order` task; PROTOCOL, "Ordering from a network"), which has not been run in game yet.
- Terminals other than AE2's own (AE2FC fluid terminals, Thaumic Energistics terminals, etc.) are not recognized. The crafting diagnostics terminal is not recognized.
- ME drives, ME chests and ME interfaces are unchanged and are still ordinary inventories; what's listed in a drive is the storage cells themselves.
- The list is merged by id and meta (as with chests), so items of the same kind with different NBT are combined into one count.
- The `network` identifier is the position of one block in the network; it changes if the network changes shape, and is only used to recognize the same network within one batch of query results.
- The build is bound to AE2 internal classes (`ContainerMEMonitorable`, `MonitorableAction`, `AbstractPartTerminal`). These have changed often recently in AE2 Unofficial, so it must be rebuilt when changing modpack versions; at startup it checks whether these methods exist, and if not, it disables the whole feature and logs a warning.

## Incidentally

`tools/testserver setup`: the last line of `server.properties` in the official server pack has no trailing newline, so the appended `rcon.port=` was joined onto the `motd=` line, RCON then opened on the default port, and the scripts couldn't connect. A newline is now added before appending (a separate commit).
