# Body ↔ Brain Communication Protocol (bridge, version 1)

*English translation of [PROTOCOL.md](PROTOCOL.md). The Chinese original is authoritative when they differ.*

The body is a server-side mod (`mod/`); the brain is a background service (`brain/`). The two interact only through this protocol.
The protocol only grows, never changes: adding methods, fields or events does not bump the version number; only removing something or changing its meaning does.
Both sides must ignore fields and events they do not recognize.

## Transport

- TCP, the mod listens, default `127.0.0.1:25590` (`bridgePort` in the mod config `config/aiplayer/aiplayer.json`; the test instance uses 25591).
- Each message is one line of UTF-8 JSON terminated by `\n`. Maximum line size is 4 MiB.
- At most 12 clients may be connected at once (the brains, debug scripts). Events are broadcast to all authenticated clients.
- `hello` must complete within 5 seconds of connecting; before that, only one line of at most 4 KiB may be sent.
- A client that sends faster than the server can process is throttled (at most 64 pending requests per connection); requests are never dropped.
- Token: generated on the mod's first start and written to `config/aiplayer/bridge-token.txt` (readable by the owner only). A brain process the mod starts itself gets a random token of its own instead, which exists only in memory; see "Roles" below.

## Message shape

```jsonc
// client → mod: request
{"id": 7, "method": "bot.status", "params": {"bot": "Alu"}}
// mod → client: response (matching id)
{"id": 7, "ok": true, "result": { ... }}
{"id": 7, "ok": false, "error": {"code": "not_found", "message": "no such bot: Alu"}}
// mod → client: event (no id)
{"event": "chat", "seq": 131, "time": 1794300000000, "data": { ... }}
```

Error codes: `unauthorized` `bad_request` `unknown_method` `not_found` `offline` `denied` `too_large` `internal`, plus a few specific to actions: `busy` (a task is running, or the recipe index is not built yet; try again later), `invalid` (the screen did not accept this operation), `out_of_reach` (that block or that face is out of reach; walk over first), `no_material` (the bot is not carrying the item it needs).

One line (request or response) is at most 4 MiB. When a response would exceed that, the mod does not send it and returns `too_large` instead; the requester narrows the scope (area, `limit`, paging) and asks again. A client that receives an oversized line disconnects.

Requests execute on the next tick of the server main thread, and responses usually come back within 50ms. Anything time-consuming is always a "task" (see below); the request only starts it.

## Handshake

The first request after connecting must be `hello`; otherwise the mod returns `unauthorized` and disconnects.

```jsonc
{"id":1,"method":"hello","params":{"token":"…","client":"brain/0.1.0","lastSeq":120,"serverEpoch":"k3j9…"}}
→ {"protocol":2,"modVersion":"0.1.0","mcVersion":"1.7.10","serverEpoch":"k3j9…","seq":131,"packVersion":"2.9.3","role":"tool","managed":false}
```

- `serverEpoch`: randomly generated on each server start. `seq` increments from 1 within an epoch; the `seq` in the response is the number of the last event already sent.
- Replay (the most recent 1000 events are buffered) is sent immediately after the `hello` response:
  - Client sent `serverEpoch` and it matches the current one: replay events with `seq > lastSeq`.
  - Sent but it does not match (the server restarted): replay every buffered event since this start. The client should reset lastSeq to zero.
  - Not sent (a brand-new client): no replay.
- `protocol` is now 2. From 2 on, an ME network's counts cover only the network's own storage: chests, drawers and barrels faced by a storage bus, and other networks read through an interface, are places of their own (see `own` and `readBy` in `world.stock` and `world.containers`). A new brain on an old body: there is no `own`, so everything a terminal lists counts as the network's, which can double-count as before. An old brain on a new body: terminal counts get smaller and what storage buses face is reported separately, so the sum is the real total. On a version mismatch the brain only logs a warning and connects as usual.
- `packVersion`, optional: the version of the GTNH pack the server runs (`"2.9.3"`), as the pack's core mod (NewHorizonsCoreMod) has it in its config; absent when that mod is missing or names no version (its placeholder `2.9.x` counts as none). Added without bumping the version: an older body does not send it and an older client ignores it. A managed brain gets the same value as `AIPLAYER_PACK_VERSION`. The field was checked against the classes of core mod 2.9.108; not yet tested in the game.
- Used by managed mode (the mod starts the brain itself), optional: `role` is who the mod takes this connection for, from the token it came with: `"leader"` or `"member"` for a brain the mod started, `"tool"` for the token file (debug scripts, a brain run separately); `managed:true` when the mod started this client; `identity` is the stored identity it was started as. A body from before managed mode sends none of them, and a client that does not know them ignores them.

### Roles

The token a client says `hello` with decides its role, and the `hello` result states it:

| `role` | Token | `managed` | `identity` |
|---|---|---|---|
| `leader` | Issued by the mod to the leader's brain process, which it started | `true` | That brain's identity id |
| `member` | Issued by the mod to the brain process of a bot the leader called in | `true` | That brain's identity id |
| `tool` | The one in the token file | `false` | Absent |

- A token the mod issued is revoked when the mod stops keeping that process. After that a `hello` with it returns `unauthorized`, and the connections that used it are closed.
- A method can be open to certain roles only; a client of another role gets `denied`. A method in this document whose entry names no role is open to all three.
- These fields were added without bumping the version. An old body does not send them: a client treats a missing `role` as `tool` and a missing `managed` as `false`. An old client ignores them and connects with the token file as before.

## Common data

- Block coordinates are integers `x y z`; dimension is the integer `dim` (Overworld is 0). `bad_request` is returned when x or z is beyond ±30 million or y is clearly not a height. When a `world.*` method omits `dim`: if `bot` is given, the bot's current dimension is used; otherwise the Overworld.
- Entity position `pos` is fractional; `block` is the integer coordinate of the cell the feet are in.
- Block: `{"id":"minecraft:stone","meta":0}`. Item: `{"id":"minecraft:dirt","meta":0,"count":64,"name":"Dirt"}`.
  `name` is the display name in the server language (English), for people and the model to read only, never for matching. A tool's displayed `meta` stays 0 for compatibility; native damageable items also carry `rawDamage`/`maxDamage` preserving the real state, and recipe matching is never inferred back from the rounded durability percentage. When an item's native fluid interface is readable it also carries `fluidContainer:{amount,capacity,fluid?,name?}`: the real contents of that one container (empty means amount 0), present for the cursor, the inventory and screen slots alike; its absence does not mean empty.
- Item filter `ItemFilter`: `{"id":"minecraft:dirt"}` (any meta) or with `"meta":0`, optionally with `"count":N`.

## Methods

### Server and world (read-only; never loads or generates chunks)

| Method | Params | Result |
|---|---|---|
| `server.info` | – | `{tick, tps, tickMs, worldTime, dayTime, isDay, raining, difficulty, players:[{name,uuid,dim,pos,isBot}], bots:[name]}` |
| `world.player` | `{name}` | Where an online player (human or bot) is standing, which way they face and what they point at: `{name, isBot}` plus the PlayerView below. Returns `not_found` when not online |
| `world.block` | `{dim?,x,y,z, detail?=false, path?}` | `{id,meta,name,air,solid,liquid,replaceable,hardness,tileEntity,inventory,covers?,tanks?,orientation?}`; when the chunk is not loaded, only `{loaded:false}`. For `covers` and `tanks` see "Covers and fluid tanks" below. **`detail:true` gives everything this block itself knows**; see "All the data of one block" below |
| `world.blocks` | `{dim?,x1,y1,z1,x2,y2,z2}`, at most 64 blocks per side | Every block in a range, for drawing; see below |
| `world.scan` | `{dim?,x1,z1,x2,z2}`, at most 64×64 columns | See below |
| `world.find` | `{blocks:[id…], radius?(≤48), limit?(≤64)}` + center | `{matches:[{x,y,z,id,meta,dist}], total}`, nearest first |
| `world.containers` | `{radius?(≤32), offset?=0, limit?=40(≤100), kinds?=60(≤2000), areas?}` + center | `{containers:[Container…], total, offset}`, nearest first. **`total` is the count in the whole range; `containers` is just one page starting at `offset`**; page through to see everything. Container is described below |
| `world.stacks` | `{dim?,x,y,z}` (the inventory of that block) \| `{player}` (what that player holds) \| `{bot}` (the bot's own inventory, slots as in `bot.status`); `slots?:[n…]`(≤16), `path?` | The data single stacks carry (their saved tag, as in `world.block`'s `saved`): `{where:"container"\|"inventory"\|"held", slots, stacks:[…], dataCut?}`. Without `slots`: only the stacks that carry data, each `{…Item, slot, dataChars}` and no data. With `slots`: one entry per slot asked for, `{slot, empty:true}` or `{…Item, slot, data?}` (`data` absent when the stack carries none; `path` selects one part of it, `pathNotFound` when there is none). One budget (12 levels, 200 entries, 60,000 characters) covers the whole answer. `player` always gives the one held stack. No inventory at the position, or no such player: `not_found` |
| `world.drawers` | `{dim?,x,y,z, below?, offset?=0, limit?=200(≤500)}` | Every drawer managed by one drawer controller (when the given position is an ordinary drawer, only that drawer), listed slot by slot; see below |
| `world.entities` | `{radius?(≤64), offset?=0, limit?=80(≤100)}` + center | `{entities:[Entity…], total, offset, more}`. Sorted by distance, ties by UUID; the count beyond this page is in `more`, never silently truncated |
| `world.entity` | `{uuid, dim?, bot?, detail?=false, path?}` | One loaded Entity. `not_found` when it cannot be found; chunks are not loaded. `detail/path` reads a non-player entity's own saved state, with the same limits, explicit-omission marking and path syntax as `world.block`; players get only public observations, their private save data is not exposed |

"Center" is `{x,y,z}`, or `{bot}` (uses the position where that bot stands).

