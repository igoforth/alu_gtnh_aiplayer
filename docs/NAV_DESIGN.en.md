# Getting off the ground: design notes for routes that fly, thrust and launch

How the route planner (`mod/.../nav/`) is to handle movement that is not walking: the flight of creative mode, flying packs, jetpacks, the slimesling, slime boots. It records what four older bot systems do, read on 2026-12-23, and the design we take from them. Entries 1 and 4 of [ROADMAP.en.md](ROADMAP.en.md) are the work this serves.

We take methods, never code. Baritone is LGPL-3.0-or-later and Quake III Arena is GPL-2; this mod is MIT. The long-range planner Baritone's elytra flight grew from, `nether-pathfinder`, carries no licence at all.

## What the others do

### Baritone, flying with an elytra

Read in `cabaletta/baritone` at commit `db8b5c2` (`process/elytra/`, `process/ElytraProcess.java`) and in `babbaj/nether-pathfinder`.

- **Two planners.** A coarse one finds a way through the air; a solver steers along it every tick.
- **The coarse planner** keeps one bit per block (solid or not) in cubes of 16, 8, 4, 2 and 1, so that "is this whole cube empty" is one test. It searches over empty cubes, growing each neighbour to the largest empty cube. Every cube costs 1 whatever its size, so open air is preferred. The smallest cube it uses is 4 wide, which keeps routes out of gaps. After half a second it returns the best part of a route it has, and extends it later.
- **Steering** aims at the furthest point of the route that can be seen: a ray from the feet and eight from the corners of a padded body must all be clear. When nothing qualifies it relaxes in three steps: less padding, points along the segments, the middle ray alone.
- **Simulation.** For each pitch it might fly, it plays the glide forward about 20 ticks, drops those that sweep the body into a block, and scores the rest by progress.
- **Planning again.** Every tick it casts a ray along each remaining segment to the edge of the loaded chunks. A blocked one is planned again and joined to the old tail. So is no progress in 100 ticks, and no point of the route in sight.
- **Landing.** It looks outward in rings for a place with safe blocks, safe neighbours and a clear column above that narrows toward the ground, and remembers the places that failed.

### Baritone, on the ground

Read in the same checkout (`pathing/calc`, `pathing/movement`, `pathing/path`, `behavior/PathingBehavior.java`).

- **A route that only gets closer.** It keeps seven "best so far" nodes, each the least of `h + g/c` for a different `c`, and returns the first that got more than 5 blocks away: the one most honest about its cost, falling back to "closest" only as needed. Ours returns the closest node, which can commit to a long detour.
- **Following.** Each move names the feet positions that count as being on it. A bot found on an earlier move goes back to it; on a later one, it skips ahead. Most lag and overshoot needs no new plan.
- **Noticing change.** On entering a move it prices the next five again, and cancels only when the move in hand says it is safe to (not half-way across a bridge or a jump).
- **Speed.** A heap that moves entries in place, nodes kept in small cell arrays, what can be walked on or through worked out once per kind of block, a direct-mapped cache of blocks.
- **Long routes.** A partial route is cut to about 90%; the next part is planned while the current one is walked, and made to prefer the old one's cells, so the two join.
- **Soft costs.** One map from position to a cost multiplier serves mobs, spawners and "keep near the last route".
- **Moves we lack**: diagonals, jumps across gaps of 2 to 4, long falls into water.
- **Momentum.** The planner is a plain grid. One simulation exists, at execution only: sprint-jumping along a straight run, off by default.

Costs are ticks, from the game's own speeds, as ours are. It searches on another thread against the clock; ours is cut into slices on the server thread, which suits a server.

### Quake III Arena

Read in `id-Software/Quake-III-Arena` (`code/botlib/be_aas_reach.c`, `be_aas_move.c`, `be_aas_route.c`, `code/game/be_ai_move.c`). The thesis by J.M.P. van Waveren (2001) describes the same system; it was not read.

