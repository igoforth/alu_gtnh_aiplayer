package alu.aiplayer.nav;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.stream.LongStream;

import net.minecraft.block.material.Material;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.World;

import com.google.gson.JsonObject;

import alu.aiplayer.bot.Bot;

/**
 * Gets a bot to a goal: plan, walk, and plan again whenever the walk is interrupted or the plan only went part of
 * the way. Tasks own one of these and call {@link #tick()} while they want the bot to travel.
 */
public final class Navigator {

    public enum Status {
        WORKING,
        ARRIVED,
        FAILED
    }

    /** The searches of every bot share one tick's search time. */
    private static final SearchPace PACE = new SearchPace();
    /** A search that ran for this many ticks is written to the log with what it cost. */
    private static final int SLOW_SEARCH_TICKS = 40;
    private static final int MAX_NODES = 16000;
    /** A search that may stack blocks to climb has far more to consider, and is only run when walking failed. */
    private static final int MAX_NODES_CLIMBING = 48000;
    /** Replans in a row that got nowhere before giving up. */
    private static final int MAX_FRUITLESS = 6;
    private static final int MAX_PLANS = 200;
    /** A single approach is bounded even if repeated partial or empty paths appear to succeed. */
    private static final int MAX_TICKS = 20 * 90;
    /** Cumulative route-planning ticks allowed per approach so contended or huge searches cannot hang forever. */
    private static final int MAX_PLAN_TICKS = 20 * 30;
    /**
     * How much closer (in the search's own measure: ticks of walking, about 4.7 a block) a path that digs or stacks
     * blocks must bring the bot when it does not reach the goal. Changing the terrain only to end up a little nearer
     * is how a bot that could not find the door dug down beside it and tunnelled under the house.
     */
    private static final double MIN_PROGRESS_CHANGING_TERRAIN = 8 * Goal.WALK;

    private final Bot bot;
    private Goal goal;
    private NavWorld.BreakRule rule = Rules.NATURAL_ONLY;
    private PathSearch search;
    /** Of the search now running: the ticks it has been given and the time it has worked. */
    private int searchTicks;
    private long searchNanos;
    private PathFollower follower;
    private int fruitless;
    private int plans;
    private int airTicks;
    private boolean allowFlight = true;
    /** The jumps across a gap this walk has missed, each by the cell it left and the cell it was for. */
    private final Set<String> missedLeaps = new HashSet<>();

    /** From the last search that found no way: where a way gets nearest, and what lies past that. */
    public String closest;
    private int ticks;
    private int planTicks;
    private int maxDrop = -1;
    private int maxWalk = -1;
    private boolean interaction;
    private boolean currentOnly;
    private boolean allowDig = true;
    private boolean allowPillar = true;
    private boolean mayPillar = true;
    private boolean swim;
    private boolean gentle = true;
    private boolean explainClimbing;
    /** A last search, with climbing blocks allowed, run only to say whether they would have helped. */
    private boolean probing;
    /** What this walk knows about its own trouble; said when it ends stuck. */
    private WalkReport report = new WalkReport();
    private int teleportsSeen;
    private int[] last;

    /** unreachable, stuck, no_tool or no_material. */
    public String failCode;
    public String failMessage;
    public String failBlock;
    /**
     * After a stuck failure: where the walk stopped, the step that last did not work out and what was in its way,
     * whether the bot is in flowing water, and whether the server moved it during the walk. Null otherwise.
     */
    public JsonObject failDetail;
    /**
     * After an unreachable failure with climbing blocks not allowed and {@link #explainClimbing} asked for: how many
     * climbing blocks a way that uses them would take, or 0 when there is no such way either. -1 when not known.
     */
    public int climbingBlocksWouldTake = -1;

    public Navigator(Bot bot) {
        this.bot = bot;
    }

    /** Sets a new destination and forgets the old one. */
    public void go(Goal goal, NavWorld.BreakRule rule) {
        go(goal, rule, true);
    }