Entity keeps the old fields `type,name,pos,dist,item?` and adds `uuid` (stable identity), `dim`, `entityId` (for diagnostics within the current run only, not a persistent target), `kind` (the game's entity registry name; `Player` for players), `motion`, `state`. `pos/motion` keep their original fractional precision. `state` has `alive,burning,inWater,onGround,sneaking,invisible`; living things also have `health,maxHealth,child`, animals also have `inLove`, tamed animals have `tamed,sitting,ownerUuid?`, sheep have `sheared,woolColor,woolMeta` (e.g. red is `red`, 14); riding has `riding/rider` UUIDs. Unrecognized mod state can be inspected precisely with `detail/path`, and omissions are stated explicitly. The list is the live state at each query, not a frozen snapshot: moving animals change the paging order; when merging across pages, deduplicate by UUID, and re-check the target before acting again.

Container:

```jsonc
{
  "x":-509,"y":69,"z":90, "id":"IronChest:BlockIronChest", "name":"Compressed Chest",
  "kind":"drawers",              // absent: ordinary container; "drawers": drawer; "drawer_controller": drawer controller; "machine": GregTech machine; "me_terminal": ME terminal (see below); "me_network": a network read through an interface; "deep_storage": bulk storage (see "Counting each store once" below)
  "slots":243, "usedSlots":28,
  "items":[Item…],               // merged by item, listing at most kinds kinds (default 60); when more are unlisted it carries "moreKinds":n. A kind some of whose stacks carry data of their own (a tag) has "dataSlots":[slot…] (at most 8, the rest counted in "moreDataSlots"): world.stacks reads them. To see a big chest in full: center on it, radius 0, large kinds
  "covers":[Cover…],             // the covers on each of its faces, and what covers that can hold things contain; absent when none. See "Covers and fluid tanks"
  "attached":[                   // adjacent blocks that push things in or pull things out on their own; this field is absent when none
    {"x":-516,"y":71,"z":85,"name":"Brass Item Pipe","kind":"item pipe"}   // kind: hopper, item pipe, fluid pipe, pipe (pipe-like blocks from other mods)
  ],
  "controller":{"x":-511,"y":71,"z":86},  // drawer: the drawer controller managing it (only recognized when within the query range)
  "machineSlots":{"inputs":9,"inputsUsed":1,"outputs":1,"outputsUsed":0,"circuit":24}   // GregTech single-block machine; a bus is {"slots":4,"slotsUsed":0}
}
```

- `machineSlots`: the slots of a GregTech single-block machine or bus itself. The `slots` of the machine's whole inventory also counts slots players don't put things in (the programmed circuit setting, display slots, battery slot, special slot), so it says nothing about how many ingredients fit: the Advanced Assembler II has `slots` 16 but 9 input slots. `circuit` is the current programmed circuit number (0 means none); it is a setting and does not take an input slot.

- For drawers (Storage Drawers), `count` is the real amount in the drawer (can be in the tens of thousands), and `slots` is the number of drawer slots.
- A drawer controller holds nothing itself: `items` is empty, `drawers` is how many drawer blocks it manages, and `slots`/`usedSlots` are the combined slot counts of those drawers. Use `world.drawers` to see what it manages.
- A chest with `attached` is most likely one link in an automation chain (an input or output port); things put in may be pulled out immediately.
- **ME terminal** (Applied Energistics 2, `kind:"me_terminal"`): a terminal part (terminal, crafting terminal, pattern terminal) on some face of a cable. It is not an inventory, but it is listed like a container, and what it lists is the items stored in its ME network:

  ```jsonc
  {"x":12,"y":64,"z":-4, "id":"appliedenergistics2:tile.BlockCableBus", "name":"ME Terminal", "kind":"me_terminal",
   "side":"south",                 // which face of this block the terminal is on; when several faces of one block have terminals, the side one is given
   "online":true,                  // false: dark (network unpowered, this terminal has no channel, not yet joined to a network); items is empty, which does not mean the network is empty
   "network":"0:10,64,0",          // which network (dimension:position of one block in the network). Terminals on the same network share this value; it changes when the network changes shape, so use it only to recognize the same network within one batch of results
   "kinds":812,                    // how many kinds of items the network stores (after merging by id and meta)
   "items":[Item…],                // largest amounts first, real amounts (can be in the hundreds of millions), at most as many kinds as the kinds parameter, the unlisted ones in moreKinds
   "sameNetworkAs":{"x":10,"y":64,"z":-4}   // this network's contents are already listed on the terminal at that position: items here is empty. Within the range, only the terminal of a network nearest the center carries items,
  }                                         // and paging does not affect this (decided over all terminals in the range, not this page), so summing items across pages never counts one network twice
  ```

- **Counting each store once** (protocol 2):
  - When each entry of an ME terminal's `items` has `own`, `own` is the count in the network's own storage (storage cells, plus what no block can read); the rest sits in blocks faced by storage buses or in other networks, which have entries of their own. Without `own`, it all counts as the network's own.
  - `readBy`: the networks (by name) whose storage buses face this block; its contents are also visible in, and can be withdrawn from, those networks' terminals. `outOfRange:true`: the block is outside the query's range and is listed only because a network reads it.
  - `kind:"me_network"`: a network read through an interface whose own terminal is not in this answer; `x,y,z` is the terminal of the network that reads it (`through`), which is where to withdraw. `moreNetworks:true`: too many networks are read through interfaces to list each one.
  - `kind:"deep_storage"`: bulk storage holding one kind of item (JABBA barrels, GregTech super/quantum chests); `count` is the real amount and `capacity` how much it holds in all.
  - `shared`: several blocks open the same inventory (ender chests, linked JABBA ender barrels); entries with the same key count once. `dim`: in another dimension (read across dimensions by a quantum bridge). `slaveOf`: for a drawer controller's slave block, the controller it is linked to.

  There is no `slots`, `usedSlots`, `attached` or `covers`. Only what is stored is listed; what the network can craft or is crafting does not count. Fluids are not listed. ME drives, ME chests and ME interfaces are ordinary inventories and are listed as ordinary containers (a drive contains the storage cells themselves). When this mod is not installed, or its version differs from the one the body was compiled against (rv3-beta-1095 in GTNH 2.9.0), terminals are not recognized, and everything else works as usual.

**Controls on a screen** (`controls` in the results of `screen.look` and the like; absent when there are none). Besides slots, a screen has switches, numbers, options, panels that can be opened further (tabs), fluid slots and buttons. For screens built with ModularUI 2 (GregTech single-block machines, covers, etc.), the server keeps a named handler for everything a player can change; they are listed here as they are and operated the way the player's client would. **The names are chosen by the screen itself** (`fluidAutoOutput`, `cover_panel_west`, `powerSwitch`...); the body does not know what any screen is for. Screens built other ways don't have this; only their slots can be clicked.

```jsonc
"controls":[
  {"panel":"basicmachine.fluidextractor.tier.02","key":"fluidAutoOutput:0","kind":"switch","value":false},
  {"panel":"…","key":"powerfail:0","kind":"switch","value":false,"readOnly":true},          // display only; does not accept changes from the player
  {"panel":"…","key":"cover_panel_west","kind":"panel","open":false},                       // a panel that can be opened further; once open, its slots appear in slots
  {"panel":"…","key":"auto_sync:…:3","kind":"fluid","fluid":"molten.steel","name":"Molten Steel","amount":288,"capacity":32000,"fills":false,"drains":true},
  {"panel":"…","key":"…","kind":"choice","value":"X","options":["X","Y"]},                  // there are also number, text, button, value (display only), other
  {"panel":"basicmachine.assembler.tier.02","key":"auto_sync:basicmachine.assembler.tier.02:2","kind":"circuit","value":24,"range":"0 (none) or 1-24"},
]
```

- When a non-virtual fluid control carries `cursorFillableMb`: the mB of the slot's current fluid that the container on the cursor accepts via its native `IFluidContainerItem.fill(...,false)`; the probe runs on copies of the container and the fluid, so the real NBT/tank is unchanged. 0 does not mean the slot itself is unusable; check against the item's `fluidContainer` for a different fluid or a full container. The operation is still the usual `screen.press`; there is no extra fluid-transfer method.
- `circuit` is the GregTech programmed circuit setting (a player clicks it and a small window pops up to pick a number): `value` is the current number, 0 means none. `screen.set {key, value}` with 0–24 sets it to that number, the same as a player clicking in the small window, with no circuit item needed. In-game testing: Advanced Assembler 24 → 5 → 0 → 24. The separately listed `ghostCircuitIndex` (read-only text) on the screen is a 0-based index, one less than the number.

- `key` can be written in full (`fluidAutoOutput:0`) or as just the name before the colon (when unambiguous); `panel` is needed only when names collide.
- In-game testing: after `screen.press {key:"fluidAutoOutput"}` on a fluid extractor, the 288 mB of molten steel in its tank went into the neighboring fluid solidifier within a few seconds; after `screen.press {key:"cover_panel_west"}` on the solidifier, the slot count went from 40 to 49, and the extra 9 were the contents of the west-face cover.
- These change the machine's settings, exactly like a player clicking that button.
- **Buttons drawn only in a mod's client** are also in `controls`: some mods' screens are built the vanilla way, where the button exists only in its client and, when clicked, the client sends the server its own message. The body does that client's job for the bot (see "Mod clients" below), so these buttons are listed the same way and pressed the same way with `screen.press`: `{"key":"equip","kind":"button","label":"Shoulder Copter Pack"}`, where `label` is the text it shows on mouse-over (English). Besides these there are the Tinkers' Construct Stencil Table's `stencil:<id>` and the Steve's Carts Cart Assembler's `assemble` (both under "Mod clients"). Adventure Backpack's: the screens for its three wearable items — opened from the hand they have `equip` (put it on your back), opened from the back they have `unequip` (take it off). After pressing, the screen closes, just as it does after the client clicks; for `unequip`, the mod itself waits 0.2 seconds before putting the item back into the backpack.

`world.block.orientation` is a recognized native orientation fact; currently, for drawers, it is `{front,source,placement}`: front is read from the tile's Dir, block meta is not treated as orientation, and Dir is never written to bypass normal placement.

**All the data of one block** (`world.block` with `detail:true` or `path`). No assumptions are made by block type: every block that stores something (what is inside, how it is configured, what it is doing) writes its whole state as a tree when saving, and that tree is given here as is; blocks that "introduce themselves" to a scanner also have those lines given. So machines never seen before and state nobody wrote reading code for (which fluid an output hatch is locked to, a machine's various switches, a cover's settings...) are all here.

```jsonc
{ …the existing world.block fields…,
  "class":"gregtech.api.metatileentity.BaseMetaTileEntity",
  "says":[ "Output Hatch", "Stored Fluid: No Fluid", "0 L 16,000 L", "Locked to fluid.gas_gas" ],   // what it says to a scanner (GregTech machines have this; others omit it)
  "saved":{ "lockedFluidName":"gas_gas", "mMode":9, "mFacing":5, "Inventory":[], … },           // all the data in its save
  "savedCut":true,           // parts of saved were omitted (too deep, list too long, total too large); the omitted places say how to ask for them
  "stackDataOmitted":true    // the data the stacks in it carry (each stack's "tag") was left out, said in place: see below
}
```

- The keys of `saved` are the block's own internal names (`mMode`, `lockedFluidName`, `gt.covers`...), and values are as is. In the save, an item is a numeric ID meaningful only on this server; here it is replaced with the readable `{item, meta, count, name, …the rest as is}`.
- By default it goes 6 levels deep, 40 entries per list, about 40,000 characters in total; places beyond that say "ask for this path". `path` selects just one part and relaxes the limits (12 levels, 200 entries, 60,000 characters), written like `gt.covers`, `Inventory[3].tag` (key names that themselves contain dots are written as is; lists use `[n]`). When the path does not exist, the result carries `pathNotFound:true` and gives the top level.
- Without `path`, the data each stack inside carries (its `tag`: a tool's parts and statistics, enchantments, what a data stick holds) is left out: the whole of a block is about the block, and one chest of tools is otherwise thousands of characters. The `tag` is then a sentence saying so, and the answer carries `stackDataOmitted:true`. With `path` nothing is left out on that account; `world.stacks` reads the same data by slot. A brain older than this sees the sentence in place of the tag and can still ask by path.
- Blocks with no data of their own (ordinary blocks) have only the existing fields, plus a one-line note.
- This is reading, not acting; operating the block is still done through screens and right-clicking.

**Covers and fluid tanks** (carried by `world.block`, by each container in `world.containers` and by each machine in `world.machines`; the field is absent when there are none):

```jsonc
"covers":[                       // covers on each face of GregTech machines and pipes
  {"side":"west",                // which face: down / up / north / south / west / east
   "id":"gregtech:gt.metaitem.01","meta":32380,"name":"Basic Item Holder",   // which item it is
   "screen":true,                // sneak-right-clicking this face opens its own screen
   "slots":9,"usedSlots":9,      // only covers that can hold things (slot extensions) have the fields below
   "items":[Item…], "moreKinds":0}
],
"tanks":[                        // what is currently in any block that holds fluid (machine tanks, storage tanks, super tanks...)
  {"fluid":"chlorine","name":"Chlorine","amount":67000,"capacity":4000000},
  {"amount":0,"capacity":32000}  // an empty tank has only its capacity
]
```

- What is in a cover is **not in the machine's own slots**: the machine's `items`/`slots` do not include it. `world.stock` does count it; that storage location carries `kind:"cover"`, `cover` (the cover's name) and `side`.
- Taking from and putting into a cover works as for a player: sneak-right-click that face, and what opens is the cover's own screen. Write the `container` of `deposit`/`withdraw` as `{x,y,z,side:"west",sneak:true}`; to click the screen yourself, use `side` and `sneak` on `screen.open`.
- `tanks` are reported by the block itself (Forge's fluid interface), asked from every face, with each tank listed once. Some tanks of some machines are not reported externally, and then they are not here.

`world.drawers` result:

```jsonc
{
  "controller":{"x":-511,"y":71,"z":86},   // present only when a controller was given
  "drawers":120,                            // number of drawer blocks
  "slotsTotal":353, "slotsUsed":166,        // total slots, slots with stock (not affected by below or paging)
  "slots":[
    {"x":-515,"y":70,"z":86,"slot":0,"id":"gregtech:gt.metaitem.01","meta":11054,"name":"Silver Ingot","count":4,"room":2044,
     "front":"south","hit":{"x":0.25,"y":0.75,"z":1.0}},   // the face and position a player clicks for this slot; can be passed as is to the side / hit of a use task
    {"x":-516,"y":69,"z":91,"slot":0,"empty":true}        // an empty slot with no item assigned
  ],
  "total":54, "offset":0                    // number of matching slots; slots is one page of them starting at offset
}
```

When `below` is given, only slots that "have stock and fewer than that amount" are listed. `x,y,z,slot` is exactly the block containing the slot that `withdraw` looks for when taking from a drawer.

`world.blocks` result:

```jsonc
{
  "x":-600,"y":63,"z":80,            // minimum corner of the range
  "sx":32,"sy":27,"sz":32,           // number of blocks per side
  "palette":[{"id":"minecraft:air","meta":0}, {"id":"chisel:nucrete","meta":7}, …],   // index 0 is always air
  "runs":[0,1520, 1,64, 0,3, …],     // alternating palette index and run length; order is x fastest, then z, then y (index = (y*sz + z)*sx + x)
  "unloaded":0                        // number of blocks in unloaded chunks; these are {"id":"?"} in the palette
}
```

PlayerView (the result of `world.player`, and also `speaker` in `chat` and `whisper` events):

```jsonc
{
  "dim":0, "pos":{"x":-512.4,"y":69.0,"z":93.7}, "block":{"x":-513,"y":69,"z":93},
  "yaw":-171.2, "pitch":12.5,        // vanilla angles: yaw 0 faces south (+z), 90 west, ±180 north, -90 east; positive pitch is looking down
  "facing":"north",                  // north/south/east/west; up/down when looking up or down more than 60 degrees
  "lookingAt":{"x":-509,"y":69,"z":90,"id":"IronChest:BlockIronChest","meta":3,"name":"Compressed Chest",
               "kind":"container","side":"west","dist":4.2},   // the block the crosshair points at, within 48 blocks; this field is absent when pointing at nothing
  "ahead":[                          // containers within 12 blocks ahead and roughly the central 100 degrees of view, most directly faced and nearest first, at most 6
    {"x":-509,"y":69,"z":90,"id":"…","meta":3,"name":"Compressed Chest","kind":"container","dist":4.2},
    {"x":-517,"y":71,"z":85,"id":"…","meta":3,"name":"Compressed Chest","kind":"container","dist":7.9,
     "attached":[{"x":-516,"y":71,"z":85,"name":"Brass Item Pipe","kind":"item pipe"}]}
  ]
}
```

`kind` is `container`, `drawers`, `drawer_controller`, `machine` or `me_terminal` (the cable an ME terminal is on), and is absent when it is none of these. When someone says "this one" or "the one in front of me", look at `lookingAt` first, then `ahead`.

`world.scan` result:

```jsonc
{
  "x1":100,"z1":200,"x2":115,"z2":215,      // normalized so that x1≤x2, z1≤z2
  "heights":[[64,64,65,…],…],               // heights[z-z1][x-x1] = y of that column's surface; -1 if none
  "tops":[[0,0,1,…],…],                     // same shape; values are palette indices
  "palette":["minecraft:grass","minecraft:water",…],
  "liquidPalette":[1],                      // which palette indices are liquids
  "stats":{"minY":63,"maxY":71,"modeY":64,"meanY":64.8,"columns":256,"unloaded":0},
  "liquidColumns":12,                       // number of columns topped by liquid
  "tileEntities":[{"x":104,"y":65,"z":207,"id":"minecraft:chest"}]   // blocks with data over the full height of the area, at most 64
}
```

The surface means the highest block or liquid that would stop a person. Leaves, flowers and grass, and thin snow don't count; tree trunks do, so a tree is a spike in the height grid.

### Bot lifecycle

| Method | Params | Result |
|---|---|---|
| `bot.list` | – | `{bots:[{name,online,dim?,block?,task?}]}`, including bots created but offline |
| `bot.spawn` | `{name, dim?,x?,y?,z?, skin?:{value,signature}}` | `BotStatus`. Without coordinates, the position where it last went offline is used; if it has never been online, the spawn point. When the server has a whitelist enabled, the bot is added to it automatically. `skin` must have both value and signature. A new bot is a player of its own: a random UUID that no login name leads to (under the name of a removed bot, it is that bot's player again). Returns `denied` when the name matches a human who has played on this server (on a server without account checks the name decides who logs in, so a person coming back would meet a bot with their name) |
| `bot.profile` | `{bot, name?, skin?:{value,signature}\|null}` | `BotStatus`. Changes its player name, its skin or both, and it stays the same player: same UUID, so the same inventory, position and homes. `skin:null` removes the skin, leaving `skin` out keeps it; at least one of the two must be given. See "Changing name or skin" below |
| `bot.despawn` | `{bot}` | `{}`. Inventory and position are saved to the player save; the task is interrupted |
| `bot.remove` | `{bot}` | `{}`. Forget an offline bot (the player save is not deleted; a later bot with the same name becomes that player again and keeps using it) |
| `bot.status` | `{bot}` | `BotStatus` |
| `bot.configure` | `{bot, settings:{invulnerable?,hunger?}}` | `{settings}` |
| `bot.chat` | `{bot, message}` | `{lines, droppedLines?, cutChars?}`: how many lines were queued; how many lines were not queued because the queue was full; how many characters beyond 1000 were cut off. Speaks in public chat as that player; anything over 100 characters is split into lines automatically (breaking after punctuation or a space where possible, never cutting a sentence in the middle), about one line per second; at most 1000 characters at a time, at most 20 queued lines, the excess is dropped. A leading `/` and whitespace are stripped from every line, so chat content is never treated as a command |
| `bot.command` | `{bot, command}` | `{output:[string]}`. Runs a command as that player (without the `/`; at most 100 characters including the slash, otherwise `bad_request`). `output` is the messages the server sent back to it at the moment of execution; anything that arrives later comes as `bot.message` events. The command must start with all the words of some entry in the mod config's `allowedCommands`, otherwise `denied`. More than about 8 chat lines and commands combined in a short time also returns `denied` (any more and the server kicks it for spamming); wait a few seconds and try again |
| `bot.tell` | `{bot, to, message}` | `{output:[string]}`. Whispers to another bot with the server's own `/tell`, handed straight to the command system: one message of up to 4000 characters, line breaks kept, not counted against the pace of chat lines. Only between bots, since no client has to show it: `not_found` when `to` is not another bot, `offline` when that bot is not in the game, `denied` when `tell` is not in `allowedCommands`, `too_large` beyond 4000. The other bot gets a `whisper` event with `isBot:true`. Bodies from before it answer `unknown_method`; the brain then sends an ordinary whisper. Not yet tested in the game |
| `bot.look` | `{bot, x,y,z}` | `{}` |
| `bot.snapshot` | `{bot, radius?=12}`, radius 0–31 | A read-only first-person snapshot, see below; does not change position or facing and does not load missing chunks |
| `bot.drop` | `{bot, items:[ItemFilter]\|all:true}` | `{dropped:n}`, dropped in front of it |
| `bot.probe` | `{bot, x,y,z}` | The contents of `world.block`, plus `{canDig, digTicks, toolSlot, inReach, needs, candidates:[{slot,item,harvest,strength,ticks,level?,classes?,excluded?}], shearing?, protection?}`: whether it can dig this block now, with which tool, and how long it takes, see below; `protection` means the server's own protection won't let it touch this cell (see "The server's own protection" under "Tasks"), even when a tool could dig it |

`bot.snapshot` reads the actual eye position/line of sight and the blocks within the same server-tick-thread handler: `{version:1,bot,dim,tick,time,capturedAt,captureDurationMs?,camera:{eye:{x,y,z},look:{x,y,z},yaw,pitch},blocks:WorldBlocks}`. `eye/look` keep their raw values; `tick` is the total world tick, `time` is the world time, `capturedAt` is a server millisecond timestamp. `captureDurationMs` counts only the time spent inside the capture handler, excluding waiting for the tick, the network and JSON serialization of the response. The range is centered on the cell the eyes are in, `2*radius+1` wide, with height clipped to 0–255; the maximum radius of 31 comes from the 64-blocks-per-side limit of world.blocks. `blocks` uses the same palette/runs/unloaded, keeping GT extended metadata, with unknown cells as `?`. Entities, dynamic TEs and client rendering results are not included; the brain separately renders the snapshot into an image, and the image represents the moment of capture.

`needs` in `bot.probe` is what tool the block itself says it needs (Forge's `getHarvestTool(meta)`, `getHarvestLevel(meta)`): `{tool?, level?, toolRequired}`. `tool` is the name of the tool class (`pickaxe`, `axe`, `shovel`, GregTech's `wrench`, `cutter`...), and `level` is the minimum level; when the block names no class, these two are absent, and each tool decides for itself whether it can dig (vanilla tools go by the block's material). `toolRequired:false` means the block's material does not require a tool; it does not guarantee the block drops itself or drops anything at all: drops are still decided by the block and the tool used. When it cannot be read, it carries `unreadable:true`.
`candidates` is the result for this cell of an empty hand and of each non-stackable thing the bot carries: `harvest` is the game's judgment of whether it qualifies to harvest (Forge's `canHarvestBlock`, additionally requiring progress), not a drop table, and not "an item will definitely drop"; `strength` is the fraction dug per tick (0 means no progress at all: this modpack disables vanilla tools like the iron pickaxe, and that is what it looks like); `ticks` is how long it takes (-1 means it cannot dig it); `level` is the level this tool self-reports for the `needs.tool` class (`getHarvestLevel(stack, class)`, -1 means it does not count as that class; **GregTech tools report their own level for any class**, so whether they can dig depends on `harvest`); `classes` is which tool classes it considers itself, with each level (GregTech tools don't report this).
`shearing` appears only when the block declares Forge `IShearable`: `{item:"minecraft:shears", shearable:bool}`, its `isShearable` answer for a pair of vanilla shears; when the method errors, `shearable` is omitted and `unreadable:true` is carried. The absence of this entry does not mean other mods' tools certainly cannot shear it. The query never calls `onSheared` or `getDrops`, and never samples one random drop to pass off as the full drop table. To actually shear, use `use` with `left:true` and specify the shears; automatic digging picks tools by speed and may still choose the empty hand for plants.
In-game testing (`tools/check-harvest.py`, test server): BOP flax `foliage/3` and vanilla leaves both report that shears can be used; the query changes neither the block nor the inventory; auto-digging flax does not recover the flax plant, left-clicking with shears gives the plant, and shearing leaves gives leaves. BOP plants' normal drops are random; see the terrain manual for the exact rules, and don't judge one occasion of nothing dropping as a program bug.
In-game testing (test server): for the steel pipe casing block (`gregtech:gt.blockcasings2` 13), `needs` is `wrench` level 2; the iron pickaxe has `classes {pickaxe:3}`, `level -1`, cannot dig; a wrench with no material data (from `/give`) has `level 0`, cannot dig; a steel wrench has `level 3`, 25 ticks. Stone is `pickaxe` level 0; the iron pickaxe has `level 3` but `strength 0`.

`allowedCommands` default: `home`, `sethome`, `delhome`, `homes`, `spawn`, `back`, `tell`, `msg`, `w`, `tpa`, `tpaccept`, `team join`, `chunks claim`, `chunks unclaim`, `chunks load`, `chunks unload`, `chunks info`. The `chunks` commands are ServerUtilities': each acts on the chunk the bot stands in, for the team it is on; `chunks unclaim_all` and `chunks unload_all` are left off the list. They have not been run by a bot in the game yet.
An entry can be several words: `team join` allows only `team join …`, not `team leave`. The `home` task is also bound by this list.
In-game testing on this server (ServerUtilities): `sethome name` replies `Home 'name' set!`; `home list` replies `Alu: 1 / 99: name, …`; a nonexistent home replies `Unknown Home: 'name'!`.

Calling `bot.spawn` again on a bot that is already online returns `bad_request`; check `online` in `bot.status` first.

**Changing name or skin** (`bot.profile`). A bot is a player by its UUID, kept with the bot in the body's save (`aiplayer/bots.json` in the world); its name is only what it is called. A bot saved before the body kept UUIDs keeps the one it has always had, the offline UUID of its name, so it stays the same player too.
- Refused, with nothing changed: an invalid name or skin (`bad_request`, same rules as `bot.spawn`); no such bot (`not_found`); a name another bot has, a name a player online has, or a name a person has played here under (`denied`). A different case of its own name is a rename.
- Offline, only what is kept for its next login changes. Online, it logs out and straight back in where it stood, so that the others in the game see the new name and skin (the game announces "Lua (formerly known as Alu) joined the game"). Its task fails with `interrupted` ("the bot went offline: rejoining as …") and the queue is canceled; give it work again afterwards. Asking for what it already has (same name, the same skin, removing a skin it does not have) changes nothing and does not rejoin.
- Events of an online change, before the response: the `task.update`s of the interrupted and canceled tasks; `bot.despawned {bot:<old name>, reason, rejoin:true}`, where `rejoin` says it is coming straight back (whoever acts on a bot being taken offline should ignore it); the welcome messages as `bot.message`; `bot.spawned {bot:<new name>, was:<old name>}`, with `was` only when the name changed. If it cannot log back in, the response carries `rejoinError` (why), it is offline, and a `bot.despawned` without `rejoin` follows.
- The whitelist keeps players by UUID: an entry the bot has gets the new name. Bot settings, the circuits it watches (`machine.circuit` carries the new name) and the body's save go with it.
- Main thread: offline it is bookkeeping only; online it costs what `bot.despawn` plus `bot.spawn` cost (the player save is written and read once).
- What follows the UUID follows it: the vanilla player save (inventory, armor, position, experience) and what other mods keep by UUID, such as ServerUtilities homes. A few mods keep their own player files by name (on GTNH, in `playerdata/`: Baubles `<name>.baub`, Thaumcraft `<name>.thaum`, Twilight Forest `<name>.tf`); under the new name those start empty, and their old files stay under the old name.
- Old and new together. A new brain on an old body gets `unknown_method`: renaming there is only the brain's own setting, and the next `bot.spawn` creates a new player under the new name while the old one stays behind; a skin can only go with the next `bot.spawn` (an old body keeps a skin it was given, and a `bot.spawn` without `skin` does not remove it). An old brain on a new body never calls `bot.profile`; if another client renames its bot, its requests under the old name get `not_found`. A new body reads a save written by an old one as before (every bot the offline player of its name). Going back to an older body is lossy: it ignores the saved UUID and treats every bot as the offline player of its current name, and its next save drops the UUIDs, so a bot created or renamed by a newer body becomes another player (its save stays in the world under its UUID).

When it comes online, the server and other mods send it a dozen or so lines of welcome messages; these all appear as `bot.message` events. The echo of `bot.command`, besides being in the response, is also sent as `bot.message` events, one per line.

`BotStatus`:

```jsonc
{
  "name":"Alu","uuid":"…","online":true,"dim":0,
  "pos":{"x":10.5,"y":64.0,"z":-3.5},"block":{"x":10,"y":64,"z":-4},
  "yaw":90.0,"pitch":0.0,"onGround":true,"sprinting":false,"inWater":false,   // sprinting: sprinting right now (automatic on straight level stretches, see the sprint config)
  "health":20.0,"maxHealth":20.0,"food":20,"xpLevel":0,
  "heldSlot":0,"held":Item|null,
  "inventory":[{"slot":0,"id":"…","meta":0,"count":1,"name":"…","durability":0.83}],  // slots 0–8 hotbar, 9–35 inventory; durability is the remaining fraction, tools only
  "armor":[Item|null ×4],
  "worn":[Worn],                   // things worn outside the armor slots; absent when none; see below
  "aboveGround":10.04,             // how high the feet are above the first block (or liquid surface) below that would stop a person; 0 when standing on the ground; absent when nothing is within 256 blocks below or it is not loaded
  "motion":{"x":0.0,"y":0.18,"z":0.0},   // how far it actually moved in the last tick (blocks/tick; 20 ticks per second)
  "freeSlots":20,
  "task":TaskInfo|null,"queue":[TaskInfo],
  "settings":{"invulnerable":true,"hunger":false},
  "skin":true                      // it has a skin: online, the signed textures are in its player's profile, the one others are shown; offline, one is kept for its next login. Absent when it has none
}
```

An offline bot has only `name uuid online settings task queue`.

Worn: one thing worn outside the armor slots. Some mods put what a player wears in their own slot (the back slot of the Adventure Backpack mod: backpack, copter pack, coal jetpack, one at a time).

```jsonc
{"slot":"back", "id":"adventurebackpack:copterPack","meta":0,"count":1,"name":"Copter Pack",
 "tanks":[{"fluid":"fuel","name":"Fuel","amount":15806,"capacity":16000}],   // the tanks it draws for the player (the fluid levels in the screen corner), same as tanks in world.block
 "data":{"wearableData":{"status":2,"fuelTank":{"FluidName":"fuel","Amount":15806},"inventory":[],"tickCounter":1}},  // the data it stores itself (NBT), as is
 "dataCut":true}                  // present only when parts of data were cut off (at most 5 levels, 12 entries per list, about 3000 characters)
```

The keys of `data` are names chosen by that mod, values as is; the body does not interpret them (for the Adventure Backpack copter pack, `wearableData.status` 0 off, 1 normal, 2 hover is the meaning in that mod's code).

### Mod clients

Some mods put half of what a player does in the client: pressing a key it adds, right-clicking certain of its items, clicking buttons drawn on its screens, what it does while jump is held. The client computes, then sends the server its own message. A bot has no client, so the body does the client half for it: following that mod's client code, it sends the mod's own message and hands it to that mod's handler on the server, the same as if a real client had sent it. What happens is up to that mod; the body only reports the visible changes.

Adventure Backpack is the one covered in full:

- Its two keys: `keys.adventureBackpack.openInventory` (opens the screen of the item on the back; when holding a backpack in hand, opens the one in hand; pressing again while its screen is open closes it) and `keys.adventureBackpack.toggleActions` (wearing the copter pack: sneak-press toggles on/off, plain press switches between normal and hover; coal jetpack: sneak-press toggles on/off; backpack: plain press toggles tool cycling, sneak-press toggles night vision; holding the hose: switches which tank it connects to).
- Right-clicking its three items (in the air): the client asks the server for that item's screen. `screen.open {item}`, the `use` task, and the carried bag of `deposit`/`withdraw` all go this way, so these three can open their screens from the hand, and a backpack can be used as a carried bag.
- The `equip` / `unequip` buttons on the screen (see "Controls on a screen" above).
- Holding jump: with the copter pack on and fueled, it lifts the player up (its client's `elevate`, right after this mod's own per-tick hover and slow fall); with the coal jetpack on and steamed, it tells the server "jump is being held", and the upward push is done by its server-side code. Holding jump is the `hold` task.
- The few lines its client prints (`CopterPack: Normal Mode.` and the like, when the Chat Spam config is on) are treated as messages the bot receives: they go into `bot.message` events and also into `said` of `bot.key`.

Two more mods have only a button each:

- Tinkers' Construct: the `stencil:<id>` shape buttons of the Stencil Table (see `screen.open` below).
- Steve's Carts: the Cart Assembler's `{"key":"assemble","kind":"button","label":"Assemble cart"}` (`label` is `Modify cart` when a cart is in it to be changed). `screen.press` does what the GUI's click does: the mod's packet 0 with no data, handed to the assembler of the open screen. The assembler ignores that click while it has errors, so the body reads them first and fails with `invalid` carrying the assembler's own sentences (no hull, modules that don't fit together, a cart in the output slot); it also fails with `invalid` when the assembler is already assembling, or when it did not start. Starting checks no fuel: without fuel the assembly begins and stands still. The body inserts no modules or fuel and does not wait for the cart. Written against the bytecode of StevesCarts 2.3.15; not yet run in the game.

There is also the quest book (BetterQuesting): its screen is drawn entirely in the client; for the messages its buttons send, see "Quest book buttons" below.

**Screens drawn only in the client**: some screens don't exist on the server at all (not a container, no slots); the client draws them itself and handles clicks itself, then sends the server the mod's own message. The body does not draw these screens for the bot, so it cannot open them; what their buttons do is done by dedicated methods. Currently only the quest book:

```jsonc
{"screen":"the quest book (BetterQuesting)", "item":{"id":"questbook:ItemQuestBook"},   // right-clicking it in the client opens it
 "key":"key.betterquesting.quests", "keyName":"Open Quests",                            // pressing it in the client opens it
 "instead":["quest.submit","quest.check","quest.choose","quest.claim"]}                  // methods that do what its buttons do
```

- `clientOnly` in `bot.keys` lists those that have a key; pressing that key with `bot.key` gives `bad_request`, with a message saying what it opens only in the client and which methods to use.
- When `screen.open {item}` right-clicks holding that item and no screen appears, the result is `{open:false, clientOnly:{screen, instead, text}}`: this screen will not appear, so there is no need to keep waiting.

| Method | Params | Result |
|---|---|---|
| `bot.keys` | – | `{keys:[{key, name, category}], clientOnly?}`: the keys the body can press. `key` is the name the game itself gives this key; `name` and `category` are its name and group in the game's "Controls" settings (English). `clientOnly` is keys that exist in the client but only open a screen that doesn't exist on the server (see "Screens drawn only in the client" above); they cannot be pressed |
| `bot.key` | `{bot, key, sneak?=false}` | Presses this key once like a player; `sneak` means pressing while holding Shift. Result `{key, screen?, changed?, said?}`: `screen` is the screen open after pressing (same as `screen.look`; if one was open before and closed by pressing, it is `{open:false}`); `changed` is the values that changed in the data stored by worn things `[{slot, key, was?, now?}]` (`key` is the path in `data`; an empty string means the item itself was swapped; at most 30); `said` is what the game said to it as a result of this press. When nothing changed, only `key` is present. Available only when no task is running (otherwise `busy`: a key might open a screen); a key that doesn't exist is `bad_request`, and the message lists the ones that do |

In-game testing (test server): the copter pack filled to 16000 mB with 16 diesel cells; sneak-pressing toggleActions took `status` 0 → 1 and said `CopterPack: Normal Mode.`; pressing again (not sneaking) took it 1 → 2, `Hover Mode.`; while hovering, `hold {jump:true, y:104}` rose from y 94 to 104.04 in 56 ticks and stayed there; `hold {toward}` went 29 blocks west (top speed 0.7 blocks/tick), and after release slid another 7.7 blocks; `hold {sneak:true, y:86}` landed in 61 ticks; sneak-pressing toggleActions turned it off. Without doing the client half while holding jump (removing `elevate` from the body), the same `hold {jump:true}` did not rise a single block in 100 ticks.

**Map waypoints (Share Where I am)**: the mod behind the Share button of JourneyMap's waypoints and the keys that share or point out a place. Its client sends the server a waypoint and the server passes it on to every client, which prints it in chat (`[JourneyMap] <player> shared a waypoint:`, then the name, the coordinates and `[Save]` `[Edit]` `[Toggle]`, then the note as a grey line) and saves it to the player's map when they click. A bot shares one by sending that same message; what the players send is read on its way in and told as the `waypoint` event. Nothing shows whether anyone saved a waypoint, and a player's own waypoints cannot be read until they share them. The mod is reached by name only: without it `waypoint.share` is `not_found` and no `waypoint` events come.

| Method | Params | Result |
|---|---|---|
| `waypoint.share` | `{bot, name, x,y,z, dim?, color?=0xFFFFFF, note?}` | `{name, x,y,z, dim, note?}`: what was sent. Shares the place with every online player as that bot. `dim` defaults to the dimension the bot is in; `name` is cut to 64 characters and `note` to 200, both made one line without formatting codes; `y` outside 0–255 or an empty `name` is `bad_request` |
| `plan.share` | `{bot, name, data}` | `{name, chars}`: what was sent. Shares a production plan with every online player as that bot, on Not Enough Items' chat item link, the way the GTNH Planner client mod's Share in chat does: a client with the planner prints `<bot> shared the plan [name]` and opens the plan on a click, any other client sees NEI's own link to a paper named after the plan. `data` is the planner's own plan text (its save, gzipped and base64-encoded) and is passed on unread; `name` is cut to 64 characters and made one line. `not_found` when this server's NEI links no payloads, `too_large` beyond 28000 characters of `data`, `bad_request` for an empty `name` or `data`. Nothing shows whether anyone opened it. Bodies from before it answer `unknown_method`. Not yet tested in the game |

Not yet tested in the game: written from the source of Share Where I am 2.1.11 and JourneyMap 5.2.24.

**Settings**: `invulnerable` (on by default) takes no damage, and monsters don't target it; `hunger` (off by default), when off, the food level does not drop.
Eat with the `use` task (hold the food and right-click); once `hunger` is on, it will starve to death if nobody tells it to eat.

**Death**: same as a player. Sends `bot.death`; the current task fails with `interrupted` and the queue is cleared; it respawns automatically after about 1.5 seconds (sending `bot.spawned`), with position and drops following server rules. Between death and respawn, `health` in `bot.status` is 0.

**Kicked or logged in elsewhere**: it goes offline and stays offline (sends `bot.despawned`, with `reason` being the kick reason), and needs `bot.spawn` again.

**Server restart**: bots that were online before the restart come online automatically about 2 seconds after the server starts, and unfinished tasks start over from the beginning.
Area tasks therefore just carry on; but `withdraw` takes another batch, and the load `haul` was carrying in hand at restart stays on the bot and is not delivered.

### Items, recipes, stock (read-only)

Recipe data all lives on the server: crafting table recipes, the recipes of each GregTech machine, furnace recipes. The index is built about 20 seconds after the server starts; before that these methods return `busy`, so try again in a few seconds.
Item names are the server's English display names (e.g. `Electric Motor (LV)`, `Copter Pack`).

| Method | Params | Result |
|---|---|---|
| `item.search` | `{query, limit?=12(≤40)}` | `{items:[{id,meta,name, recipes:{crafting,machine,smelting}, ores?:[ore dictionary names]}]}`. Each word of query must appear in the name or id; the closest matches come first |
| `recipe.find` | `{id, meta?=0, bot?, crafting?=4, machines?=8, machine?}` | How this item is made, see below. When `machine` is given, only recipes of machines whose name contains it are listed |
| `world.machines` | `{radius?=32(≤64), name?, limit?=30(≤60)}` + center | Nearby GregTech processing machines (single-block ones, and the controllers of multiblock machines), nearest first: `{machines:[{x,y,z,name,id,meta,recipes,tier,inputSlots,outputSlots,active,progress?,maxProgress?,storedEU,inputVoltage,switchedOff?,autoOutput?,dist}], total}`. `autoOutput` is present when auto-output on a single-block machine's screen is on (absent when both switches are off): `{items, fluids, side?, to?:{x,y,z,name}, outputFaceIsFront?}`; whichever of these is on gets pushed, as soon as it is made, from the output face `side` into the adjacent `to`, rather than staying in the output slot; with `outputFaceIsFront`, the output face is its front, and nothing can be pushed out. `recipes` is which kind of recipe it runs (same name as `machine` in `recipe.find`, e.g. `Lathe`), `recipeKey` is that recipe kind's page in the recipe book (the `key` in `handlers.json`), and `circuit` is the programmed circuit it is currently set to (absent when not set); `id`+`meta` is the pair for this machine as an item, directly comparable with `machines` of each recipe page in the recipe book's `handlers.json`; `storedEU` of 0 means no power; when `name` is given, only machines whose name or `recipes` contains it are listed |
| `recipe.overclock` | `{eut,ticks,recipeKey,machine?:{x,y,z},tier?,bot?,dim?}` (either machine or tier) | Read-only overclock prediction from the installed GT's NEI, see below |
| `world.stock` | `{items:[{id,meta?} \| {ore}], radius?=32(≤64), areas?}` + center | Where these things are stored: `{items:[{id,meta?\|ore, total, places:[{x,y,z,container,kind?,cover?,side?,network?,through?,shared?,readBy?,dim?,moreNetworks?,count,items?}], morePlaces?}], containersLookedInto}`. It checks every chest, drawer (real amounts) and other block with an inventory in loaded chunks within the radius, plus the networks behind lit ME terminals (recorded on the terminal nearest the center: `kind:"me_terminal"`, `side` is which face the terminal is on, `network` as in `world.containers`; `count` covers only the network's own storage, while chests, drawers and barrels faced by storage buses and networks read through interfaces are places of their own, see "Counting each store once" above; one network counts as one in `containersLookedInto`); at most 6 ordinary places are listed per item, largest amounts first, plus every place another answer might also report (`me:`, `shared`, with `readBy`, outside the range), which never fold into `morePlaces`. When several queries are to be combined, give each the same `areas` (the list of boxes `{x1,y1,z1,x2,y2,z2}` they cover together): a block inside one of the boxes but outside this query's own range is left to the query whose range holds it; when combining, keep the first entry per key and subtract the repeated counts from `total`. When querying by ore dictionary name or without meta, each place carries `items`: exactly which kinds (id, meta, name, count), usable directly for `withdraw` |

Added `recipe.tradeRules {id,meta?=0}`: reads, read-only, the native static rules for matching goods from the installed vending machine `TradeDatabase`, returning `{source,scope,trades:[{group,cooldownSeconds,maxTrades,products,inputs,nonConsumedItems,currency,requirements}],unavailable?}`. Cooldown is in real-world seconds; maxTrades=-1 means no limit on total trades; currency values are in native currency units, not necessarily a count of high-denomination coins. BQ conditions in requirements also carry the exact string questId. It does not query the current player's eligibility, wallet, remaining allowance or current cooldown, and does not perform the trade. The brain interprets this handler's NEI "other" as goods; machine/catalyst uses from find_uses are placed separately in data.performedBy, and filtering/paging of ingredient uses is unchanged.

`recipe.overclock`: keeps `{baseEut,baseTicks}`; on success it also carries `{eut,ticks,overclocks,scope,source,machine?}`; when it cannot compute, it carries `unavailable` and returns no guessed values. `machine` uses the standard `EUOverclockDescriber` of the loaded GT basic electric machine itself; `recipeKey` must match the machine's recipe page. `tier` is an explicitly chosen model of a standard electric single-block machine at 1A, and does not stand for any arbitrary machine of that tier. It calls the installed `EUOverclockDescriber.createCalculator / OverclockCalculator` (the same path as NEI) and does not change the machine. Only standard describers known not to read recipe special metadata are accepted; it does not compute for special describers, or when a multiblock's furnace heat/parallels/amperage/speed and power multipliers/overclock mode are unknown. The prediction does not guarantee the recipe can actually run. A single-block machine in `world.machines` that is currently running may also carry `currentEUt` (the machine's own mEUt); `maxProgress` is the actual ticks of that run.

`recipe.find` result:

```jsonc
{
  "item":{"id":"adventurebackpack:backpackComponent","meta":6,"name":"Copter Blades"},
  "crafting":[{
    "index":0,              // the recipe parameter of the craft task
    "gives":1,              // how many one craft gives
    "grid":"3x3",           // "2x2" ones don't need a crafting table
    "ingredients":[
      {"count":4,"name":"Shaft (Refined Iron)","id":"IC2:itemRecipePart","meta":12,"have":0},
      {"count":3,"name":"Steel Screw (any screwSteel)","ore":"screwSteel","example":{"id":"gregtech:gt.metaitem.01","meta":27305},"have":0},
      {"count":1,"name":"Single Use Screwdriver (any craftingToolScrewdriver)","ore":"craftingToolScrewdriver","example":{…},"alternatives":6,"tool":true,"have":0}
    ]
  }],
  "machines":[{
    "machine":"Lathe","tier":"LV","eut":16,"seconds":2.5,
    "inputs":[{"id":"…","meta":0,"name":"Steel Bolt","count":1}],     // notConsumed:true ones must be placed in the machine but are not consumed (programmed circuits, molds)
    "fluidInputs":[{"name":"Molten Steel","mb":18}],
    "outputs":[{"id":"…","meta":0,"name":"Steel Screw","count":1}],
    "fluidOutputs":[…]
  }],
  "machineRecipeCounts":{"Lathe":1,"Fluid Solidifier":3},   // how many recipes each kind of machine has; by default at most 2 are listed per machine kind
  "smeltedFrom":[{"id":"…","meta":0,"name":"…","count":1}],
  "total":{"crafting":1,"machines":4,"smelting":0}
}
```

- Each entry in `ingredients` is either one definite item (`id`, `meta`; no `meta` means any variant works) or an ore dictionary name (`ore`: any item registered under that name works; `example` is one of them).
- `tool:true` is a hint from the ore dictionary registration that it is a crafting tool; it does not guarantee it won't be consumed or has enough durability. `containerItem:true` (when `bot` is given and a matching item it carries declares a crafting return) means something may be returned; it may be the worn tool, a different item (a full bucket becoming an empty bucket), or it may be used up and vanish. Hooks that actually consume/return items are never called for a query.
- `have` is how many the bot currently carries, when `bot` is given.
- Some mods' own recipe types have ingredients that cannot be read; these are marked `unreadable:true`, and `craft` cannot make such recipes.
- `tier` is the lowest machine tier computed from `eut`.

A multiblock machine appears in `world.machines` as its controller, with different fields:

```jsonc
{
  "x":-569,"y":69,"z":41, "name":"Electric Blast Furnace", "id":"gregtech:gt.blockmachines","meta":1000,
  "kind":"multiblock",
  "formed":true,                      // structure complete. When false, the buses and hatches below are empty and unusable
  "recipes":"Blast Furnace", "recipeKey":"gt.recipe.blastfurnace",
  "inputVoltage":1024, "tier":"EV",   // the combined voltage the energy hatches can supply and the corresponding tier; a recipe's eut cannot exceed it
  "heat":3801,                        // only blast-furnace types have this: the furnace heat given by the coils; a recipe's special cannot exceed it
  "active":false, "progress":40, "maxProgress":200, "switchedOff":true,
  "idleReason":"No valid recipe found",        // when not working, the reason shown on the machine's own screen (English); incomplete structure and maintenance problems are also written here
  "inputBuses":[ {"x":-568,"y":69,"z":41,"name":"Input Bus (LV)","kind":"input bus","slots":4,"usedSlots":4,"circuit":2,
                  "attached":[{"x":-568,"y":69,"z":42,"name":"Hopper","kind":"hopper"}]} ],
  "outputBuses":[ {"x":-570,"y":69,"z":41,"name":"Output Bus (LV)","kind":"output bus","slots":4,"usedSlots":0,
                   "passesTo":[{"x":-570,"y":69,"z":42,"name":"Chest"}]} ],   // when the output bus doesn't keep things, they end up in these chests
  "inputHatches":[ {"x":-570,"y":69,"z":40,"name":"Input Hatch (LV)","kind":"input hatch","capacity":16000,
                    "fluid":"argon","fluidName":"Argon","amount":16000} ],
  "outputHatches":[ … ],
  "dist":12.4
}
```

- Buses and hatches are containers too: `deposit` / `withdraw` can be used directly on their positions, going through their own screens just like with a chest.
- `attached` means this port has a hopper or pipe auto-feeding or auto-extracting: an input bus may stay full, and what is in an output bus may not stay there.

### Screens (general)

A player uses anything with a screen through the same set of actions: open, look at the slots, click, close. Tasks like deposit/withdraw, processing and crafting are ready-made ways through particular kinds of screens; the methods below are the layer beneath them, for screens without a ready-made task. They don't care which mod a screen belongs to; what a click does is up to the screen itself. Available only when the bot has no task running (otherwise `busy`).

| Method | Params | Result |
|---|---|---|
| `screen.open` | `{bot, x?,y?,z?, item?:{id,meta?}, side?, hit?:{x,y,z}, sneak?=false}` (at least one of position or item; they can be combined) | Right-clicks to open the screen of a block within reach, or takes that item it carries into hand and right-clicks to open its screen (when that item's screen is drawn only in the client, the result carries `clientOnly`; see "Screens drawn only in the client"). `side` (which face to click), `hit` (which point on the face, each 0–1) and `sneak` (click while sneaking) mean the same as the parameters of the same name on the `use` task: some blocks open different screens depending on the face clicked and whether sneaking (sneak-right-clicking the face of a machine that has a cover opens the cover's screen). When `side` is given, the body must already be standing in front of that face. When right-clicking with an item, some mods' items only request the screen in the client, and the body does as its client does (see "Mod clients"). The result is the same as `screen.look`. Out of reach is `out_of_reach` (walk over first), rejected is `denied` (the message says what by: the server's spawn protection includes its range, other mods such as land claims only say it was rejected), and not carrying that item is `no_material` |
| `screen.look` | `{bot}` | `{open, screen?, slotCount?, slots?:[Slot…], cursor?:Item}`. Some screens appear only a moment after being opened; then `open:false`, so look again shortly |
| `screen.click` | `{bot, slot, button?=0, shift?=false}` | Clicks one slot: `button` 0 left, 1 right; `shift` means clicking while holding Shift. Exactly the same as the click the game's own screen sends. The result is `screen.look` after the click |
| `screen.press` | `{bot, key, panel?, button?=0, shift?=false}` | Presses something on the screen other than a slot (see "Controls on a screen" above): a switch flips; a panel opens (closes if already open); a button does its thing; a fluid slot fills or empties according to the container held on the cursor (`button` 0 left, 1 right). The result is the same as `screen.look`. When the screen has no such control, or it is display-only, it is rejected as such |
| `screen.set` | `{bot, key, panel?, value}` | Sets a switch, number, text or option to `value`. Read-only controls give `denied` |
| `screen.close` | `{bot}` | Closes it; anything still held on the cursor goes back into the inventory (dropped at its feet if there's no room) |

Slot: `{slot, own?, item?:Item, x?, y?, class?, takesNothing?, takes?, accepts?, ghost?, index?, role?}`. The screen's own slots carry `x`, `y`: where the screen draws it (pixels counted from the screen's top-left corner); players recognize slots by position; screens that lay out their own slots (GregTech's) don't have these two. `class` is this slot's kind in the code (class name, e.g. `SlotPattern`, `SlotOnlyTake`); ordinary slots don't carry it. In-game testing (Tinkers' Construct Part Builder): slots 0 and 1 are `SlotPattern` (x 40, y 27 / 45), slots 2 and 3 are material slots (x 58), slots 4–7 are `SlotOnlyTake` (x 102, 120). On the screens of GregTech machines and buses, the machine's own slots carry `index` (which slot it is in the machine's inventory) and `role`: `input` input slot, `output` output slot, `special` special slot (molds and data sticks some recipes read), `battery` battery slot, `circuit` programmed circuit. In-game testing (Advanced Assembler on the test server): screen slot 0 is the special slot (machine slot 3), 1 the battery slot (slot 1), 2–10 input slots (slots 5–13), 11 the output slot (slot 14); the programmed circuit is not in a slot but is a `circuit` control. `slot` is the number used for clicking; `own:true` is a slot in the bot's own inventory (its own empty slots are not listed); `takesNothing:true` is a slot nothing can be put in, i.e. where the machine outputs products; `takes:[{id,meta,name}]` is, for an empty slot that accepts only certain things (fuel slot, slot accepting only fluid-holding cells and buckets, tool slot, mold slot), which kinds the bot carries that it accepts (what is held on the cursor counts too; at most 8 kinds, possibly none); when there are none, `accepts:[{id,meta,name}]` is a few items from the game's item list that it accepts (at most 4, each at meta 0), showing what category of thing it is; only a slot that accepts none of cobblestone, the bot's carried things, a few representatives (coal, empty bucket, water bucket, iron pickaxe, empty cell) and every entry in the item list counts as `takesNothing`; `ghost:true` is a display-only slot with nothing real in it (the programmed circuit setting).

Item and block position can be given together: holding the item, click that block with side/hit/sneak, keeping the screen that opens normally; with only item, it is used in the air. The existing use task still closes the screen automatically; its meaning is not quietly swapped. The native shape selection of the Tinkers' Construct Stencil Table is exposed as existing controls; screen.press sends the native StencilTable selection message and never writes the product or slots directly.

Common ways to click: Shift-clicking one of your own slots sends the item to "where it belongs" in the screen (a machine's input slot, a furnace's fuel slot); Shift-clicking a slot in the screen returns it to the inventory; left-clicking a slot picks up or puts down a whole stack, right-clicking takes half or puts down one.

### Quest book

The server's quest book (BetterQuesting): chapters, each quest's description and requirements, and a given player's progress. The four methods below only query; for the bot pressing quest book buttons for itself, see "Quest book buttons". When the server has no quest book installed, these methods return `not_found` (with `no quest book` in the message).
The quest book's content is the same for everyone and is also in the client pack, so the brain can keep its own copy (see `docs/PACKDATA.md`); then only `quest.progress` is needed.
`player` is a player name (online, or one the quest book has seen); progress-related fields are present only when it is given. A quest id is the quest book's own number: old quests are a short hexadecimal number (e.g. `47`), new quests are a full UUID.

| Method | Params | Result |
|---|---|---|
| `quest.lines` | `{player?}` | `{lines:[{name, quests, complete?, available?}], quests}`, in the order of the chapters in the quest book |
| `quest.search` | `{query?, line?, state?, player?, limit?=20(≤60)}` | `{quests:[{id, name, line?, state?}], total}`. Each word of `query` must appear in the title or description (matches in the title come first); `line` is part of a chapter name; `state` is one of `available` (unlocked, not complete), `complete`, `locked`, and requires `player` |
| `quest.get` | `{id, player?}` | See below |
| `quest.progress` | `{player}` | `{player, completed:[id…], unclaimed:[id…], known?}`. `completed` is every quest this player has completed; `unclaimed` is those among them with rewards not yet claimed. When the quest book has never seen this player, both are empty arrays and `known:false` is carried |

```jsonc
{
  "id":"47","name":"Basic Crafting: Motors","line":"Tier 0.5 - Steam",
  "description":"Motors are little devices that …",      // at most 3000 characters
  "state":"complete, reward unclaimed",                  // available | locked | complete | complete, reward unclaimed
  "requires":[{"id":"43","name":"Wired, Weird?!","complete":true}],
  "tasks":[
    {"type":"crafting","complete":true,"items":[{"id":"gregtech:gt.metaitem.01","meta":32600,"count":2,"name":"Electric Motor (LV)"}]},
    {"type":"optional_retrieval","complete":false,"consumed":false,"items":[…]}
    // other types may carry fluids:[{fluid,mb}], target+count (hunting), location:{x,y,z,dim}
  ],
  "rewards":[{"type":"item","items":[{"id":"…","meta":0,"count":15,"name":"…"}]}]
}
```

The text in the quest book is English. The order of `tasks` and `rewards` is the quest book's own order (the same as the quest files in the client pack and the brain's packdata); when the button methods below say "the Nth", they mean this order, counting from 0.

When `player` is given, there is also this player's:

- `complete` for each sub-task; `optional:true` (can be done or skipped, doesn't affect completion); `progress`: the counts the sub-task itself keeps — one number per item (or fluid), matching `items` (or `fluids`) one to one, meaning how many were submitted / counted so far; hunting, experience and the like have one number; non-counting ones like checkboxes and reaching a location have none.
- For pick-one rewards (`type:"choice"`), `chosen`: which entry in `items` they currently have selected (counting from 0); absent when none is selected.
- `buttons:{submit, claim}` (when the player is online): whether the "Detect/Submit" and "Claim" buttons on the quest screen can be pressed in their client, using the quest book's own judgment (`canSubmit`; has rewards and `canClaim`).
- `party:{name, members, claimForAll}` (when they are in a quest book party): checkboxes and submissions in a party count for the whole party; `claimForAll` is a server setting (syncQuestRewards in questbook.cfg); when true, one person claiming counts as claimed for the whole party, when false each claims their own.

### Quest book buttons

The quest book's screen is drawn only in the client (see "Screens drawn only in the client"). Each of the four things a player can do in it is the client sending the server one of the quest book's own messages (the BQ_NET_CHAN channel, NBT compressed and then sliced). The body does the client half for the bot: following the quest book client's code it assembles the same message and hands it to that channel's handler on the server, the same as if a real client had sent it. **It only touches the bot's own progress** (when it is in a party, the quest book applies it to the whole party by its own rules). Available only when no task is running (otherwise `busy`).

| Method | Params | Which click in the client | Message sent |
|---|---|---|---|
| `quest.submit` | `{bot, id}` | "Detect/Submit" on the quest screen | `betterquesting:quest_action`, action 1 |
| `quest.check` | `{bot, id, task}` | The box of a checkbox sub-task | `bq_standard:task_checkbox` |
| `quest.choose` | `{bot, id, reward, choice}` | Clicking one of the items in a pick-one reward | `bq_standard:choice_reward` |
| `quest.claim` | `{bot, id}` | "Claim" on the quest screen | `betterquesting:quest_action`, action 0 |

`task`, `reward` and `choice` are the Nth in `quest.get`, counting from 0. The numbers the quest book itself stores are not necessarily 0, 1, 2... (this modpack has 375 places where they are not contiguous; for example, the three rewards of 47b are stored as 1, 3, 4), so the body converts the position into the stored number before sending. A `task` that is not a checkbox, a `reward` that is not pick-one, or one out of range is `bad_request`.

The result (`QuestPressResult`) reports only visible changes:

```jsonc
{
  "pressed":true,
  "quest":{"id":"2","name":"Sticks 'n Stones","state":"available","was":"locked"},   // the current state, same as quest.get; was is present only when it changed
  "tasks":[                                   // submit, check: what each sub-task looks like now, task counting from 0
    {"task":0,"type":"retrieval","complete":true,"was":false,"progress":[9,5],"progressWas":[0,0]},
    {"task":1,"type":"retrieval","complete":true,"was":false,"progress":[2],"progressWas":[0]}
  ],
  "tasksDone":true,                           // all sub-tasks satisfied but the quest not yet marked complete: the quest book marks it the next time it checks this player (every 3 seconds)
  "lost":[{"id":"minecraft:log","meta":0,"name":"Oak Wood","count":2}],      // what the inventory (including armor slots) lost: taken away on submission
  "gained":[Item…], "dropped":[Item…],        // what it gained; what didn't fit in the inventory and was dropped at its feet
  "xp":{"levelWas":0,"level":1,"pointsWas":0,"points":7},
  "alsoComplete":[{"id":"60","name":"…"}],    // claim: other quests the rewards completed along the way
  "chosen":{"reward":0,"choice":1,"item":Item},   // choose
  "said":["…"],                               // what the game said to it as a result of this press (command rewards and the like)
  "party":{…},                                // when in a party, same as quest.get
  "note":"…",                                 // things to know: the quest is still locked (detection doesn't look, checked boxes are kept and count after unlocking), the choice is only in memory
  "freeSlots":28
}
```

- **When the button is greyed out in the client**, the body sends no message, and the result is `{pressed:false, button, why, quest, choices?}`, where `why` uses the quest book's own judgment: submit — the quest is already complete (whether or not the reward was claimed); claim — no rewards, not yet complete (if still locked, its prerequisites are written too; when all sub-tasks are satisfied and it is waiting for the quest book's next check, that is stated too), already claimed, pick-one not yet picked (`choices` lists the options of the unpicked reward); checkbox — already checked.
- **Submit**: the quest book only looks at unlocked quests. Sub-tasks that take things away (retrieval, fluid with `consumed:true`) take them from the inventory only at the moment of this press (this modpack has 103 of them, and not one collects automatically); for the kind that doesn't take things away, the quest book counts by itself whenever the inventory changes (it completes even if the player never presses), and this press counts again too. A still-locked quest can still be pressed (the button is lit in the client), but nothing is looked at, and `note` says so.
- **Check**: the server does not check whether the quest is unlocked (with view mode on in the client, locked quests can be opened and clicked; this server shows the view mode button), so it accepts it; when the quest is still locked, `note` says the check is kept and counts after unlocking.
- **Pick one**: the choice exists only in server memory (the quest book does not write it to the save), so after a server restart any unclaimed choice must be made again. `note` says so.
- **Claim**: items go into the inventory, and what doesn't fit is dropped at its feet (`dropped`); command rewards run on the next tick, and the only visible thing is what they say.
- Once sub-tasks are satisfied, "complete" is only marked the next time the quest book checks this player (every 3 seconds); when the result carries `tasksDone`, wait a few seconds and `quest.get` again.
- In-game testing (test server): "Sticks 'n Stones" (木棍与石头, 2), carrying 9 gravel and 7 logs, submitted while the prerequisite "Your First Night" (你的第一个夜晚, 0) was not complete: `state:"locked"`, nothing counted, `note` said 0 was missing; after 0 was completed, waiting 8 seconds changed nothing (nobody collected the 2 logs that needed taking); submitting: 2 logs taken, the two sub-tasks `[9,5]` and `[2]`, marked complete within 3 seconds; claiming gave 1 torch and 5 coins. Its progress entry in the save was identical to those of three real players who finished it with the quest book on the production server (`data` `[9,5]`, `[2]`, `claimed:1`). Checkbox: "GT6 Style Wires and Cables" (GT6 型导线和线缆, 47b) checked and completed within 3 seconds; claiming without choosing: greyed out, `choices` listed two items; choosing the 2nd (rubber dust, stored as number 1 for this reward in the quest book) and then claiming gave 8 rubber dust, pea soup and 10 coins. The locked "Get Ready to Go!" (准备出发！, f) accepted the check, and completed as soon as its prerequisite was done. "Keep Welding!" (继续焊接！, a6b, its two sub-tasks stored as numbers 1 and 2) checking the 1st (counting from 0) and "TecTech Multiblock Machines" (TecTech 多方块机器, a7a, checkbox stored as number 1) checking the 0th both got checked. Claiming the bucket from "Finally, Some Decent Fuel!" (终于，有点像样的燃料了！, 1b) with a full inventory: the bucket was dropped at its feet and appeared in `dropped`.

### Schematics

A schematic is a Schematica `.schematic` file placed in the server's `config/aiplayer/schematics/` (files can be added at any time, no restart needed); its name is the file name without the extension.
Blocks in a schematic are mapped by the registry names stored in the file, so schematics drawn in other saves work too. Placement neither rotates nor mirrors; `x y z` is the world position of the schematic's minimum corner (matching the origin shown in Schematica).

| Method | Params | Result |
|---|---|---|
| `blueprint.list` | – | `{blueprints:[{name, size:{x,y,z}, blocks} \| {name, error}], folder}` |
| `blueprint.check` | `{name, x,y,z, bot?\|dim?, layers?=true}` + the range and block options below | Compares the world against the schematic cell by cell, see below. Read-only; touches nothing |
| `blueprint.read` | `{name, from?:{x,y,z}, to?:{x,y,z}, cells?=true}` | The content of the schematic itself, independent of the world. `{name, size:{x,y,z}, blocks, materials:[{id, meta, name, count, item?, byHand?}], x,y,z, sx,sy,sz, palette:[…], runs:[…]}`. `materials` is always the materials of the whole schematic, largest first: `id`/`meta` is the block; when the item used to place it is named differently from the block, it carries `item:{id,meta}`; ones the body won't place and leaves to a person carry `byHand` (the reason). `palette` + `runs` use the same encoding as `world.blocks` (index = (y*sz + z)*sx + x, `palette[0]` is empty) and cover the cells in the box `from`..`to`; both corners are positions **inside the schematic**, counting from 0 at the lowest corner, inclusive at both ends; omitted means the whole schematic. At most 262144 cells at a time; beyond that is `too_large`, so read in chunks. `cells:false` returns only materials, no cells |
| `blueprint.put` | `{name, data}`, `data` is the file content in base64, at most 2 MiB | `{name, size, blocks}`. Overwrites one with the same name; when it is not a usable schematic, `bad_request` with the reason |
| `blueprint.remove` | `{name}` | `{removed:bool}` |

Options shared by `blueprint.check` and the `blueprint` task:

- `x1,x2` / `y1,y2` / `z1,z2`: process only part of the schematic (world coordinates, given in pairs). Large schematics are split into chunks with these, and floors into layers with `y1,y2`.
- `only:[block id]`: handle only these kinds of blocks in the schematic; empty cells in the schematic are then not processed. `skip:[block id]`: ignore these kinds in the schematic.
- `clear:[block id]`: blocks that may be dug out when in the way. Two words stand for a class: `"natural"` is the configured natural blocks (dirt, grass block, sand, gravel, snow, leaves...), `"plants"` is everything that grows (flowers, bushes, leaves, crops with no contents). Without `clear`, nothing is dug.

`blueprint.check` result:

```jsonc
{
  "name":"02_Workshop_v3","origin":{"x":-592,"y":63,"z":80},
  "box":{"x1":-592,"y1":63,"z1":80,"x2":-561,"y2":89,"z2":111},   // the range actually compared
  "cells":5294,        // number of cells in the range with a block in the schematic
  "done":10,           // already matching the schematic
  "toPlace":3823,      // currently empty, the bot can place
  "byHand":0,          // currently empty, but a person has to place them (see byHandBlocks)
  "blocked":1461,      // positions with a block in the schematic occupied by some other block
  "extra":2581,        // positions empty in the schematic that have a block
  "willRemove":4019,   // those in blocked and extra that clear allows digging and that can actually be dug
  "unloaded":0,        // cells whose chunk is not loaded and can't be seen (omitted when 0); when not 0 the result is incomplete, so have the bot move closer
  "materials":[{"id":"chisel:nucrete","meta":7,"name":"Structural Concrete","need":1874,"have":0}],  // blocks to place; have only when bot is given; when the meta of the item used to place it differs, carries item:{id,meta} (have counts that)
  "byHandBlocks":[{"id":"minecraft:chest","meta":3,"name":"Chest","count":2,"why":"it holds contents or settings"}],
  "blockedBy":[{"id":"minecraft:dirt","name":"Dirt","count":1196,"removable":1196,"natural":true}],
  "extraBlocks":[{"id":"gregtech:gt.blockmachines","name":"…","count":14,"removable":0,"holdsData":14}],
  "layers":[[63,1024,0,0,1024,0], …]     // per layer [y, schematic block count, done, toPlace, blocked, extra]
}
```

`blockedBy` / `extraBlocks` are tallied by the kind of block in the world: `removable` is how many would be dug out under the current `clear`, and `holdsData` is how many hold data (machines, chests) and will never be touched by anyone. Each list has at most 30 kinds and is omitted when empty.

**What the bot can place** is ordinary building blocks and their variants, and blocks whose orientation depends on how they are placed (stairs, logs, top and bottom halves of slabs, torches, ladders and the like): the latter are placed according to the meta of that cell in the schematic; see "Placing at a specified meta" under "Tasks"; when the meta of the item used to place it differs from the block's, the materials list carries `item` (south-facing stairs use the ordinary stairs item 0; a top slab uses the ordinary slab item). What it doesn't place and counts as `byHand`: blocks with contents or settings (chests, drawers, GT pipes and machines), blocks with no item to place them, blocks whose placing item is not an ordinary block item (doors, signs), blocks whose class has its own placement logic the body can't predict, and blocks whose meta no way of clicking can produce. Previously stairs and logs all counted as `byHand`; top slabs did not, but the item required was `stone_slab` 8, which doesn't exist at all and could never be obtained.

### Tasks

A task is something the bot spends time doing in the game. Each bot executes only one task at a time; the rest queue (at most 32).
Task state and the queue are saved with the world save and resume automatically after a server restart.

| Method | Params | Result |
|---|---|---|
| `task.start` | `{bot, task:{type,…}, mode?:"replace"\|"append"}` | `{task:TaskInfo, replaced:[id]}`. `replace` (the default) cancels the current task and the queue and starts immediately; `replaced` is the tasks it canceled; `append` adds to the end of the queue. The task state in the response is always `queued`; it starts only on the next tick (sending `task.update` then). The `task.update` events of canceled tasks arrive before this response |
| `task.cancel` | `{bot, id?}` | `{canceled:n, ids:[id]}`. Without an id, cancels the current task and the whole queue |
| `task.list` | `{bot}` | `{active:TaskInfo\|null, queue:[TaskInfo], recent:[TaskInfo]}`; recent is the 10 most recently finished, newest first |

`TaskInfo`:

```jsonc
{
  "id":"t42","type":"flatten","params":{…},
  "state":"queued|running|done|failed|canceled",
  "progress":{"done":120,"total":400,"phase":"clearing","note":"layer y=70"},
  "createdAt":…, "startedAt":…, "finishedAt":…,          // epoch ms
  "result":{…},                                           // the part already done; present also while running, failed or canceled
  "error":{"code":"no_tool","message":"…","detail":{…}}   // when failed
}
```

Task failure codes:

| code | Meaning | detail | What the brain usually does |
|---|---|---|---|
| `unreachable` | Can't walk to the target, or the target is farther than the walking limit (config `maxTravel`, default 256 blocks); the `goto` target can't be stood on, or can't be climbed to without placing blocks (see "Walking results") | may have `x y z`; for `goto` see "Walking results" | If too far, first `home` teleport to somewhere nearby; otherwise change target or ask someone |
| `stuck` | Still no progress after several attempts | | Check status and retry, or ask someone |
| `no_tool` | No tool that can dig this kind of block. The message says what it needs (tool class and level, same as `needs` of `bot.probe`) and why each tool it carries won't do | `block`, `x y z`, `needs` | Find a tool or ask someone |
| `no_material` | Not enough blocks to place | `missing`, `item` or `items` | Go fetch some or ask someone |
| `inventory_full` | Inventory full and no dropoff chest specified | | Go store things, then restart the task |
| `container_full` | The target chest has no room | | Use another chest or ask someone |
| `denied` | Rejected by the server's spawn protection, a land claim or another mod (can't dig, can't place, can't click, chest won't open), or the command is not in the allowed list | may have `block`, `x y z`; rejections by the server's own protection carry `protection` | Ask someone |
| `invalid` | Invalid parameters, or the server rejected the command | | Fix the parameters |
| `interrupted` | The bot went offline, died, or was taken to another dimension | | – |
| `internal` | Internal error in the mod | | Report to a person |
| `busy` | The recipe index is still being built (server just started) | | Try again in a few seconds |

Area tasks (`dig` `place` `clear` `fill` `flatten`) are re-entrant: after a failure, starting again with the same parameters does only the part not yet done.

Task types:

`goto`, `collect` and the six kinds of area construction (dig/place/clear/fill/flatten/blueprint) support the common `dig?`, `climb?`, `maxDrop?`: dig governs only extra digging to make a path, and never cancels digging the task explicitly specifies; climb governs placing blocks to step up; maxDrop is the per-step planned drop, 0–40. When the parameters are omitted, the body keeps the behavior of older calls: digging and stepping up allowed, and a 40-block drop when invulnerable, 3 blocks when not; the brain explicitly passes false/false/3. Restocking materials during construction, unloading, picking up items and the final walk also follow the chosen constraints. A single approach segment of the shared Navigator lasts at most 90 game seconds; an empty path with no progress, or being unable to walk while in the air, exits honestly; automatic flight is not planned.

| type | Params | Behavior |
|---|---|---|
| `goto` | `{x,z, y?, range?=1, yRange?, dig?=true, climb?=true, maxDrop?, takeBack?=false, dim?}` | Walks to within range blocks of the target horizontally. When `y` (foot height) is given, the height difference between the feet and `y` is at most `yRange`; without `yRange` it is 2 (at most 4 when range is greater than 2). Without `y`, the ground at that spot is used. With `climb:false`, it does not place blocks to climb up; with `takeBack:true`, on arrival it digs out the blocks it placed to climb this time that are within reach from where it stands. See "Walking results" below |
| `goto_player` | `{player, range?=2, climb?=true}` | Walks to a player's side; fails with `stuck` if it can't catch up within 5 minutes. `climb` as in `goto`; with `climb:false`, when it can only get there by placing blocks to climb, it fails with `unreachable`, with the message and `detail.climbingBlocksWouldTake` as in `goto` |
| `follow` | `{player, distance?=3, climb?=true}` | Keeps following until canceled. When the other player is offline, in another dimension or temporarily unreachable, it waits in place, and `progress.note` says why (when unreachable, `cannot reach <name> right now: ` plus the reason; with `climb:false` and it could only keep up by placing blocks to climb, the reason is the same sentence as `goto`'s) |
| `home` | `{name}` | Runs `/home name` and waits for the teleport to finish |
| `dig` | `{blocks:[{x,y,z}]}`, ≤256 | Digs them out one by one, nearest first. Named blocks that hold things (chests, drawers, machines) are dug just the same, as a player would dig them, and their contents drop out; area tasks (`clear` `flatten` and clearing for schematics) skip blocks that hold things (`has contents`) |
| `place` | `{blocks:[{x,y,z,item,meta?,blockMeta?}], supply?}`, ≤256 | Places them one by one, lowest first, taking materials from the inventory. When `meta` is given, only items with that meta are used (when used up, it fetches that kind from `supply`, and stops with `no_material` if it can't get any); without it, any kind with that id works, whichever kind is found first in the inventory is used, and they may be mixed (same for `fill`). `blockMeta` (0–15) is the meta of the block in that cell after placing (the one `world.block` reads): which way stairs rise, whether a log is horizontal or vertical, top or bottom half of a slab. When given, it is placed accordingly; see "Placing at a specified meta" below; when `blockMeta` is given without `meta`, the body picks which item to use (the one that can produce this meta: a horizontal spruce log with `blockMeta` 5 uses item `log` 1) |
| `clear` | `{x1,y1,z1,x2,y2,z2, dropoff?, overflow?}`, volume ≤ 32768 | Digs out every block in the box, layer by layer from top to bottom |
| `fill` | `{x1,y1,z1,x2,y2,z2, item, meta?, blockMeta?, shape?:"solid"\|"hollow"\|"walls", supply?}` | Places blocks in the empty cells of the box, lowest first. `hollow` places only the six faces, `walls` only the four sides. `blockMeta` is the meta of each block after placing, as in `place` (a whole row of stairs facing the same way, horizontal logs); when it is given without `meta`, the body picks which item to use (decided at the first cell), and fails with `invalid` if no kind can produce this meta. In-game testing: a row of five logs with `blockMeta 4` (east-west), with a stone at the west end, all five were /4; without placing by `blockMeta`, all five would be vertical /0 |
| `flatten` | `{x1,z1,x2,z2, y, fill?=true, fillItems?:[id], maxFillDepth?=3, dropoff?, supply?, overflow?}`, ≤64×64 | Levels the area into flat ground with the top layer at y: digs out everything above y, then fills holes at y and below, lowest first |
| `deposit` | `{container:{x,y,z, side?, sneak?}, items?:[ItemFilter], keep?:[id]}` | Walks over and puts items into the chest. When `container` carries `side` / `sneak`, instead of an ordinary right-click it clicks that face (sneaking or not) to open a screen, and puts things into whatever screen opens (this is how cover slots are stored to and taken from); same for `withdraw`. Without items, it puts in everything except tools, food and keep |
| `withdraw` | `{container:{x,y,z, side?, sneak?}, items:[ItemFilter], fromInputs?=false}` | Walks over and takes the requested amounts. By default it takes from recognized output slots or ordinary storage slots; only `fromInputs:true` explicitly takes machine inputs. A slot is not judged to be an output merely because a restricted empty slot rejects cobblestone; it reads the native slot declarations and what is actually accepted, and when the role is unclear it conservatively refuses and explains that a slot can be chosen with screen, rather than silently taking inputs awaiting processing. For a non-refillable output slot, if the native minimum whole/half stack exceeds the amount needed, it does not take it and returns pickupLimited |
| `haul` | `{from:{x,y,z}, to:{x,y,z}, items?:[ItemFilter]}` | Carries back and forth between two chests until the matching things in the source chest are all moved or the amount is reached. Only moves what it took out on this trip; the bot's own items are not touched |
| `collect` | `{x,y,z, radius?=8, dig?=true, climb?=true, maxDrop?}` | Picks up dropped items within range (including under water). `dig:false` digs no path at all, including old stepping blocks; `climb:false` places no stepping blocks. Older protocol calls are still allowed both by default; the brain's `collect_items` defaults both to false and can enable them explicitly |
| `give` | `{player, items:[ItemFilter]}` | Walks up to the player and throws the items to them |
| `blueprint` | `{name, x,y,z, range and block options, supply?, dropoff?, overflow?}`, at most 64×64 columns per run | Builds according to the schematic: first digs out, from top to bottom, blocks that are in the way and allowed to be dug, then places blocks, lowest first. See "Schematics" |
| `craft` | `{id, meta?=0, count?=1, recipe?=0, table?:{x,y,z}}`, or `{grid:[9 cells], gives?:{id,meta?,count?}, rounds?=1, table?}` | Hand crafting: lays out the materials it carries according to a recipe and takes the product. The first form uses recipes the server itself knows: `count` is the number wanted, `recipe` is the `index` in `recipe.find`. In the second form the caller spells out the layout; see below |
| `process` | `{machine:{x,y,z}, inputs:[{id,meta?,count}], circuit?, fluids?:[{id,meta?,count}], expect?:[{id,meta?,count}], bus?:{x,y,z}, wait?=180, leave?=false}` | Processes one batch with a GT machine: puts the inputs in, waits for it to finish, takes the products back. `machine` is a single-block machine, or the controller of a multiblock machine. `wait` is the maximum seconds to wait (5–3600). The rest is below |
| `use` | `{item?:{id,meta?}, on?:{x,y,z}, entity?:{uuid,dim}, approach?:"walk"\|"current", side?, hit?:{x,y,z}, times?=1(≤64), every?=4(1–40 tick), sneak?=false, left?=false}` | Right-clicks once, like a player: holding `item` (when not given, empty hand, and then `on` or `entity` must be given), at the air (no target: eat, drink, wear, open its own screen), the block `on` or the entity `entity` (walking over first). The face to click, the point on the face, and how many clicks can be specified. See below |
| `hold` | `{ticks(1–1200), jump?, sneak?, toward?:{x,z}, range?=1, y?, above?}` | Holds a few keys for a while, like a player: `jump` (space), `sneak` (Shift), `toward` holds forward toward the center of that block column (turning toward it while moving). It doesn't pathfind, dig or place; it bumps into whatever is in front. What pressing does is decided by the world and what is worn (wearing a running copter pack, holding jump rises and holding sneak descends). It releases and ends at `ticks`, when the feet reach `y` (rising to it from below, or descending to it from above), when the height above ground reaches `above` (likewise in both directions; 0 is landing), or when it is less than `range` blocks horizontally from `toward`. See below |
| `wait` | `{ticks}` | Waits in place |

Rules and limits:

- **Digging**: follows the vanilla digging process, with time, tool durability and drops all counted. It automatically picks the fastest tool in the inventory, but not tools that dig several blocks at once (config `excludedTools`: Tinkers' hammers, excavators, lumber axes, etc.), since they would affect blocks outside the task's range.
  With no suitable tool, things that break instantly (snow, grass) are dug by hand, while stone and the like fail with `no_tool`; the message says the tool class and level the block needs and why each tool carried won't do (wrong class, level too low, no progress at all), and `detail.needs` is the same as in `bot.probe`. When an area task skips such a block, the reason also states the required class and level.
  It does not touch blocks with data (chests, machines), liquids, bedrock or blocks right next to lava; these are recorded in `result.skipped`.
- **Placing**: there must be an adjacent block to attach to, it must be within reach, and the bot must not be standing in that cell. Cells with nothing to attach to are recorded in skipped.
- **Placing at a specified meta** (`blockMeta` of `place`, and blocks in a `blueprint` whose orientation depends on how they're placed): in the game, it is decided by two pieces of the block's own code. First `onBlockPlaced`, which looks at which face was clicked and which point on the face (a log follows the axis of the clicked face; slabs and stairs clicked on the upper half of a side are upside-down) — the body calls it as is for any block; then `onBlockPlacedBy`, which looks at the placer: which way they face (stairs rise away from the person; furnaces and chests face the person), and for pistons and dispensers also how close and how high the person stands — the body recognizes the vanilla block classes for this part, and therefore also blocks that inherit from them (various mods' stairs). When a block class writes this part its own way, the body can't predict it: it places it the usual way, compares afterwards, and if it is wrong records it in `cameOutDifferent` (see results).
  - When a player places a block, the line of sight is the direction from the eyes to the clicked point, so the body first works out which ways of clicking (which face of which neighboring cell, upper or lower half) can produce this meta, then walks to a standing spot that is within reach, where the clicked face faces the eyes, and where the viewing direction from there gives this meta (at least 10 degrees from the boundary between two directions). Once in place, it turns its head and clicks while sneaking.
  - When no way of clicking can produce it: recorded in skipped, with the reason stating which metas it would come out as (`no click gives /9 with minecraft:spruce_stairs:0: placed in this cell it comes out as /0, …, /7`). When it can be produced but the neighboring cell that needs clicking has no block: the reason states where to click (`to come out as /8 it has to be placed by clicking the upper half of the side of a block north, south, west or east of it; or the underside of the block above it; there is no such block there`), and like having nothing to attach to, it is tried again after other cells are placed. When no such standing spot can be found: the reason states which way to look and which side to stand on (`unreachable: found nowhere to stand that is in reach and gives /2 (looking south as it clicks, so standing north of the point it clicks)`). When the cell already has the same kind of block with the wrong meta: it is left alone and recorded in skipped.
  - Clicking the top surface of the same kind of slab (or the bottom surface of a top slab) merges the two into a double slab in the game, so that way of clicking doesn't count.
  - In-game testing (test server): in a one-block-wide stairwell with walls on both sides and nothing underneath, four spruce stairs with `blockMeta 2` (rising south) all came out /2; on flat ground, four steps of /0, /1, /2, /3 each came out as specified; log /4 clicked the side of the stone to its west; spruce log /5 without `meta` used `log` 1; with only the ground present, top slab /8 and upside-down stairs /4 recorded that they need clicking the upper half of a side or the underside of the block above.
- **The server's own protection**: a vanilla server silently drops a player's clicks on, digging of, and placing against blocks it protects (no event, nothing changes, the screen that should open doesn't). Before every right-click, dig and placement against a block, the body first asks the server (`isBlockProtected`); if protected, the click is not sent, and the action ends with `denied`: the task fails, `screen.open` returns an error. The message states what it is and how large the range is, and `error.detail.protection` has the same numbers: `{x,y,z, by:"spawn protection", spawn:{x,z}, range, x1,z1,x2,z2}` — the rejected cell (when placing, the cell being placed against), within `range` blocks of the spawn point in the Overworld (the larger of the x and z directions), at all heights; when the server has ops, non-op players clicking, digging or placing here are rejected. `by` of `"the server"` means the server rejected it but it's not within the spawn area (another mod changed the rules). In-game testing (test server with spawn-protection=1, spawn point (-136, 154), range x -137..-135, z 153..155): opening the Part Builder there, right-clicking empty-handed, left-clicking, digging, placing against blocks there and putting things into a chest there all ended with `denied`, all within 0.6 seconds; when `fill` crossed into this area, the two cells outside were placed as usual and it stopped at the cell inside.
- **When walking**, it first looks for a path that doesn't modify the terrain; only when there truly is no way through does it dig through or place stepping blocks. Digging through and stepping up are done only for a complete path that reaches the target: when no complete path can be found, a partial path that doesn't modify terrain is still walked (searching again once closer), while a partial path that modifies terrain is walked only if it gets 8 or more blocks closer (previously it would dig down beside a door or tunnel under someone's foundation to get one or two blocks closer).
- **When walking**, it only digs through "natural blocks" on its own (mod config `naturalBlocks`: dirt, grass block, sand, gravel, snow, leaves, flowers and grass, etc.; stone and wood are excluded because people build houses with them) and blocks within the area the task says to clear; it never tears down anything else to take a shortcut, and never digs out blocks this task just placed.
  When it can't reach somewhere high, it builds upward using filler blocks (config `fillerBlocks`: dirt, cobblestone, etc.) as steps; it doesn't do this on the way to store to or take from a chest, so as not to use up the goods; nor when `goto` is given `climb:false`.
- **Stairs, ladders**: stairs are treated as blocks that can be stood on, and climbed by jumping up one step at a time (like a real person, with headroom needed: when stepping from one step to the next, the third cell above the step underfoot must be empty). Ladders and vines go up and down: enter the ladder cell, push toward the wall it is attached to and climb, and step out at the height where there is floor beside it; from a hole in a floor, drop down onto the ladder and let go to slide down. A cell with only a ladder (nothing underneath) does not count as a place to arrive at.
  Block shapes are judged by the boxes the game physics actually collides with (`addCollisionBoxesToList`), not the block's cached bounds: once a vanilla stair has been ray-traced by anything (a player pointing at it, a mob looking at a person), the cached bounds of that kind of stair are often a one-eighth block (only temporarily restored when an entity touches a stair), and previously this made stairs count as obstacles that couldn't be stood on, intermittently (feedback book (意见簿) f18/f19: the step at a doorway was misjudged, it couldn't get into the house, and dug down beside the door and burrowed under the foundation).
- **Pathfinding to pick up items**: the goal is for the player's pickup query range to intersect the dropped item's collision box (the player's body expanded 1 block horizontally and 0.5 blocks vertically), not a height tolerance on a map point. It re-paths after the item moves; an item vanishing by merging does not count as a pickup, and `pickedUpStacks` counts only pickups the game confirms were given to this player. Picking up can float up along a water column and sink by releasing jump; ordinary walking tasks still only find surface routes. A non-invulnerable player stops with `interrupted` when its remaining air under water falls below 80 ticks, with a message stating it is still under water; it does not automatically return to the surface; death still interrupts by the usual rules.
- **Trees**: leaves out of reach and snow on top are just skipped (`foliage out of reach`).
- **`dropoff` / `supply`** are chest coordinates `{x,y,z}` or an array of coordinates: when the inventory is full it automatically goes to dropoff to unload (keeping tools, food and one stack of stepping blocks), and `clear` and `flatten` unload once more at the end; when materials run short it automatically fetches from supply.
- **`overflow`**: when the inventory is full and no dropoff is given, `"fail"` (default) fails with `inventory_full`, and `"leave"` keeps digging and leaves the drops on the ground.
- **Filler for `flatten`** follows the order of `fillItems` (default: the configured `fillerBlocks`), using the first kind present in the inventory; dirt and cobblestone dug out are picked up and used. Columns whose hole is deeper than `maxFillDepth` are not filled and are recorded in skipped.
- **Chests**: right-click empty-handed to open the chest screen and transfer with shift-clicks. When a click is rejected by a land claim or similar, it fails with `denied`.
  Storage blocks where the click is not rejected but no screen appears (barrels) are stored to and taken from the way a hopper would.
- **ME terminal** (Applied Energistics 2): give the block the terminal is on (the cable) as the `container` of `deposit` / `withdraw`. No `side` is needed: the body recognizes which face the terminal is on, walks to the front of that face and right-clicks it to open the terminal (when `side` is given, it clicks the given face). The network's contents in a terminal are a list, not slots: when the client clicks an entry in the list, what it sends the server is "this kind of thing, clicked this way", and the body directly does what the server does on receiving that message, so the network's own rules (power use, security permissions, how much one click takes) all still apply. Taking: amounts of a full stack or more are Shift+left-clicked a stack at a time into the inventory; for less than a stack, left-click to pick up a stack, put down the wanted count in its own slot, and left-click the rest back into the list. Storing: whole stacks are Shift+left-clicked on its own slot; to store only part, pick up that stack, right-click the part to keep back into the original slot one at a time, and left-click the rest onto the list (when less is to be stored, the other way around: right-click them onto the list one at a time). Amounts are exact to the item. Results are the same as for ordinary containers: not enough in the network is `done` with `missing`, a full inventory is `inventory_full`, and the network being unable to store it is `container_full` (what didn't go in is still on the bot). A dark terminal (no power, no channel) fails with `denied`, stated in the message, and nothing is touched. When the network has a security terminal and this player lacks permission: crafting terminals and pattern terminals don't open on right-click and fail with `denied`; ordinary terminals open and list, but clicks give nothing, and when nothing at all was obtained, `withdraw` fails with `denied` and `deposit` fails with `container_full` (the message says it may be lack of room or lack of permission). `haul` without `items` (emptying the source) with a terminal as the source fails with `invalid`: a network is not emptied this way. Not done yet: fluids, placing crafting orders; for wireless terminals, the body recognizes their screen via the `container:{item:{…}}` form, but this has not been tested in-game; permissions with a security terminal have not been tested in-game either (for the scope of verification see `docs/QA_AE2_TERMINAL.md`).
- **Drawers** (Storage Drawers) are used the way a player uses them: stand at the front, left-click to punch out a stack or one item, right-click to put in what is in hand; amounts are exact. When all of one kind of thing on the bot is to go in and there is more than a stack, right after putting in the first stack it clicks again (double-click), and all the rest of that kind goes in at once; when putting in only part, it still goes in stack by stack.
  The chest positions of `deposit`/`withdraw`/`haul`/`supply`/`dropoff` can all be drawers. Sealed drawers and protected drawers fail with `denied`.
  Putting into drawers: a slot already holding the same kind comes first, then empty slots with no item assigned; if there are neither, it counts as no room.
- **`blueprint`**:
  - Without `clear`, not a single block is dug; blocked positions are skipped and left in `blockedBy` in the result. Blocks with data, liquids and bedrock are never dug under any circumstances.
  - A cell is placed only from a position "with the feet not lower than it", so floors and roofs are laid from a standing spot on the same level or higher, to avoid sealing itself underneath; it may change standing spot at the end, and the final position is whatever the actual result says.
  - When materials run short, it fetches from `supply` (taking as much as possible in the order they'll be needed next); kinds it can't get at all are skipped first while it continues placing others, and at the end it fails with `no_material`, with `error.detail.missing` listing how many of each are missing. The same happens when no `supply` is given.
  - When the inventory fills with dug-out things, they are sent to `dropoff`, and building materials stay on the bot.
  - At the end (success or failure) the result has `now`: `{cells, done, toPlace, byHand, blocked, extra}`, plus `materials` (still missing), `byHandBlocks`, `blockedBy` and `extraBlocks`, each at most 8 entries.
    When it can't reach and has no stepping blocks, it carries `needsClimbingBlocks:true`.
  - When 3 cells in a row on the same layer can't be reached, the remaining cells of that layer are no longer tried one by one, and are recorded in `skipped` under `"not tried: 3 cells of this layer in a row were unreachable"` (previously they were recorded together with the truly unreachable ones as `unreachable`): stand somewhere else (e.g. walk onto the roof first) and run it again, and they will most likely be reachable.
  - Re-running continues where it left off: cells already correct are not touched.
- **`craft`**:
  - Materials and tools must already be on the bot (`withdraw` first). Ordinary consumables are pre-checked for the whole batch of rounds; when an item actually carried declares a crafting return, only one round is pre-checked, and reuse counts are not guessed from ore dictionary names. Each round lays out only one set and takes the product once by a normal click, going through the game's real consume/return logic, then takes back leftover materials and checks again for the next round. When a tool breaks partway or returns an item that can't be used again, it stops with `no_material`, with `error.detail.missing` listing what the next round lacks (same format as `ingredients` in `recipe.find`); what has been made is kept, and materials and durability are not restored; when ordinary consumables are short before starting, it lists what the whole batch lacks.
  - `2x2` recipes are made in the carried crafting grid, with no walking. `3x3` ones need a crafting table: `table` gives the position; without it, the nearest one within 48 blocks is found (vanilla crafting table or Tinkers' Crafting Station both work; any block whose screen has a 3×3 crafting grid can be specified with `table`). When there is none nearby, it fails with `invalid`.
  - When the crafting station's grid has things someone else laid out, it doesn't touch them and fails with `invalid`.
  - What comes out once laid out is up to the game: when what comes out isn't what was wanted, it takes the materials back and fails with `invalid`.
  - Result `{crafted, rounds, requestedRounds, item:{id,meta,name}, freeSlots}`: `crafted` is the number of products actually taken out, `rounds` is the number of rounds completed, `requestedRounds` is the number of rounds this batch asked for; the completed part is kept while running, on failure and on cancellation. `count` is still the number of products, rounded up into rounds (with 2 per round and 5 wanted, it makes 3 rounds, 6 in total).
  - **The `grid` form**: `grid` is the 9 cells of the 3×3 grid counted row by row, each cell being `null`, `{id, meta?}` (no meta means any meta) or `{ore:"plateSteel"}` (any item under this ore dictionary name; tools are written this way too, e.g. `{ore:"craftingToolHardHammer"}`). The `g` on each cell of shaped recipes in the recipe book's `recipes.jsonl` is the index here; shapeless recipes can be laid out any way. **Things are laid out exactly in the given cells**: empty columns on the right and rows at the bottom don't count (so recipes occupying only the top-left 2×2 don't need a crafting table), while empty columns on the left and rows at the top are part of the recipe and are not shifted away. Every clay mold in this pack is "blank clay mold + knife", and which one comes out depends only on which cell each of the two things is in.
    Those occupying only the top-left 2×2 are made in the carried crafting grid. `rounds` is how many rounds to make (1–64). `gives` is the expected product; when count (yield per round) is also given, the server may check NEI's displayed example's damage 0 against a native recipe with the same product identity/count/NBT, the same layout and the other constraints, and restores only a durability wildcard the native recipe explicitly declares; it does not generalize to "all tools ignore damage". The final decision is still the game's actual recipe and product. When materials are missing, there may be carriedIncompatible, listing carried stacks of the same item that are not in the required state.
- **Carried bag as a container**: besides a position, the `container` of `deposit` / `withdraw` can be written `{item:{id,meta?}}`, meaning "the screen this item I carry opens on right-click" (backpacks and the like). No walking is needed; the bag itself is never put into itself; when `deposit` is used this way, `items` must be listed. Not carrying the item is `no_material`; no screen opening after the right-click is `invalid`.
- **`use` on entities** (added; the meaning of the old block `on` is unchanged):
  - `entity:{uuid,dim}` comes from entity queries and is mutually exclusive with `on/side/hit`. The held item is still specified by `item`, empty hand when not given; right-click by default, `left:true` is attack. `times/every` apply to both buttons: attack with `times:2` is two attacks, not automatic combat. It clicks exactly the specified number of times, doesn't pick enemies and doesn't automatically chase to kill.
  - Each tick it re-finds the UUID, and before each click it re-checks the target's dimension, liveness, real position and reach distance. A moving target triggers re-planning to approach, following normal pathfinding and protection; at most 60 seconds of approaching in total. It uses the survival client's entity reach (eyes to a visible point on the target ≤3 blocks), not the server's looser packet-acceptance distance; for attacks it also first walks to within 2 blocks of the entity's feet (GTNH's Battlegear2 limits empty-handed attacks to 2.3 blocks), then leaves the decision to the real attack event. It never clicks through a block or an entity in front.
  - The action goes through the player's `C02PacketUseEntity` and is executed by the game's `interactWith/attackTargetEntityWithCurrentItem`; Forge `EntityInteractEvent/AttackEntityEvent`, damage, PvP, land-claim protection, tool durability, item consumption and natural drops all apply as usual. The body doesn't change a sheep's sheared flag, doesn't spawn wool directly and doesn't hand out rewards. Dropped items/XP orbs/arrows/itself, which the game doesn't allow attacking, are honestly refused, to avoid sending invalid packets and getting kicked.
  - `not_found`: the target is no longer loaded/alive (it may have vanished, died or left the loaded chunks); `wrong_dimension`: the bot doesn't match the selected dimension, or the target has moved to another loaded dimension; `out_of_reach`: no standing spot within reach and with a view could be found, with the pathfinding reason attached; `stuck`: still not caught after 60 seconds of approaching; an event being canceled is `denied`. Failure results still keep the attempted count and observations, and it never switches to another animal of the same kind.
  - Result `{clicks,entityEvents,left,used,note,entityBefore?,entityNow?,newNearbyDrops:[Entity…],gained?,lost?,heldBefore?,heldNow?,openedScreen?}`. `entityBefore` is the observation before the first click and `entityNow` at the end; `newNearbyDrops` is item entities newly appearing within 4 blocks between before and after clicking (not rewards computed out of thin air, and not guaranteed to still be there); `gained/lost` are inventory changes. `done` only means the requested click attempts have ended; **it does not mean shearing/feeding/damage necessarily happened**: look at the before/after `state`, consumption and drops; an event being canceled fails, and when nothing changed, no reason is invented. Killing the target with the last click can complete; the target vanishing while clicks remain fails. When a screen opens, the remaining clicks stop and the screen is closed.
  - In-game testing (GTNH test server, real brain + scripted model, `brain/test/live-entities.ts`): a red sheep observed from beyond 50 blocks; after the sheep moved about another 3 blocks it still reached the same UUID; shearing `sheared:false→true`, red unchanged, 2 red wool (meta 14) dropped naturally, shearing again dropped nothing more; feeding wheat consumed 1, `inLove:true`; empty-handed attack on a cow, 1 normal event, health 10→9. A nonexistent target: 0 clicks, `not_found`; after a player with the same UUID went from the Overworld to the Nether, the old target: 0 clicks, `wrong_dimension`. Before the attack distance was fixed, an empty-handed attack within 3 blocks of the crosshair was rejected by the Battlegear2 event, health unchanged, and the body honestly returned `denied` without bypassing the event.
- **`use` on blocks/the air**:
  - `approach:"current"` is only for an `on` block: from the current real eye position it checks the distance and line of sight to the specified side/hit, and clicks only if within reach; otherwise it fails immediately without moving. The default walk approaches for at most 60 game seconds in total; if an existing hovering position can reach a visible point it is used directly, and if it needs to walk closer but stays in the air for 3 seconds it fails. Failure does not automatically land or turn off flight gear, and fuel may keep being consumed.
  - `left` and `clicks` are present even when preparation fails; 0 clicks invents no right-click and no older body version. An empty-handed operation first looks for an empty hotbar slot; if there is none, it uses the native container number-key swap to move the held item into an empty carried slot, and only when there is truly no room is it inventory_full.
  - `fluidContainer.worldFill:"block_click"` means the confirmed native world-filling entry point of the IC2 empty cell needs to click a solid block; filledIs only means the registry has a filled form, and does not prove that clicking the air will fill it. In deep water with crosshairNone, an empty cell may show no change while a bucket can succeed; in shallow water where the bottom can be hit, an empty cell can take water.
  - This is the general way a player uses something; what it does is decided by the item itself, so the result only reports visible changes: `{used:"name", gained:[{id,meta,name,count}], lost:[…], openedScreen?, health, food, freeSlots}`. `gained`/`lost` are what was added to and removed from the inventory (food eaten and equipment put on appear in `lost`).
  - Things like eating and drinking that need to be held up for a while are waited on until done (at most 8 seconds).
  - A right-click that opens a screen (backpacks) has the screen closed immediately and carries `openedScreen:true`; to put things in or take them out, use `deposit` / `withdraw` as described in the previous item.
  - `sneak:true` is sneak-right-click; some things mean something else when used while sneaking (e.g. wearing instead of opening).
  - **Where to click** (meaningful only when `on` is given): `side` is one of `down`/`up`/`north`/`south`/`west`/`east`, meaning which face of the block. `hit` is which point within the block is clicked, three numbers each 0–1 counted from the block's lowest corner, the same as the game itself sends; when not given, a visible point on that face (trying the exact center first). Blocks that only respond on the front and divide slots by the click position (each slot of a drawer, the buttons on a panel) rely on these two parameters.
  - **Click only what can be seen** (right-click): a player can only click what they can see, so the body first walks to a place where that face is visible: within 4.5 blocks (the distance the client's crosshair can reach), with the face facing the eyes, and no other block between the eyes and the point (liquids can be seen through). Without `side`, it clicks the visible face (trying the top first). When no such place can be found, it walks to somewhere within reach and clicks anyway (for a horizontal face given, directly in front of that face; `out_of_reach` if it can't get there), and the result carries `faceUnseen:true`: the click went through whatever was in the way (the server accepts it), but what the item does along the line of sight by itself (a bucket pouring or scooping water) hits whatever is in the way. Left-click is unchanged.
  - **When clicking a block has no effect, use it once more along the line of sight**: when a player's client right-clicks a block and judges by itself that the click accomplished nothing (the block didn't react, the held item isn't one used on blocks), it immediately uses the held item once more "at the air". Buckets scooping and pouring water, and eating and drinking, all rely on this: a bucket clicking a block has no effect at all, and pouring/scooping is the bucket finding the target along the line of sight by itself during this extra use. The body does the same: after clicking a block with an item, if nothing visible changed between before and after the click (the things it carries, the held item's data, the clicked cell and the cell a held block would go into, whether a screen opened, whether it is eating or drinking, the clicked block's stored data), it uses it once more at the air. In the result, `alsoInAir` is how many times it was used this way, and `looking:{x,y,z,side,block}` is the first block or liquid source block the item itself saw along the line of sight the first time (within 5 blocks); seeing nothing is `lookingAtNothing:true`. Previously the body didn't do this extra use: clicking a water source with an empty bucket and clicking the ground with a water bucket had no effect at all (feedback book f24).
  - **At a liquid** (`on` is water, lava and the like): no click can target a liquid; the client's crosshair sees through liquids. A player scoops water by looking at the water surface and right-clicking: the crosshair lands on the solid block behind or below the water (or on nothing within reach), clicking that block has no effect, and the bucket or cell finds the liquid source block along the line of sight and fills up. The body does the same: it walks to where that liquid cell is visible (looking at the liquid itself: liquid source blocks in between block the view, flowing liquid doesn't), looks at a visible face of it (without `side`, trying the top first; on that face it first looks for a point such that, looking at it, the crosshair passes through the liquid and lands on a block within 4.5 blocks, e.g. the bottom under the liquid or the wall behind; only when there is no such point does it look at a point that is merely visible), right-clicks the block under the crosshair (or, if none, just uses it at the air), and if that has no effect, uses it at the air once more. The result carries no `side`; it carries `lookedAt` (which face was looked at), `liquid:{fluid, name, source}` (`source:false` is flowing liquid; buckets and cells can only take source blocks), `crosshair:{x,y,z,side,block}` (which block the right-click hit) or `crosshairNone:true`, and `fluidContainer` (what the held item becomes when filled with this liquid according to the game's fluid registry: `filledIs:{id,meta,name}`; ones that store fluid themselves carry `holdsFluidItself`; neither is `none:true`). When no place from which it is visible can be found, it fails with `out_of_reach`, stated in the message; when the cell above it is the same liquid, the message also says this cell is below the liquid surface. After clicking, the liquid may flow back; look at `blockNow`. In-game testing (a copy of the production server save, the two water sources from feedback book f24): an empty bucket clicking (-484,62,79) filled a bucket, and that cell became flowing water; an empty cell clicking (-524,62,30) 8 times: the west face of that water cell was buried in gravel, the body looked at its top, the first click produced a water cell, the water in that cell was taken and didn't flow back into a source block, and the other 7 got nothing; before the fix, the same two attempts had no effect at all. Why the crosshair must land on a block: IC2 cells only take liquid when clicking a block (they have no use-at-the-air action), and clicking the air does nothing. In-game testing (test server): a water source in a one-block hole in a wall, with stone above; standing 4 blocks away looking at the center of the face toward it, the crosshair passed through the water and landed on the back wall 4.5+ blocks away, out of reach, the cell was used at the air and didn't fill; changing to look at the lower half of that face, the crosshair landed on the bottom under the water, and it filled. Clicking the top of a pit's bottom with a water bucket poured water into the pit.
  - **Repeated clicks**: `times` is how many right-clicks, `every` is how many ticks between two clicks — that is, a player holding down right-click. If the held item runs out partway, the remaining clicks happen anyway (with an empty hand). If a screen opens partway, clicking stops. Example: holding a stack of something at the front of a drawer with `times:2`, the second click is the "double-click", and everything of that kind on the bot goes in.
  - The result additionally has `clicks` (how many clicks actually happened) and `side` (which face was clicked); with an empty hand, `used` is `"an empty hand"`.
  - **When holding a block** (and when the clicked cell changed), the result also has `placeCell:{x,y,z, before, now, clicked?}`: the cell the held block would go into, what it was before the click and what it is now. The game puts it into the cell outside the clicked face; when the clicked block itself gives way at a touch (grass, thin snow, vines), it is that block's own cell (`clicked:true`). When it clicked holding a block and that cell didn't change, `notPlaced` states, in the order of the checks the game itself makes before placing a block, which one failed: the clicked block has a screen and it wasn't sneaking, so the click went to that block (it opened its screen; sneak-clicking is what places against it), the cell is occupied by something, something is standing in the cell, the block's own rules say it can't stand there (a ladder must be against a solid block, a torch needs something to hang on), the server or another mod rejected it; when none of these, it honestly says the cause can't be determined. In-game testing: the click from feedback book f16 (holding a ladder and clicking the west face of a wall) actually placed the ladder in the cell to the west, but previously the result only said "the clicked cell is still concrete", and the model thought it had placed nothing. For clicks on a block there are also `blockBefore` and `blockNow` (`registry name/meta`): what that cell was before the click and what it is now, so a block changing or disappearing is visible. When the cell has a block entity (machine, chest), there is also `dataChanged:[{key, was?, now?}]`: the values in its own stored data (NBT, flattened into paths like `mFacing`, `gt.covers[0].d`) that changed after the click, at most 30 (the count of the rest in `dataChangedMore`); values already changing on their own during the two ticks before the click (progress, charge) don't count, and how many were removed is written in `dataMovingLeftOut`. In-game testing: a wrench clicking the middle of the top face of an output bus, `mFacing` 5 → 1.
  - In-game testing: left-clicking Structural Concrete with a chisel, with /3 in the chisel screen's input slot, turned that cell into /3; with the input slot empty, it became the next kind in the same group (/7 → /8).
  - **`left:true` is left-click** (requires `on`): pressed and immediately released, like a player clicking once. Things that react to a press react as usual (left-clicking a block holding a chisel chisels it in place into the pattern selected in the chisel; blocks that break at a touch break), but blocks that take a while to dig are not dug out. An empty-handed left-click can use an empty hotbar slot, or move the held item into an empty inventory slot via a native slot swap; only when neither is possible is it `inventory_full`. The result always carries `left` and the actual `clicks`.
- **`process`**:
  - `machine` can try any block whose container can be opened and whose inputs/outputs can be recognized; it is not guaranteed to work with every special screen. GT single-block and multiblock machines have readable state; for other machines it feeds inputs by real slot clicks, watches for content changes, and takes products, and when no change is observed it cannot assert which condition was missing.
  - The monitoring and the baseline of adjacent output containers are set up before the first input is fed, and GT operation is observed tick by tick while feeding, to avoid a fast recipe finishing before the screen closes and being misreported as never started. A snapshot showing power and idle is not evidence that "the recipe must be wrong".
  - When a return happens, the result adds `returnedInputs` (actually taken back), `inputsNotReturned` (put in but not taken back; may have been consumed, sent elsewhere or still be in the machine) and `returnFailure` (the specific reason the return was not completed). The result no longer unconditionally promises "the inputs were returned".
  - **Zero new inputs**: with `inputs:[]` and no `fluids`, it only observes processing already under way and collects a limited amount; it never starts a new batch, doesn't change the circuit, and doesn't take from input slots (molds). When `expect` has amounts, it takes only the matching product kinds from the output slots, at most the specified amounts; without it, it only observes. Machines whose running recipe can't be read reject this mode. If the item being made doesn't match expect, it fails; machine activity alone is not taken as the specified recipe being completed. It ends when the machine goes idle or the wait limit is reached: when not leave, expect is non-empty and not everything has been collected, it fails with invalid, keeping what was actually taken back and the missing amounts; pure observation with an empty expect can still be done, and leave only observes a snapshot and is not treated as a collection task either.
    - Result `{put:0,observedExisting:true,startedByTask:false,alreadyWorking,existingOutputs,outputs,observedRounds,observedMade,requestedOutputsCollected?,missingOutputs?,stopReason?,timedOut?,making?,machine?,fluids?,note}`. existingOutputs is the products already present on arrival; observedRounds/observedMade are only completions seen during observation, not proof of which batch the task owns or of the requested rounds; outputs is what was actually taken back, possibly including products already there. When the screen can only take whole or half stacks and the minimum single take exceeds the amount still needed, it doesn't touch that stack and fails with invalid, carrying `pickupLimited:{minimum,wanted}` (e.g. 5 present, 2 wanted, the minimum single take is 3; with 4 and 2 wanted, right-click can take half a stack); it never puts the excess into the machine's input slots. Taking from any output slot now respects this native minimum-take boundary; ordinary refillable slots take exact amounts using real cursor holding / placing one at a time, rather than first taking too many and putting the remainder back into the input slots. This mode does not carry the old `rounds/made/left` fields, and does not infer how many rounds were made before arrival; things sent elsewhere or missed are not counted after the fact. `requestedOutputsCollected` only means the expected amount collected is enough; `missingOutputs` lists the kinds and amounts not fully collected, and `stopReason` is `machine_idle` (the machine stopped), `wait_limit` (waited until the limit) or `pickup_limited` (the native minimum take exceeds the amount still needed). pickupLimited evidence is kept before switching output buses; if the other buses still don't make up the amount, it fails, rather than idling on after a trip switch loses the evidence. `leave:true` means ending the observation as soon as existing processing / existing products are seen, without collecting, and without claiming this task started the machine.
  - Inputs must already be on the bot. Things like molds and extruder shapes that are "put in but not consumed" are listed in `inputs` (count 1), and can carry `stays:true` to say they are not consumed (when a put-and-leave batch finishes, it still being in the input slot doesn't count as unfinished; without it, completion waits until it is taken out); after finishing it tries to take back the unconsumed part of this batch, and how much it actually got is in returnedInputs; what was already in the machine is not touched.
  - **It takes back only its own**: whether it finished, never started, or made something else, what the body takes back from the input slots is only the kinds it put in this time, at most as many of each as it put in; what was already inside (molds or extruder shapes someone else left) is not touched. In-game testing: with someone else's extruder shape (rod) already in a forming press's input slot, putting in 1 cobblestone didn't start, and only the cobblestone was taken back; the shape (rod) stayed in the machine (previously both were taken, feedback book f1).
  - **Not everything put in**: when some inputs can't be put in (slot occupied by something else, not enough on the bot), the result additionally has `notPut:[{id,meta?,name,count,carried}]` (which item was put in short and by how many, and how many are on the bot now) and `inputSlots:[{id,meta,name,count}]` (what was in the input slots at the moment putting-in finished; what's in the way is most likely these). The machine starts with whatever was put in as usual, and `making` says what it started making. In-game testing: in an Advanced Forming Press II, one of the two input slots was occupied by someone else's extruder shape (rod); of 2 steel ingots and its own shape (plate), only the 2 steel ingots went in; `notPut` was that shape (plate) (`carried:1`), and `inputSlots` was the shape (rod) and 1 steel ingot (the other had already been taken by the machine to start: it was making a steel rod).
  - **Recipes whose product is a fluid** (a fluid extractor melting steel plates into molten steel): there is no item to take, but if what is in the machine's tank (the output hatch, for a multiblock) changed, it counts as made; the result carries `note` and `fluids` (what is in the tank now). The fluid stays where it is; getting it to the next machine is a separate matter (the auto-output switch on the machine's screen, pipes, cells).
  - **Programmed circuits** use `circuit` (1–24, 0 clears it): set directly, the way a player clicks the circuit slot on the machine's screen, with no circuit needed on the bot; the original setting is restored after finishing. Single-block machines have it set on the machine, multiblocks on the input bus. For machines (buses) with no circuit setting, `0` processes as usual (there was no circuit anyway); 1–24 is `invalid`, and nothing is put in. It is set after walking up to the machine and **before** putting in inputs (if put first and set afterwards, the machine starts on the newly put inputs with the old circuit first: in-game testing, a bending machine was on circuit 1, 9 obsidian plates were put in to make dense plates (circuit 9), and it made obsidian foil first).
  - **Making something other than what was wanted**: when `expect` is given (not only for multiblocks), if none of the things a GregTech machine is seen making (`making`, `made`) are in `expect`, the task is not `done`: as soon as it sees it making something else, the body immediately takes back what it put in that is still in the input slots (only the kinds it put in, at most the amounts it put in; molds and the like already inside are not touched); without `leave`, it then waits for the round in progress to finish and takes what's in the output slots; with `leave`, it doesn't wait; the circuit is restored; it fails with `invalid`, with `error.message` stating what it made, what was wanted and which circuit it had (and whether this task set it), and `result` as below (`outputs` is the inputs and products taken back; `made` and `elsewhere` are what was made and where it went). When the machine was already running a recipe before inputs were put in (someone else's materials, things delivered by pipe), the first recipe seen may be that one; then it does not take back early, and compares only at the end: if what was made includes something in `expect`, it counts. In-game testing (test server, mirroring the settings of the Advanced Assembler II on the production server: circuit 1, item auto-output facing west into a chest): 2 iron rods + 4 iron rings to make a wheel without clearing the circuit started "iron rod + circuit 1 → iron fence"; before the fix it was `done`, 4 iron rings taken back, and 2 iron rods made into 2 iron fences that went into the chest; now it is `invalid`, the first round made 1 iron rod into an iron fence, and 4 iron rings and 1 iron rod were taken back; with circuit 0, it made 2 wheels. A forming press already holding someone else's extruder shape (rod), with 2 steel ingots + its own shape (plate) put in to make steel plates: the input slots have only two slots, the shape (plate) didn't go in, and the machine made steel rods from the steel ingots — `invalid`, with 2 steel rods and the 1 unused steel ingot taken back, and the other person's shape (rod) left in the machine.
  - `making` in the result (when present): what the recipe the machine is running after starting will produce, read from the machine when the body sees it running a recipe. If other things got into the machine (delivered by pipes or covers), or it has a different circuit, this won't match what was wanted. A recipe short enough to finish between two looks can't be read, and then it's absent. `leave` counts as started only when it sees the machine actually running a recipe, or the inputs put in have been taken (after finishing a recipe, a machine's "working" flag stays lit for a while, and looking at that alone would misjudge it as started).
  - **Multiblock machines**: input buses are preferred (when there are several, the one with the most empty slots, or the one specified with bus), and output buses. When there is no input bus and no bus was named, it may try the controller's own explicit input/output GUI (e.g. a coke oven); a controller with no clickable input/output is refused, without falling back to writing IInventory directly. When there is no output bus, it reads the controller's product slots.
    - `fluids`: cells on the bot holding fluid are put into the first input hatch to be emptied, and the empty cells are taken back; full cells the hatch can't take are also taken back and don't count as poured. If the fluid the recipe needs is already connected by pipe, there's no need to give it.
    - When the output bus doesn't keep things itself (it pushes them to an adjacent chest, or they are pulled out by a pipe): with `expect`, it goes to the chest it pushes into (`passedTo`) and takes back the products listed in `expect`; without it, it ends `done`, with `outputs` empty and `note` and `passedTo` saying where things went.
    - Fluid products stay in the output hatch and are not taken.
  - When no start is observed (3 seconds for single-block, 10 seconds for multiblock), it tries to take things back and ends with invalid, stating clearly that no start was observed, rather than guaranteeing that the machine did no processing at all. error.detail gives the machine status, and the return list gives the actual result; power, circuit, fluids, recipe, furnace heat, voltage and output space are conditions to verify, and the root cause is not decided from an idle snapshot.
  - When not a single input can be put in (input slots or input bus full), it also fails with `invalid`. An input bus with `attached` is most likely filled up by automatic feeding, and it's for the owner to decide what to do about that.
  - Result `{put, cellsPoured?, outputs:[{id,meta,name,count}], notPut?, inputSlots?, rounds?, made?, elsewhere?, autoOutput?, attached?, timedOut?, note?, passedTo?, freeSlots}`. `outputs` is what was taken back onto the bot (products, plus unconsumed molds and unused inputs). When it still isn't finished at `wait`, it takes the existing products and the inputs not yet started on, and carries `timedOut:true`; the machine only finishes the round in progress, and that product stays inside it (in-game testing: 54 steel ingots into a compressor, waiting 5 seconds, 36 steel ingots taken back, and afterwards the machine had 2 more steel blocks). When not a single thing was taken but the machine can be seen running a recipe, it is also `done` with `timedOut`.
  - **What the machine made** (GregTech machines, read while the body watches it run): `rounds` is how many recipe rounds it was seen to finish this time, and `made` is what those rounds produced in total (the products the machine itself records at the start of each round). This is separate from `outputs`: what was made may not have stayed in the machine.
  - **Products sent away**: the machine's own auto-output, covers and pipes may send products away as they're made, leaving nothing in the output slots. Before starting to feed inputs, the body records the contents of the containers around the machine (for a multiblock, around each output bus) — blocks with an inventory adjacent to each of its faces (machines, buses and pipes count too) and chests its hoppers lead to — and looks again after finishing: `elsewhere:[{x,y,z,name,side?,bus?,items}]` is the containers that gained the kinds of things it made, and how much (`side` is which face of the machine — for a multiblock, of the `bus` output bus — it is adjacent to; ones reached through a hopper have no `side`); for machines the body can't read, it doesn't know what they make, and it is the gained things that aren't inputs. In this case `autoOutput` (as in `world.machines`) and `attached` (hoppers and pipes connected to the machine) are also carried.
  - When not a single product was taken, but it was seen to finish a recipe (`rounds` > 0) or the surrounding containers gained things it made: it was made and the products were sent away, so the task is `done`, with `note`. Only when neither is the case does it fail with `invalid` (`the machine ran but nothing could be taken out of it, and it was not seen to finish a recipe`). In-game testing: an LV compressor with item auto-output on, output face down, with an input bus below; 54 steel ingots → `done`, `rounds` 6, `made` 6 steel blocks, `outputs` empty, `elsewhere` was the 6 steel blocks in that bus (`side:"down"`); a singularity compressor (one or two ticks per round) likewise had all 7 rounds counted; a vanilla furnace with a hopper underneath leading to a chest: the 3 stone smelted from 3 cobblestone were in that chest.
  - **`leave:true`: put it in and go.** Without it, this task occupies the body from putting in inputs until the products are taken (if the machine runs for several minutes, the body stands there for several minutes). With it: once inputs are in, the circuit is set and the machine is seen starting, the task ends `done` and the body can go do something else; the machine keeps running on its own. The result is `{put, cellsPoured?, left:true, note, machine?, circuit?:{now, was, setBack?}, notPut?, inputSlots?, freeSlots}` — `machine` is the state of this machine at the moment it ended (same as an entry of `world.machines`, with `progress`/`maxProgress` in ticks); machines the body doesn't recognize don't have this.
    - Products and unconsumed molds stay in the machine and are taken later just like taking from a container: give this machine as the `container` of `withdraw` (output slots; `fromInputs:true` is input slots, where the molds are); for multiblocks, take from the output bus.
    - The circuit is not restored when the task ends (several rounds put in at once each need it when they start); the result has `circuit:{now, was, setBack:true}`: the body sets it back to `was` **after this batch finishes** — when the machine isn't running a recipe and the input slots no longer hold consumable things put in by this batch (ones with `stays` don't count). Whether it was set back, or couldn't be set back (someone changed it to something else partway, so it is left alone; the machine or bus is gone), a `machine.circuit` event is sent. This is recorded in the bot's save file and continues to be watched after a server restart. The body doesn't walk back: the circuit is one of the machine's own settings and is set back directly, the way a player clicks the screen. When the same bot puts another batch into the same place using the same circuit, it merges into the previous batch and waits with it, finally setting back the earliest original value; in that case a batch without `leave` doesn't set it back at its end either, leaving that to the previous batch. When `was` equals `now` (never changed), there is no `setBack`.
    - When no start is observed, it likewise tries to take things back, restores the circuit and fails with invalid; inputs actually returned are still reported in returnedInputs/inputsNotReturned.
  - **Caller-supplied fields**: keys in the task parameters that the body doesn't recognize are kept as is in the task's `params`, and carried in the task info and the completion event. The brain uses this to record "which recipe this batch is, and how many rounds" (`recipe:{ref, rounds, ticks?}`); the body doesn't read it.
  - The buses and hatches of a multiblock are not looked up by a list of names: every bus and hatch registered under the controller counts (including the steam buses of steam multiblocks).
  - process does not automatically handle filling single-block machines with fluid or extra button operations; the supported fluid slots and buttons can be done separately, the way a player would, via screen.*, so it's not that the whole machine is unusable.
- **Doors and elevators**: while walking it opens doors (vanilla wooden doors, fence gates, and doors in config `doorBlocks`, such as Carpenter's Blocks garage doors) and closes them behind it after passing through; iron doors and others that only open with redstone don't work. It walks stairs and climbs ladders (see above).
  It rides OpenBlocks elevators (stand on it; that's like jumping once to go up a floor, sneaking once to go down). When a door won't open or an elevator doesn't move, it takes another route.
- **Coming down from heights**: when a direct older protocol call omits maxDrop, at most 40 blocks when invulnerable, 3 when not; the brain explicitly gives a default of 3 at the entry points that support the parameter, and the model can choose explicitly. Taking down supports underfoot at the end also cannot exceed the chosen drop.
  Amounts are counted by the actual increase or decrease in the bot's inventory.

Result `result`:

- Area tasks: `{removed, placed, alreadyMatches?, collectionSweeps?, remainingDrops?, collectionProblem?, placedItems?, skipped?:{reason:count}, skippedExamples?:[{x,y,z,reason}], cameOutDifferent?, cameOutExamples?:[{x,y,z,want,got,why?}], freeSlots}`; `cameOutDifferent` is the number of cells placed but with a meta different from the one wanted (blocks whose placement the body can't predict; `why` says so); `flatten` also has `level`, and `clear` also has `clearedDownTo`. `placedItems:[{id,meta,name,count}]` is which item each placed block was placed from (present for `place`, `fill`, `flatten` and `blueprint`): different metas of the same id are different blocks, so mixing them up is visible. In-game testing: `fill` without meta, with 10 steel pipe casings (`gregtech:gt.blockcasings2` 13) placed in the inventory first and then 20 solid steel machine casings (0), placed 18: 10 of 13 plus 8 of 0; with `meta:0`, it placed only 8 of 0 and stopped with `no_material` (`out of gregtech:gt.blockcasings2:0; 10 more needed`). `blueprint` places according to the meta of that cell in the schematic, and likewise uses only that kind (in-game testing: a schematic of a row of 9 solid steel machine casings, with the same two kinds on the bot, placed 8 of 0, stopped with `no_material` one short, and didn't touch a single steel pipe casing).
  `alreadyMatches` is the number of cells that already met the requirement and weren't newly placed; other occupying blocks must not be silently counted as successful placements, and must be given in skipped with the actual id/meta.
  `collectionSweeps` keeps a collection snapshot for each round `{kind,dim,bounds,observedAt,pickedUpStacks,remaining,problem?,disappearedTargets?}`, including work drops and cleanup of stepping blocks. observedAt is the Unix millisecond time at which that round ended, and the coordinates/capacity in remaining belong to that moment, not a claim that they are still there now. A later success does not overwrite the evidence of an earlier failure to collect; the old remainingDrops/collectionProblem represent only the last round, and display should prefer the snapshots, without duplicating them or passing them off as the whole task's current remainder.
  Before the task ends, it tries to take down the blocks it placed to reach high places: those placed by this task are taken down however far away, and ones left from before within 48 blocks; after taking them down, it picks up the nearby drops (placing no stepping blocks on this trip). The number it couldn't take down is in `climbingBlocksLeftStanding`, with coordinates and reasons listed in full in `climbingBlocksLeft:[{x,y,z,reason}]`; they are still recorded as this bot's own stepping blocks, and the next task will try to take them down again.
  Every block this task placed to climb is in `climbingBlocks:[{x,y,z,id,meta?,standing,takenDown?}]` (the same form as in walking results; those placed on every trip within the task — going to work, going to the supply chest, going to pick up drops — all count): `standing` is whether it is still there now, `takenDown:true` means this task took it down itself (`standing:false` without `takenDown` means something else removed it). Ones left from before and taken down this time are in `olderClimbingBlocksTakenDown:[{x,y,z,id,meta?}]`. The number of blocks taken down whose drops didn't come back onto the bot is in `climbingBlockDropsNotPickedUp` (the difference in stepping blocks carried between before taking down and after picking up; absent when none). `removed` doesn't count its own stepping blocks taken down (it used to: feedback book f25, a schematic placing one iron bar resulted in `removed 6`, and all 6 were its own stepping blocks).
  Blocks dug out on the way to get through while walking (not ones the task itself is to dig) are in `dugOnTheWay:[{x,y,z,id,meta?}]`. Things unloaded at `dropoff` are in `unloaded:[{id,meta,name,count}]` (when unloading, it keeps only one stack of stepping blocks for itself, and extra dirt and cobblestone are unloaded).
- `give`: `{dropped}`; `deposit`: `{moved, freeSlots}`; `withdraw`: `{moved, missing?:[{id,meta?,count}],pickupLimited?}` (not yet actually obtained; not only the chest being out of stock, it may also be a space or slot limit); `haul`: `{moved, trips}`; `collect`: `{pickedUpStacks, remaining?, disappearedTargets?}`. `remaining` lists in full the drops still within range `{entityId,id,meta,count,x,y,z,reason,capacity,itemCell?,aboveItemCell?}`; capacity is how many of that item can be held at this moment, and different stacks share slots rather than each having a reservation. When nothing remaining has any capacity it is inventory_full, when there is capacity but no path it is unreachable, and a timeout is stuck; it did not pick everything up. When a target vanishes with no confirmed pickup or nearby merge to account for it, it carries `disappearedTargets` and ends with `interrupted`, without counting the vanishing as a pickup.
- Movement: `{block:{x,y,z}}`; `home` also has `dim`. **Walking results** (`goto` `goto_player` `follow`) additionally list honestly what terrain this trip changed: `climbingBlocks:[{x,y,z,id,meta?,standing}]` is the blocks placed to climb (`standing` is whether it's still there now), `climbingBlocksStanding` is how many are still there; `dugOnTheWay:[{x,y,z,id,meta?}]` is blocks dug out to get through; each lists at most 64, with the count of the rest in `climbingBlocksNotListed` and `dugOnTheWayNotListed`. When nothing was changed, these are absent. When `goto` is given `y`, there is also `dy`: foot height minus `y` (0 means exact); with `takeBack`, when some couldn't be taken down there is also `notTakenBack` (a count; which ones remain is in `standing` of `climbingBlocks`). When other tasks place or dig on the way (to a chest, a machine, the edge of a liquid, picking things up...), their results carry these same entries (`climbingBlocks` etc., `dugOnTheWay` etc.), alongside that task's own result fields; failed tasks with no result also have a `result`, containing only these entries. In-game testing (test server): taking an empty cell to water 30 blocks away dug 10 dirt and 4 gravel on the way; before the fix, the result didn't include these, and it couldn't be told which cells were dug.
  Failures of `goto` with `y` given:
  - When no cell in the target range can be stood on (the target cell has something walking won't dig, the cell overhead has something, or the ground underfoot is empty and `climb:false`), it fails with `unreachable` right at the start, without pathfinding: the message begins with `nothing to stand on at the destination:` and says which cell is what; `error.detail` is `{x,y,z, feet, head, below}`, the last three being `{id, meta?}` of those three cells (`{loaded:false}` when not loaded). Previously such a target would be treated as reached: it reported completion while standing two blocks lower, or filled in the top of a staircase with dirt to climb.
  - When it can't get there with `climb:false` but could if allowed to place blocks, the message is `no way there without stacking blocks to climb on; one that stacks N exists (climb: true allows stacking them)`, and `error.detail.climbingBlocksWouldTake` is N; when it carries no stepping blocks, the message adds a sentence saying so.
- `hold`: `{held, stopped, from, pos, block, onGround, aboveGround?, motion, lowest, highest, distance?, track, tanks?}`. `held` is how many ticks were held; `stopped` is why it released (`ticks` time up, `y` reached that height, `above` reached that height above ground, `arrived` came within `range` of `toward`); `from` and `pos` are the start and current positions (fractional); `aboveGround` and `motion` are as in `BotStatus` (if still moving at the moment of release, it will keep sliding a bit afterwards); `lowest` and `highest` are the lowest and highest foot positions; `distance` is how far it is from `toward` now; `track` is up to about 30 points along the way `[{t, x,y,z, above?}]` (`t` is the tick number); `tanks` is the tanks of worn things `[{slot, fluid?, name?, amount, capacity, was}]` (`was` is the amount at the start).

### Managed brains

Used by managed mode, where the mod starts the brain as its own child process. The mod gives that process its bridge token as one line on standard input, `{"token":"…"}`, and keeps the pipe open; when the pipe ends the brain shuts down. A brain started separately with the token file never calls these.

| Method | Params | Result |
|---|---|---|
| `brain.ready` | `{name, panel:{host,port}}` | `{}`. Sent by a managed brain after each `hello`: `name` is its bot's name, `panel` the address its panel really listens on (the port may have been picked by the system), so that the mod can tell the admin where the panel is: for the leader it writes `AI player panel: http://host:port/ (password: panel.password in …/config.json)` to the server log, without the password. Roles `leader` and `member` only; a `tool` gets `denied`. A `name` longer than 64 characters, a `host` longer than 255 or a `port` outside 0–65535 is `bad_request`. Bodies from before managed mode answer `unknown_method`; the brain logs that once and works as usual. Tested outside the game with a real brain against the mod's bridge; not yet tested in the game |
| `squad.list` | – | Role `leader` only. `{max, running, identities:[{id, name, job?, style?, skin?, state, createdAt, lastStartedAt?, botOnline?, error?}]}`: every bot the leader can call in. `max` is how many may have a brain process at once (6, or lower when the admin set `maxSubordinates`); `running` is how many have one or are to get one (states `starting` `running` `restarting` `stopping`). `id` is the identity's unchanging id (`a-z 0-9 _ -`, at most 32, made by the mod); `job` is what the bot is there for (at most 600 characters), `style` how it talks (at most 2000), `skin` the name of the account whose skin it wears; `createdAt` and `lastStartedAt` are milliseconds since 1970; `botOnline` is whether its body is in the game (absent when it has never had one); `error` says why, for `failed` and `restarting` |
| `squad.start` | `{id, set?:{job?, style?, skin?}}` or `{create:{name, job?, style?, skin?}}` | Role `leader` only. Starts the brain process of a stored bot, or of a new one that is stored first. Result `{id, name, state:"starting"}`. One that is already starting, running, restarting or stopping is left as it is and the result carries that state; this is no error. `set` changes the stored fields (an empty string or `null` clears one); they reach the brain at its next start. The bot's body is not spawned by the mod: its brain brings it online when it has connected |
| `squad.stop` | `{id}` | Role `leader` only. Takes that bot's body out of the game, then ends its brain process (asked first, ended after 10 seconds). Result `{id, name, state:"stopping"}`; one that has no process returns its state (`stopped` or `failed`), no error. Its identity and data stay |

States: `stopped`; `starting` (the process is being started, or runs and has not called `brain.ready` yet, which can take minutes the first time, while it downloads data); `running`; `restarting` (it ended by itself and is started again after 2, 4, 8 … 300 seconds); `stopping`; `failed` (it ended five times in a row without having run a minute, or with exit code 78, or cannot be started on this machine: its body is taken out of the game and it stays so until `squad.start`).

Errors of `squad.*`. The message is a whole sentence meant to be shown as it is:
- `denied`: the caller is not the leader's brain; every place is taken (`max`), or `maxSubordinates` is 0; on `create`, the name is the leader's, another stored bot's, another bot's in the game, a player's who is online or has played here; 24 bots are stored already (the most; removing one is the admin's doing, by deleting its directory); the server is stopping or starts no brains.
- `not_found`: no stored bot has that `id` (also for anything that could not be an id).
- `bad_request`: neither or both of `id` and `create`; a name that is not 1–16 characters without spaces; a field that is not text or is too long; a `skin` that is not an account name.
- `busy`: the mod is still unpacking the brain or downloading Node; try again in a moment.

Mixed versions: these methods and the event `squad.changed` were added without bumping the version. A body from before them answers `unknown_method`, which a brain takes as "this body cannot call bots in". A brain run separately with the token file is a `tool` and gets `denied`; everything else works for it as before. A client that does not know `squad.changed` ignores it, like any unknown event.

## Events

| event | data | Description |
|---|---|---|
| `squad.changed` | `{id, name, state, reason?}` | The brain process of a bot the leader can call in changed state (the states of `squad.list`). `reason` says why for `failed` and `restarting`. Sent to every client. Not yet tested in the game |
| `chat` | `{player, uuid, message, isBot, speaker?}` | Every line in public chat, including what bots themselves say (`isBot:true`). Console `/say` doesn't count. Lines from humans carry `speaker`: where they stood, which way they faced and what they pointed at when they said it (PlayerView, see "Server and world") |
| `whisper` | `{bot, from, message, isBot, speaker?}` | Someone private-messaged the bot with `/tell` `/msg`. `isBot` is whether the sender is another bot (the brain is woken by such a whisper only when the sender is in its squad, and then only so often an hour, to keep two bots from waking each other without end); carries `speaker` when the speaker is an online human |
| `waypoint` | `{kind, player, uuid, isBot, name, x,y,z, dim, dims?, note?, speaker?}` | Someone shared a map waypoint with everyone (`kind:"share"`: the Share button or the share keys of Share Where I am) or pointed out a place with its beacon key (`kind:"mark"`, the name is then the player's own). Bots' shares come too (`isBot:true`). `x,y,z` is the place in dimension `dim`: the one it was made in when the client says so, otherwise the lowest of the dimensions it shows in, all of which are in `dims` when there are several. `player` is whose connection it came in on, not the name written in the message. Humans' carry `speaker` as in `chat` |
| `bot.message` | `{bot, text}` | Other system messages sent to the bot (command echoes, death messages, etc.) |
| `task.update` | `{bot, task:TaskInfo}` | Sent once each when a task starts, completes, fails or is canceled; progress changes are not pushed |
| `machine.circuit` | `{bot, task, machine:{x,y,z}, bus?:{x,y,z}, dim, set, was, now?, restored, reason?}` | A programmed circuit set by a `process` with `leave` was set back after that batch finished (`restored:true`, `now` equals `was`), or was not set back (`restored:false`, with `reason` saying why: it was changed to `now` partway, or there is no circuit setting there anymore). `bus` is the input bus the circuit is on (multiblock); `set` is what that task set |
| `bot.spawned` | `{bot, was?}` | Came online, and respawned after death. `was`: the name it had before `bot.profile` renamed it, on the login that follows the rename |
| `bot.despawned` | `{bot, reason, rejoin?}` | `rejoin:true`: the logout half of a `bot.profile` rejoin; it is back online in the same tick (`bot.spawned` follows) |
| `bot.hurt` | `{bot, source, amount, health}` | At most once every 2 seconds per bot |
| `bot.death` | `{bot, cause}` | |
| `player.join` / `player.leave` | `{player, uuid}` | Human players |
| `server.stopping` | `{}` | The connection will be closed afterwards |