- **Every way from one area to another is a link of a kind**: walk, jump, ladder, walk off a ledge, elevator, jump pad, rocket jump, grapple, and more.
- **Solve, then verify.** For a jump it solves the speed needed from the parabola, then plays the player's movement forward once (gravity, friction, the body's box against the world). The link exists if that ends in the target area without lava, slime or a landing that hurts. The time of a link is a start-up constant plus a term for distance or height, plus a penalty when the landing hurts.
- **Rocket jumps are tried only toward areas marked as worth it**, and only upward.
- **A mask per bot, rebuilt every think.** Each kind of link is a bit. A bot without the launcher, the rockets and the health has no rocket-jump bit, and the search never sees those links.
- **Execution has a function per kind**, with preconditions: a jump backs up for a run; a rocket jump stands still and looks straight down before it jumps and fires together. In the air it steers toward the predicted landing.
- **Failure.** Every link has a time limit. A link in use goes on a list for six seconds and is passed over once it has been tried more than four times in that time.
- Its own code pads the speeds it solved by 5 to 20 percent, with comments that say only "why?": the simulation and the game did not agree.

### Tribes 2

From an early checkout of the engine (`tribes2/engine`: `ai/graphBridge.cc`, `ai/graphJetting.cc`, `ai/aiNavJetting.cc`), not the game as sold; read by a helper, not checked a second time. What the designers meant by it is our reading.

- **Fuel is not part of the search.** Each jet link has a length (height plus 1.28 times the distance across, plus 2). What a bot can thrust and hold reduces to one number, how far it reaches. A link can be used when the reach covers the length, taking the tank as full at each hop.
- **Waiting is execution's business.** The bot stands until its energy covers the hop, thrusts until the top of its arc clears the target, and brakes when it would overshoot. It keeps energy back for the next jet link within 30 metres.

### Unreal Tournament

From mirrors of the game's scripts (`Bot.uc`, `JumpDest.uc`, `JumpSpot.uc`, `ReachSpec`), read by a helper; the engine's own search was not visible.

- **A link carries what it asks of the body**: size, kinds of movement, the fastest landing it means.
- **One link, several ways to take it, priced at search time** by what the pawn can do now: an ordinary jump is cheap, the translocator dearer, a jump off the impact hammer much dearer, impossible dearer still. Jump boots only raise how high the pawn jumps, so more links pass.
- A jump link stores the gravity it was worked out under, and compares it with the gravity now.

## What we take

| Piece | How | From |
|---|---|---|
| What the bot can do | One set of abilities per search, from what it wears and carries. Each kind of step names what it needs. The follower checks again before starting a step. Today the only ability is "may fly as in creative mode" | Quake's mask |
| Flight of creative mode | Steps of flight run straight through open cells, 1 to 16 cells at a time, so open sky costs few nodes. The follower aims at the furthest step of the flight it can reach in a straight line with room around the body, slows before a point it has to stop or turn at, and lands in the last cell | Baritone's elytra |
| Slime boots | No step of its own: a longer safe fall while they are worn, and sneak on landing | |
| Packs that hover | The same steps of flight at the pack's speeds, with fuel per tick | Baritone, Tribes |
| Jetpacks that only thrust | Fuel stays out of the search's state. Each node carries the fuel spent on the best way to it, and a step that would pass the tank less a reserve is refused | Tribes |
| Slimesling | A launch step made when wanted: a few landing cells worth reaching, the charge solved for two or three pitches, one simulation each when the node is taken up. Only from a cell where the bot stands still | Quake |
| When it fails | A time limit and a list of steps to pass over for a while; plan again from where the bot will land, not from where it left | Quake |

Known cost of keeping fuel out of the state: the search can miss a way that is longer and spends less. Our fuel does not come back, so waiting never helps as it does in Tribes. Fuel goes into the state only if that turns out to matter.

From Baritone's ground planner, worth doing whatever else is done: the cost-honest partial route, and positions that count as "on this step" so the follower can go back or skip.

## What to expect in game

- **The simulation will not match the game at first.** Launch and thrust need numbers measured on the test server before any step built on them is trusted.
- **A step that depends on how the bot enters it** (at rest, aimed) needs that as a condition, not a hope.
- **A failed launch leaves the bot in the air.** The plan after it starts where it comes down.
- **What the bot wears changes on the way.** Abilities are checked at every step.
- **A simulated result goes stale when blocks change.** Keep the world's change with what was cached.

Worked out from the slimesling's numbers in Tinkers' Construct 1.14.126-GTNH (up to 1.8 blocks per tick, gravity 0.08, drag 0.98 up and 0.91 across), taking the game to move first and slow after: straight up at full charge rises about 16.7 blocks in about 19 ticks, and no throw goes further than 20 blocks across. Unverified in game.