    /**
     * @param mayPillar whether the bot may stack filler blocks under itself to climb. Off for errands that carry
     *                  cargo, which would otherwise get used up as scaffolding.
     */
    public void go(Goal goal, NavWorld.BreakRule rule, boolean mayPillar) {
        go(goal, rule, mayPillar, false);
    }

    /** Swimming below the surface is opt-in; ordinary travel keeps its surface-only routes. */
    public void go(Goal goal, NavWorld.BreakRule rule, boolean mayPillar, boolean swim) {
        stop();
        this.swim = swim;
        this.mayPillar = mayPillar && allowPillar;
        this.gentle = true;
        this.probing = false;
        this.goal = goal;
        this.rule = !allowDig ? Rules.NO_BREAK : rule == null ? Rules.NATURAL_ONLY : rule;
        fruitless = 0;
        plans = 0;
        airTicks = 0;
        missedLeaps.clear();
        ticks = 0;
        planTicks = 0;
        failCode = null;
        failMessage = null;
        failBlock = null;
        failDetail = null;
        climbingBlocksWouldTake = -1;
        report = new WalkReport();
        teleportsSeen = bot.conn()
            .teleportCount();
        last = Bot.feet(bot.player());
    }

    /** Permissions for all subsequent routes owned by this navigator, including replans. */
    public void terrain(boolean dig, boolean climb) {
        allowDig = dig;
        allowPillar = climb;
    }

    /** How near a point to keep clear of a step counts as crowded, and how many times its cost it then costs. */
    private static final double CROWD_RADIUS = 4.0;
    private static final double CROWD_FACTOR = 3.0;
    private double[][] crowd;

    /** Points the routes of this navigator keep clear of where they can; null for none. Read when a route is planned. */
    public void avoid(double[][] points) {
        crowd = points;
    }

    /** Whether routes of this navigator may fly when the bot may: false keeps it on foot. */
    public void flight(boolean allowed) {
        allowFlight = allowed;
    }

    /** Optional per-route drop limit; omission retains the legacy invulnerability-based limit. */
    public void maxDrop(int blocks) {
        if (blocks < 0 || blocks > PathSearch.FEARLESS_DROP) throw new IllegalArgumentException("maxDrop must be 0..40");
        maxDrop = blocks;
    }

    /** The same limit applies when a route or work action removes the floor itself. */
    public int maxDrop() {
        return maxDrop >= 0 ? maxDrop : bot.invulnerable ? PathSearch.FEARLESS_DROP : PathSearch.SAFE_DROP;
    }

    /** Optional per-route path-length limit in blocks (1..256). */
    public void maxWalk(int blocks) {
        if (blocks < 1 || blocks > 256) throw new IllegalArgumentException("maxWalk must be 1..256");
        maxWalk = blocks;
    }

    /** Interactions may use an already reachable airborne position. */
    public void interaction(boolean currentOnly) {
        this.interaction = true;
        this.currentOnly = currentOnly;
    }

    /**
     * With climbing blocks not allowed, finding no way ends with one more search that may use them, so that the
     * failure can say whether they would have got the bot there.
     */
    public void explainClimbing(boolean on) {
        explainClimbing = on;
    }

    /** What the running task's walking has done to the world (the bot's log, shared by all its navigators). */
    public TerrainLog changes() {
        return bot.terrain();
    }

    public boolean active() {
        return goal != null;
    }

    /** True while a route is being worked out; a new destination now would throw that work away. */
    public boolean planning() {
        return search != null;
    }

    public void stop() {
        if (follower != null) follower.stop();
        follower = null;
        search = null;
        goal = null;
    }

    public Status tick() {
        if (goal == null) return Status.ARRIVED;
        EntityPlayerMP p = bot.player();
        noteServerMove();
        if (interaction && goal.reached(p)) {
            stop();
            return Status.ARRIVED;
        }
        if (currentOnly) return fail("out_of_reach", "the target is not reachable from the current position (distance, requested face or line of sight); approach=current does not move", null);
        // The flight of creative mode is part of the plan for a bot the game lets fly that way, whatever grants it.
        boolean mayFly = allowFlight && p.capabilities.allowFlying;
        // Asked to stay on foot while in flight: let go of it, as the second of two taps of jump does, and come down.
        if (!allowFlight && p.capabilities.isFlying) bot.fly(false);
        // The 90 seconds are for getting there; working out a way takes what it takes, within its own limits.
        if (search == null && ++ticks > MAX_TICKS) return fail("stuck", "the approach timed out after 90 seconds of game ticks" + (mayFly ? "" : "; no flight route was attempted"), null);
        // A walking plan cannot control a body that a pack keeps in the air. Allow a normal jump/fall to settle, but
        // do not repeatedly search from mid-air while a backpack spends fuel. Stopping does not switch equipment off.
        if (!mayFly && !(p.onGround || p.isInWater() || p.isOnLadder())) {
            if (++airTicks >= 60) return fail("unreachable", "still airborne after 3 seconds; walking cannot approach from here. Reposition with movement controls or land first; flight equipment is unchanged and may keep consuming fuel", null);
            if (follower == null) return Status.WORKING;
        } else airTicks = 0;

        if (follower != null) {
            PathFollower.Status st = follower.tick();
            if (st == PathFollower.Status.MOVING) return Status.WORKING;
            int made = follower.stepsDone();
            PathFollower done = follower;
            follower = null;
            if (st == PathFollower.Status.FAILED) return fail(done.failCode, done.failMessage, done.failBlock);
            int[] m = done.missedLeap;
            // One miss can be chance; the same jump missed again is one this body does not make here.
            if (m != null && !missedLeaps.add(Arrays.toString(m))) {
                return fail("stuck", "the jump from (" + m[0] + "," + m[1] + "," + m[2] + ") to (" + m[3] + "," + m[4] + "," + m[5]
                    + ") was missed twice on this walk", null);
            }
            boolean blocked = st == PathFollower.Status.BLOCKED;
            fruitless = made >= (blocked ? 2 : 1) ? 0 : fruitless + 1;
            if (fruitless > MAX_FRUITLESS) {
                return blocked ? fail("stuck", "kept getting blocked on the way", done.failBlock)
                    : fail("stuck", "planned arrival repeatedly did not reach the target from the actual position", null);
            }
        }

        if (search == null) {
            if (goal.reached(p) && (p.onGround || p.isInWater())) {
                goal = null;
                return Status.ARRIVED;
            }
            if (++plans > MAX_PLANS) return fail("stuck", "could not get there after many attempts", null);
            // First look for a way that leaves the terrain as it is. Digging through and stacking blocks to climb
            // are the fallback, for when walking there is impossible.
            searchTicks = 0;
            searchNanos = 0;
            search = new PathSearch(
                new NavWorld(p, rule, gentle, bot.scaffoldCells(), bot.shutDoors()),
                bot.blockX(),
                bot.blockY(),
                bot.blockZ(),
                goal,
                probing || (!gentle && mayPillar && Rules.scaffold(p) != null),
                gentle || probing ? MAX_NODES : MAX_NODES_CLIMBING,
                maxDrop(),
                swim,
                mayFly).body(bot.motion.canSprint(p), bot.motion.pace(p))
                    .maxWalk(maxWalk)
                    .avoid(crowd, CROWD_RADIUS, CROWD_FACTOR);
        }

        if (++planTicks > MAX_PLAN_TICKS) {
            if (probing) {
                probing = false;
                return noWay();
            }
            return fail("stuck", "route planning timed out after 30 seconds of game ticks", null);
        }
        long began = System.nanoTime();
        PathSearch.Status st = search.step(budget());
        searchNanos += System.nanoTime() - began;
        searchTicks++;
        if (st == PathSearch.Status.RUNNING) return Status.WORKING;
        PathSearch finished = search;
        search = null;
        if (searchTicks >= SLOW_SEARCH_TICKS) {
            alu.aiplayer.AiPlayerMod.LOG.info(
                "Route search for {}: {} cells in {} ticks, {} ms of work, ended {}{}",
                bot.name,
                finished.expanded(),
                searchTicks,
                searchNanos / 1_000_000L,
                st,
                gentle ? "" : " (may dig or stack)");
        }
        if (probing) {
            probing = false;
            climbingBlocksWouldTake = st != PathSearch.Status.FOUND ? 0
                : (int) finished.path()
                    .stream()
                    .filter(step -> step.move == PathSearch.PILLAR)
                    .count();
            return climbingBlocksWouldTake == 0 ? noWay()
                : fail("unreachable", "no way to get there without stacking blocks to climb on; a way that stacks " + climbingBlocksWouldTake
                    + " exists" + (closest == null ? "" : " (" + closest + ")"), null);
        }
        if (st == PathSearch.Status.PARTIAL && !gentle && finished.progress() < MIN_PROGRESS_CHANGING_TERRAIN) {
            // Only part of the way, and that part digs or climbs: not worth altering anything for.
            st = PathSearch.Status.NONE;
        }
        if (st == PathSearch.Status.NONE) {
            closest = finished.closest();
            // A second look may dig and stack blocks, and looks further. When this walk may do neither, a second
            // search would run with the exact same permissions and should not burn the planning budget.
            boolean mayAlter = rule != Rules.NO_BREAK || (mayPillar && Rules.scaffold(p) != null);
            if (gentle && mayAlter) {
                gentle = false;
                return Status.WORKING;
            }
            if (explainClimbing && (!mayPillar || Rules.scaffold(p) == null)) {
                probing = true;
                return Status.WORKING;
            }
            return noWay();
        }
        follower = new PathFollower(bot, finished.path(), rule, gentle, report, swim, maxDrop());
        gentle = true;
        return Status.WORKING;
    }

    /** Whether the water in this cell or the one under it is flowing water, which pushes whatever is in it. */
    private static boolean flows(World w, int x, int y, int z) {
        for (int cy = y; cy >= y - 1; cy--) {
            if (!w.blockExists(x, cy, z)) continue;
            boolean water = w.getBlock(x, cy, z)
                .getMaterial() == Material.water;
            if (water && w.getBlockMetadata(x, cy, z) != 0) return true;
        }
        return false;
    }

    /** Planning time for this search in this tick: its part of what all searches may take (see {@link SearchPace}). */
    private static long budget() {
        MinecraftServer server = MinecraftServer.getServer();
        long[] times = server.tickTimeArray;
        long mean = LongStream.of(times)
            .sum() / times.length;
        return PACE.take(server.getTickCounter(), mean);
    }

    /**
     * Notes a teleport of the bot since the last tick. Riding an elevator is one too, but that one the walk asked
     * for.
     */
    private void noteServerMove() {
        int now = bot.conn()
            .teleportCount();
        if (now != teleportsSeen) {
            teleportsSeen = now;
            if (follower == null || !follower.riding()) {
                report.movedByServer(last[0], last[1], last[2], bot.blockX(), bot.blockY(), bot.blockZ());
                // The route in hand was for where the body was: plan again from where it is.
                if (follower != null) follower.stop();
                follower = null;
                search = null;
            }
        }
        last = Bot.feet(bot.player());
    }

    private Status noWay() {
        return fail("unreachable", "no way to get there" + (closest == null ? "" : ": " + closest), null);
    }

    private Status fail(String code, String message, String block) {
        failCode = code;
        failMessage = message;
        if ("stuck".equals(code)) {
            EntityPlayerMP p = bot.player();
            int x = bot.blockX(), y = bot.blockY(), z = bot.blockZ();
            boolean inWater = p.isInWater();
            boolean current = inWater && flows(p.worldObj, x, y, z);
            failMessage += " (" + report.sentence(x, y, z, inWater, current) + ")";
            failDetail = report.toJson(x, y, z, inWater, current);
        }
        if ("unreachable".equals(code)) failMessage += " (walking permissions: dig=" + (rule != Rules.NO_BREAK)
            + ", climb=" + mayPillar + ", maxDrop=" + maxDrop()
            + (maxWalk > 0 ? ", maxWalk=" + maxWalk : "") + ")";
        failBlock = block;
        stop();
        return Status.FAILED;
    }
}
