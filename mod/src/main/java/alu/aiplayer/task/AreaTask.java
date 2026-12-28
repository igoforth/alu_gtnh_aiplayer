package alu.aiplayer.task;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

import net.minecraft.block.Block;
import net.minecraft.block.material.Material;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.item.Item;
import net.minecraft.item.ItemStack;
import net.minecraft.util.AxisAlignedBB;
import net.minecraft.world.World;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.act.Digger;
import alu.aiplayer.act.Inventories;
import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.act.Machines;
import alu.aiplayer.act.Orientation;
import alu.aiplayer.act.Placer;
import alu.aiplayer.act.Reach;
import alu.aiplayer.act.Sight;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Json;
import alu.aiplayer.nav.Goal;
import alu.aiplayer.nav.NavWorld;
import alu.aiplayer.nav.Navigator;
import alu.aiplayer.nav.Rules;
import alu.aiplayer.nav.TerrainLog;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Kinds;
import alu.aiplayer.util.Names;
import alu.aiplayer.world.WorldQueries;

/**
 * Shared machinery for tasks that work through many block positions: get within reach of a cell, dig or place
 * there, keep count of what was skipped and why, empty the inventory at a drop-off chest when it fills, fetch
 * material from a supply chest when it runs out, and sweep up the drops.
 * <p>
 * Nothing here remembers progress across a restart. Subclasses decide what is left to do by looking at the world,
 * which is what makes these tasks safe to start again.
 */
abstract class AreaTask extends Task {

    protected enum Act {
        /** Still working on this cell. */
        BUSY,
        /** The cell is as wanted. */
        OK,
        /** Gave up on this cell; the reason is recorded. */
        SKIPPED,
        /** Could not get within reach of this cell. Nothing is recorded; the caller decides what that means. */
        UNREACHABLE,
        /** Placing needs an item the bot does not carry. */
        NEED_MATERIAL,
        /** The task itself has failed. */
        FAILED
    }

    private static final int PLACE_COOLDOWN = 4;
    private static final int MAX_ATTEMPTS_PER_CELL = 4;

    protected final List<int[]> dropoff;
    protected final List<int[]> supply;
    /** What to do when the inventory is full and there is no drop-off: "fail" or "leave" drops on the ground. */
    protected final String overflow;

    protected Navigator nav;
    protected Digger digger;
    protected NavWorld.BreakRule rule = Rules.NATURAL_ONLY;
    protected int removed;
    protected int placed;
    private int alreadyMatches;
    protected final Travel travel;
    /** The box an area task works in. */
    protected int x1, y1, z1, x2, y2, z2;
    /** The cells still to place, those that had nothing to go against yet, and the one being worked on. */
    protected List<int[]> targets = new ArrayList<>();
    protected List<int[]> deferred = new ArrayList<>();
    protected boolean progressSinceDeferral;
    protected int[] current;
    /** Compatibility fields for the last completed sweep only; history below retains earlier observations. */
    private JsonArray remainingDrops = new JsonArray();
    private String collectionProblem;
    private final JsonArray collectionSweeps = new JsonArray();
    private JsonObject collecting;

    private final Map<String, Integer> skipCounts = new LinkedHashMap<>();
    private final JsonArray skipExamples = new JsonArray();
    protected final Set<Long> gaveUp = new HashSet<>();
    private final Map<Long, Integer> attempts = new HashMap<>();
    private int cooldown;
    private boolean walking;
    /** Set only on the short trip to get off a target before breaking it. */
    private Goal footingGoal;
    private long lastFootingCell = Long.MIN_VALUE;
    private int footingTrips;
    private int recentre;
    private int recentred;
    private int airborne;

    /** Why the last trip to a supply container went wrong, if one did. */
    protected String supplyProblem;

    private ContainerTrip trip;
    private Runnable afterTrip;
    private int tripIndex;
    private boolean tripIsDropoff;
    private Collector collector;

    AreaTask(String type, JsonObject params) {
        super(type, params);
        travel = new Travel(params);
        dropoff = Params.posList(params, "dropoff");
        supply = Params.posList(params, "supply");
        overflow = J.str(params, "overflow", "fail");
        if (!overflow.equals("fail") && !overflow.equals("leave")) {
            throw new IllegalArgumentException("overflow must be \"fail\" or \"leave\"");
        }
    }

    @Override
    public void start(Bot bot) {
        super.start(bot);
        nav = travel.navigator(bot);
        nav.explainClimbing(true);
        nav.interaction(false);
        digger = new Digger(bot, nav.maxDrop());
    }

    @Override
    public void cleanup() {
        if (nav != null) nav.stop();
        if (digger != null) digger.abort();
        if (trip != null) trip.stop();
        if (collector != null) collector.stop();
    }

    protected static long key(int x, int y, int z) {
        return NavWorld.key(x, y, z);
    }

    protected static long key(int[] c) {
        return key(c[0], c[1], c[2]);
    }

    protected void skip(int[] c, String reason) {
        if ("unreachable".equals(reason)) reason = why(c, reason);
        gaveUp.add(key(c));
        skipCounts.merge(reason, 1, Integer::sum);
        if (skipExamples.size() < 12) skipExamples.add(Json.put(Json.pos(c), "reason", J.prim(reason)));
    }

    private Act skipped(int[] c, String reason) {
        skip(c, reason);
        return Act.SKIPPED;
    }

    protected void countSkip(String reason, int n) {
        if (n > 0) skipCounts.merge(reason, n, Integer::sum);
    }

    // ---- the area -------------------------------------------------------------------------------------------

    /** The box between two corners, its heights kept within {@code least} and {@code most}. */
    protected final void setBox(int ax, int ay, int az, int bx, int by, int bz, int least, int most) {
        x1 = Math.min(ax, bx);
        x2 = Math.max(ax, bx);
        y1 = Math.max(least, Math.min(ay, by));
        y2 = Math.min(most, Math.max(ay, by));
        z1 = Math.min(az, bz);
        z2 = Math.max(az, bz);
    }

    private static final int MAX_VOLUME = 32768;

    /** The box between the corners x1, y1, z1 and x2, y2, z2 of the params. */
    protected final void readBox(int least, int most) {
        setBox(
            J.reqCoord(params, "x1"),
            J.reqHeight(params, "y1"),
            J.reqCoord(params, "z1"),
            J.reqCoord(params, "x2"),
            J.reqHeight(params, "y2"),
            J.reqCoord(params, "z2"),
            least,
            most);
        long volume = ((long) x2 - x1 + 1) * ((long) y2 - y1 + 1) * ((long) z2 - z1 + 1);
        if (volume > MAX_VOLUME) throw new IllegalArgumentException("the box holds " + volume + " cells; the limit is " + MAX_VOLUME);
    }

    protected final boolean inBox(int x, int y, int z) {
        return x >= x1 && x <= x2 && y >= y1 && y <= y2 && z >= z1 && z <= z2;
    }

    /** Close enough that the whole area is loaded and the first target is a short walk. */
    private int approachRange() {
        return Math.max(4, Math.max(x2 - x1, z2 - z1) / 2 + 6);
    }

    /** Sets out for the area. */
    protected final void approach(NavWorld.BreakRule along) {
        phase = "going to the area";
        nav.go(Goal.column((x1 + x2) / 2, (z1 + z2) / 2, approachRange()), along);
    }

    /** Returns true once the bot is at the area. Fails the task if it cannot get near. */
    protected final boolean atArea() {
        // The bot may ignore height here: it only has to be near enough for the chunks to be loaded.
        int dx = bot.blockX() - (x1 + x2) / 2, dz = bot.blockZ() - (z1 + z2) / 2;
        int r = approachRange();
        if (dx * dx + dz * dz <= r * r) {
            nav.stop();
            return true;
        }
        Navigator.Status st = nav.tick();
        if (st == Navigator.Status.FAILED) fail(nav, "cannot get to the area: ");
        return st == Navigator.Status.ARRIVED;
    }

    // ---- one cell -------------------------------------------------------------------------------------------

    /** Digs out one cell, walking within reach first if need be. Call every tick until it is not BUSY. */
    protected Act digCell(int[] c) {
        int x = c[0], y = c[1], z = c[2];
        EntityPlayerMP p = bot.player();
        World w = p.worldObj;
        if (p.isInWater()) bot.motion.jump = true;
        if (digger.busy()) {
            Digger.Status st = digger.tick();
            if (st == Digger.Status.WORKING) return Act.BUSY;
            if (st == Digger.Status.DONE) {
                // A climbing block of the bot's own coming down is not part of the work: it is said in the
                // climbing blocks' list, not counted as removed.
                int[] dug = diggingAt != null ? diggingAt : c;
                if (diggingOwnClimbingBlock) bot.terrain()
                    .takenDown(dug[0], dug[1], dug[2], diggingBlock, diggingMeta);
                else if (diggingUnlisted) clearedInFront.add(Json.put(Json.pos(dug), "block", Names.blockId(diggingBlock) + "/" + diggingMeta));
                else removed++;
                bot.forgetScaffold(dug[0], dug[1], dug[2]);
                // What stood in front of the cell is gone; the cell itself is still to do.
                boolean inFront = diggingAt != null;
                diggingAt = null;
                return inFront ? Act.BUSY : Act.OK;
            }
            diggingAt = null;
            return digFailed(c);
        }
        if (walking) {
            Navigator.Status st = nav.tick();
            if (st == Navigator.Status.WORKING) {
                // If only the centre of the current cell has independent footing, an empty cell-to-cell path
                // won't finish the step. Align inside it, then let the navigator test the live stance again.
                if (footingGoal != null && p.onGround && footingGoal.reached(bot.blockX(), bot.blockY(), bot.blockZ())) {
                    bot.motion.moveToward(p, bot.blockX() + 0.5, bot.blockZ() + 0.5);
                }
                return Act.BUSY;
            }
            walking = false;
            if (footingGoal != null) {
                footingGoal = null;
                if (st == Navigator.Status.FAILED) return keepFooting(c, digger.failMessage + "; no reachable safe stance");
            } else if (st == Navigator.Status.FAILED) return walkFailed(c);
        }
        if (w.blockExists(x, y, z)) {
            Block block = w.getBlock(x, y, z);
            if (block.isAir(w, x, y, z)) return Act.OK;
            // The work list may be minutes old: someone could have put a chest here since.
            String why = untouchable(w, x, y, z, block);
            if ("has contents".equals(why) && named(x, y, z)) why = null;
            if (why == null && nextToLava(w, x, y, z)) why = "next to lava";
            if (why != null) return skipped(c, why);
            // A player digs the block the crosshair is on: within reach is not enough, it has to be seen.
            if (Reach.canReach(p, x, y, z)) {
                boolean seen = Sight.lookPoint(p, x, y, z, -1, null, false) != null;
                if (seen) diggingUnlisted = false;
                int[] dig = seen ? c : wantedInFront(p, w, x, y, z);
                if (dig != null) {
                    diggingAt = dig == c ? null : dig;
                    diggingBlock = w.getBlock(dig[0], dig[1], dig[2]);
                    diggingMeta = w.getBlockMetadata(dig[0], dig[1], dig[2]);
                    // Asked for by position (dig_blocks on one of its own climbing blocks), it is the work itself.
                    diggingOwnClimbingBlock = bot.scaffoldCells()
                        .contains(key(dig[0], dig[1], dig[2])) && Rules.isFiller(diggingBlock) && !named(dig[0], dig[1], dig[2]);
                    digger.begin(dig[0], dig[1], dig[2]);
                    return Act.BUSY;
                }
            }
        }
        if (bump(x, y, z) > MAX_ATTEMPTS_PER_CELL) return Act.UNREACHABLE;
        // Treetops and what lies on them hang far above anything to stand on. Not worth a search, or a tower.
        if (w.blockExists(x, y, z) && isFoliage(w, x, y, z) && y > groundNear(w, x, z) + 6) return Act.UNREACHABLE;
        // To where the block is seen. While tidying up, no new climbing blocks: that would never end.
        nav.go(Sight.seeing(w, x, y, z, -1, false), rule, tidyList == null);
        walking = true;
        return Act.BUSY;
    }

    /** The cell being dug in place of the current one, because it stands in front of it; null when the current one is. */
    private int[] diggingAt;
    /** Whether that cell is one the work did not name. */
    private boolean diggingUnlisted;
    /** What was cleared from in front of the work's own cells without being named in it: {x, y, z, block}. */
    private final JsonArray clearedInFront = new JsonArray();

    /**
     * The block the bot's look at a cell it cannot see lands on, when that block is itself to be dug in this work and
     * may be, or is something the game lets a block replace (a snow layer, tall grass): a player digs what is in front
     * to get at what is behind. Null when what stands in front is any other block the work does not name, so that
     * the bot goes to where the cell is seen instead.
     */
    private int[] wantedInFront(EntityPlayerMP p, World w, int x, int y, int z) {
        net.minecraft.util.MovingObjectPosition hit = w.func_147447_a(
            Sight.eyes(p),
            net.minecraft.util.Vec3.createVectorHelper(x + 0.5, y + 0.5, z + 0.5),
            false,
            false,
            false);
        if (hit == null || hit.typeOfHit != net.minecraft.util.MovingObjectPosition.MovingObjectType.BLOCK) return null;
        int fx = hit.blockX, fy = hit.blockY, fz = hit.blockZ;
        if ((fx == x && fy == y && fz == z) || !Reach.canReach(p, fx, fy, fz)) return null;
        int[] found = null;
        for (int[] t : targets) if (t[0] == fx && t[1] == fy && t[2] == fz) found = t;
        if (found == null) for (int[] t : deferred) if (t[0] == fx && t[1] == fy && t[2] == fz) found = t;
        Block front = w.getBlock(fx, fy, fz);
        // What the game itself lets a block be put in place of (a snow layer, tall grass) is cleared as a player
        // clears it, whether or not the work names it, and is told in the result. Nothing else is: a rail, a torch or
        // a lever has no body to bump into either, and is somebody's work.
        diggingUnlisted = false;
        if (found == null && front.getMaterial().isReplaceable() && !front.getMaterial().isLiquid()) {
            found = new int[] { fx, fy, fz };
            diggingUnlisted = true;
        }
        if (found == null) return null;
        String why = untouchable(w, fx, fy, fz, front);
        if ("has contents".equals(why) && named(fx, fy, fz)) why = null;
        return why == null && !nextToLava(w, fx, fy, fz) ? found : null;
    }

    private Block diggingBlock;
    private int diggingMeta;
    private boolean diggingOwnClimbingBlock;

    /** Kinds of block that turned out to need a tool the bot does not carry, with the reason as written in the result. */
    protected final Map<String, String> noToolWhy = new HashMap<>();

    /**
     * Whether meeting a block the bot has no tool for ends the task. It does where digging is the whole job;
     * a task with other work to do passes such blocks by and reports them.
     */
    protected boolean stopsWithoutTool() {
        return true;
    }

    private Act digFailed(int[] c) {
        String code = digger.failCode;
        if (Digger.UNSAFE_FOOTING.equals(code)) {
            footingTrips = lastFootingCell == key(c) ? footingTrips + 1 : 1;
            lastFootingCell = key(c);
            if (footingTrips > MAX_ATTEMPTS_PER_CELL) return keepFooting(c, digger.failMessage + "; could not stay on safe footing");
            // Walk to existing footing; don't consume filler or dig a different block to escape this one.
            footingGoal = Goal.besideFooting(bot, c[0], c[1], c[2], nav.maxDrop());
            nav.go(footingGoal, Rules.NO_BREAK, false);
            walking = true;
            return Act.BUSY;
        }
        if ("no_tool".equals(code) && !stopsWithoutTool()) {
            String why = "no tool for " + digger.failBlock + needsWords(digger.failNeeds);
            noToolWhy.put(digger.failBlock, why);
            return skipped(c, why);
        }
        if ("no_tool".equals(code) || "denied".equals(code)) {
            JsonObject detail = "denied".equals(code) ? bot.refusalDetail(c[0], c[1], c[2]) : Json.pos(c);
            Json.put(detail, "block", J.prim(digger.failBlock), "needs", "no_tool".equals(code) ? digger.failNeeds : null);
            fail(code, digger.failMessage, detail);
            return Act.FAILED;
        }
        if ("out_of_reach".equals(code)) return Act.BUSY; // moved since the check; the next tick walks closer
        return skipped(c, code == null ? "failed" : code);
    }

    private Act keepFooting(int[] c, String reason) {
        cellWhy.put(key(c), reason); // also explains a climbing block left standing during cleanup
        return skipped(c, reason);
    }

    /** " (needs tool class "wrench" level 2)", for a skip reason; empty when the block names no tool class. */
    private static String needsWords(JsonObject needs) {
        if (needs == null || !needs.has("tool")) return "";
        return " (needs tool class \"" + needs.get("tool")
            .getAsString() + "\" level " + needs.get("level")
                .getAsInt() + ")";
    }

    private Act walkFailed(int[] c) {
        cellWhy.put(key(c), nav.failCode + ": " + nav.failMessage
            + " (the walk was to a place from which the block is seen: blocks that are not part of this work may stand in front of it)");
        // Running out of blocks to climb with only means this cell is too high; a missing tool stops everything.
        if ("no_tool".equals(nav.failCode) && stopsWithoutTool()) {
            fail(nav.failCode, nav.failMessage, Json.put(Json.pos(c), "block", nav.failBlock));
            return Act.FAILED;
        }
        return Act.UNREACHABLE;
    }

    /** Opening a cell beside lava lets it run, onto the bot and over the drops. */
    private static boolean nextToLava(World w, int x, int y, int z) {
        return isLava(w, x + 1, y, z) || isLava(w, x - 1, y, z)
            || isLava(w, x, y, z + 1)
            || isLava(w, x, y, z - 1)
            || isLava(w, x, y + 1, z);
    }

    private static boolean isLava(World w, int x, int y, int z) {
        return w.blockExists(x, y, z) && w.getBlock(x, y, z)
            .getMaterial() == Material.lava;
    }

    /** Leaves, and thin things resting on them such as snow. */
    protected static boolean isFoliage(World w, int x, int y, int z) {
        Material m = w.getBlock(x, y, z)
            .getMaterial();
        if (m == Material.leaves || m == Material.vine) return true;
        return (m == Material.snow || m == Material.plants) && w.getBlock(x, y - 1, z)
            .getMaterial() == Material.leaves;
    }

    private final Map<Long, Integer> groundCache = new HashMap<>();

    /** The highest ground (foliage not counted) within a few blocks of a column. */
    private int groundNear(World w, int x, int z) {
        int best = -1;
        for (int dx = -4; dx <= 4; dx += 2) {
            for (int dz = -4; dz <= 4; dz += 2) {
                final int cx = x + dx, cz = z + dz;
                if (!w.blockExists(cx, 64, cz)) continue;
                best = Math.max(best, groundCache.computeIfAbsent(key(cx, 0, cz), k -> WorldQueries.surfaceY(w, cx, cz)));
            }
        }
        return best;
    }

    private int bump(int x, int y, int z) {
        return attempts.merge(key(x, y, z), 1, Integer::sum);
    }

    /**
     * Why cells could not be done, beyond the plain words: kept per cell for the ones a task gives up on at the end
     * (nothing to place against, unreachable), so the result says what a cell that must face a certain way needed.
     */
    private final Map<Long, String> cellWhy = new HashMap<>();

    /** What went wrong with this cell, in words, or {@code plain} when nothing more is known. */
    protected String why(int[] c, String plain) {
        return cellWhy.getOrDefault(key(c), plain);
    }

    /** Keeps what a cell that is put off is waiting for, for the result if it is given up on in the end. */
    protected void waitsFor(int[] c, String why) {
        cellWhy.put(key(c), why);
    }

    /** Placed blocks that came out with another meta than the one wanted: {x, y, z, want, got}. */
    private final JsonArray cameOut = new JsonArray();
    private int cameOutCount;

    private void cameOut(int[] c, int want, int got, String why) {
        cameOutCount++;
        if (cameOut.size() < 12) cameOut.add(Json.put(Json.pos(c), "want", want, "got", got, "why", why));
    }

    /** One of the names a parameter may have, as its index; -1 when it is not given. */
    protected static int choice(JsonObject o, String key, String[] names) {
        if (!J.has(o, key)) return -1;
        int i = Arrays.asList(names)
            .indexOf(J.reqStr(o, key));
        if (i < 0) throw new IllegalArgumentException(key + " is one of " + String.join(", ", names));
        return i;
    }

    protected static void refuseBoth(int want, int against, int look) {
        if (want >= 0 && (against >= 0 || look >= 0)) {
            throw new IllegalArgumentException(
                "blockMeta makes the body choose the click and the look itself; give it, or against and look, not both");
        }
    }

    /** How blocks placed against a chosen neighbour or with a chosen look turned out: {x, y, z, block, …}. */
    private final JsonArray cameOutAs = new JsonArray();
    private int cameOutAsCount;
    private static final int CAME_OUT_AS_LISTED = 32;

    private void cameOutAs(World w, int x, int y, int z) {
        cameOutAsCount++;
        if (cameOutAs.size() >= CAME_OUT_AS_LISTED) return;
        JsonObject o = Json.put(J.pos(x, y, z), "block", Names.blockId(w.getBlock(x, y, z)) + "/" + w.getBlockMetadata(x, y, z));
        JsonObject more = Machines.placedAs(w.getTileEntity(x, y, z));
        cameOutAs.add(more == null ? o : Json.copy(more, o));
    }

    // What a cell is placed with, for the tasks that place.

    /** The item that goes into the cell; null when the bot has none of what may go there. */
    protected ItemFilter itemFor(int[] cell) {
        return null;
    }

    /** The meta the block must come out with; -1 for any. */
    protected int wantFor(int[] cell) {
        return -1;
    }

    /** The neighbour to click, an index in {@link Placer#AGAINST}; -1 for any. */
    protected int againstFor(int[] cell) {
        return -1;
    }

    /** The way to look as it clicks, an index in {@link Placer#LOOKS}; -1 for any. */
    protected int lookFor(int[] cell) {
        return -1;
    }

    /** What the click for a cell is on, in words. */
    private static String clicked(int against) {
        return against >= 0 ? "the block " + Placer.AGAINST[against] + " it" : "a block beside it";
    }

    /**
     * Places the block that goes into a cell. One that has to come out with a given meta is placed from where the
     * bot's look and the face it clicks give that meta; one that names a neighbour to click or a way to look, by
     * clicking that neighbour while looking that way, from a spot the bot finds for it. A cell where no click can do
     * it is skipped with the reason.
     */
    protected Act placeCell(int[] c) {
        int x = c[0], y = c[1], z = c[2];
        ItemFilter item = itemFor(c);
        int want = wantFor(c), against = againstFor(c), look = lookFor(c);
        boolean chosenClick = against >= 0 || look >= 0;
        World w = bot.player().worldObj;
        EntityPlayerMP p = bot.player();
        if (p.isInWater()) bot.motion.jump = true;
        if (cooldown > 0) {
            cooldown--;
            return Act.BUSY;
        }
        if (walking) {
            Navigator.Status st = nav.tick();
            if (st == Navigator.Status.WORKING) return Act.BUSY;
            walking = false;
            if (st == Navigator.Status.FAILED) return walkFailed(c);
        }
        if (recentre > 0) {
            // Standing with a shoulder in the target cell: shuffle back to the middle of the bot's own cell.
            recentre--;
            bot.motion.moveToward(p, bot.blockX() + 0.5, bot.blockZ() + 0.5);
            return Act.BUSY;
        }
        // An airborne player can place from an intentionally chosen hover, but do not chase a falling body.
        if (!p.onGround && !p.isInWater() && Math.abs(p.posY - p.prevPosY) > 0.02 && ++airborne < 60) return Act.BUSY;
        airborne = 0;
        // The stack the block is placed from (the first that matches, as the placing itself picks it): which variant.
        int from = Inventories.find(p, item);
        ItemStack using = from < 0 ? null : p.inventory.mainInventory[from].copy();
        Placer.Result r;
        Placer.Facing facing = new Placer.Facing();
        if (chosenClick) {
            r = Placer.placeBy(bot, x, y, z, item, against, look, facing);
        } else if (want >= 0) {
            if (w.blockExists(x, y, z) && !Placer.isReplaceable(w, x, y, z)
                && w.getBlockMetadata(x, y, z) != want
                && using != null
                && w.getBlock(x, y, z) == Orientation.blockOf(using.getItem())) {
                return skipped(c, "the same block is already there, as /" + w.getBlockMetadata(x, y, z) + " (not /" + want + ")");
            }
            r = Placer.placeAs(bot, x, y, z, item, want, facing);
        } else {
            r = Placer.place(bot, x, y, z, item);
        }
        // Off the middle of its cell the look from there is not quite the one the way needs: to the middle first.
        boolean aside = r == Placer.Result.OFF_CENTRE || r == Placer.Result.IN_THE_WAY && (bot.blockX() != x || bot.blockZ() != z);
        if (aside && recentred < 3) {
            recentred++;
            recentre = 6;
            return Act.BUSY;
        }
        recentred = 0;
        switch (r) {
            case PLACED:
            case WRONG:
                placed++;
                walksFailed = 0;
                if (using != null) placedItems.add(using, 1);
                cooldown = PLACE_COOLDOWN;
                if (r == Placer.Result.WRONG) cameOut(c, want, facing.got, facing.why);
                if (chosenClick) cameOutAs(w, x, y, z);
                return Act.OK;
            case OCCUPIED: {
                Block there = w.getBlock(x, y, z);
                int meta = w.getBlockMetadata(x, y, z);
                // A named placement is satisfied only by the requested block/variant, not any obstruction.
                // For mod items with unknown placement mapping, report the occupied cell rather than guess.
                boolean same = Orientation.blockOf(item.item) == there
                    && (want >= 0 ? meta == want : item.meta < 0 || meta == placedMeta(item.item, item.meta, -1));
                if (same) {
                    alreadyMatches++;
                    return Act.OK;
                }
                return skipped(c, "occupied by " + Names.blockId(there) + "/" + meta + "; not replaced");
            }
            case NO_ITEM:
                return Act.NEED_MATERIAL;
            case NO_WAY:
                return skipped(c, facing.why);
            case NO_SUPPORT:
                if (facing.why != null) cellWhy.put(key(c), facing.why);
                return Act.SKIPPED;
            case REJECTED:
                if (bot.placementWasRefused()) {
                    fail("denied", bot.refused("placing a block at (" + x + "," + y + "," + z + ")"), bot.refusalDetail(x, y, z));
                    return Act.FAILED;
                }
                if (bump(x, y, z) >= 2) return skipped(c, "rejected");
                cooldown = PLACE_COOLDOWN;
                return Act.BUSY;
            default: // OUT_OF_REACH, IN_THE_WAY, OFF_CENTRE
                cellWhy.put(key(c), r == Placer.Result.IN_THE_WAY ? "the bot occupies the target cell; could not find a clear placement position"
                    : r == Placer.Result.OFF_CENTRE ? "could not align with the required placement position" : "out of reach from the current position");
                if (bump(x, y, z) > MAX_ATTEMPTS_PER_CELL) return Act.UNREACHABLE;
                Goal goal = null;
                if (chosenClick) {
                    if (!Placer.roomToClick(w, x, y, z, against, look)) {
                        return skipped(c, "nowhere to stand for it: every place within reach from which the click is on " + clicked(against)
                            + (look >= 0 ? " while looking " + Placer.LOOKS[look] : "") + " is taken up by blocks");
                    }
                    String noFooting = noFootingToClick(c);
                    if (noFooting != null) return skipped(c, noFooting);
                    goal = Placer.clickGoal(w, x, y, z, against, look);
                    cellWhy.put(
                        key(c),
                        "unreachable: found nowhere to stand that is in reach of " + clicked(against)
                            + (look >= 0 ? " and looks " + Placer.LOOKS[look] + " at it" : ""));
                } else if (want >= 0 && using != null) {
                    goal = Placer.facingGoal(w, x, y, z, using, want);
                    if (goal != null) {
                        String needed = Placer.lookNeeded(w, x, y, z, using, want);
                        cellWhy.put(
                            key(c),
                            "unreachable: found nowhere to stand that is in reach and gives /" + want
                                + (needed == null ? "" : " (" + needed + ")"));
                    }
                }
                if (goal == null) goal = Goal.reach(x, y, z, true);
                nav.go(goal, rule);
                walking = true;
                return Act.BUSY;
        }
    }

    /** The meta a block placed from this item gets, as far as that can be foreseen. */
    private static int placedMeta(Item item, int meta, int otherwise) {
        try {
            return Orientation.placedMeta(item, meta);
        } catch (Throwable t) {
            return otherwise;
        }
    }

    /**
     * For a block that must come out as {@code want} when the variant of its item was left to the bot: the one whose
     * clicks can give that meta in this cell. Null, the reason told to {@code refuse}, when no variant can; a block
     * whose placing code the body cannot foresee keeps "any variant".
     */
    protected ItemFilter variant(ItemFilter any, int want, int[] c, String where, Consumer<String> refuse) {
        Block b = Orientation.blockOf(any.item);
        if (b == null || Orientation.rule(b) == Orientation.Rule.UNKNOWN) return any;
        World w = bot.player().worldObj;
        int d = Orientation.damageFor(w, c[0], c[1], c[2], any.item, want);
        if (d >= 0) return new ItemFilter(any.id, d, -1);
        Set<Integer> can = Orientation
            .allOutcomes(Orientation.rule(b), Orientation.ways(w, c[0], c[1], c[2], b, placedMeta(any.item, 0, 0)));
        refuse.accept(
            "no variant of " + any.id + " can come out as /" + want + where + " (" + any.id + ":0 comes out as " + Orientation.metas(can) + ")");
        return null;
    }

    /** Placing the current cell is over, one way or the other. A cell with nothing to go against waits for a neighbour. */
    protected final void settle(Act a) {
        if (a == Act.UNREACHABLE) skip(current, "unreachable");
        if (a == Act.OK) progressSinceDeferral = true;
        else if (!gaveUp.contains(key(current))) deferred.add(current);
        current = null;
    }

    protected String unsupported(int[] cell) {
        return why(cell, "nothing to place against");
    }

    /**
     * Makes the next cell to place the current one; it stays null while the bot walks to where some can be placed.
     * False when there is none left that can be placed.
     */
    protected final boolean nextTarget() {
        if (targets.isEmpty()) {
            if (deferred.isEmpty() || !progressSinceDeferral) {
                for (int[] d : deferred) skip(d, unsupported(d));
                deferred.clear();
                return false;
            }
            // Blocks that had nothing to go against may have neighbours now.
            targets = deferred;
            deferred = new ArrayList<>();
            progressSinceDeferral = false;
        }
        current = nextToPlace();
        return true;
    }

    // ---- choosing the next cell to place --------------------------------------------------------------------

    /** How many cells one walk is planned for: the search ends wherever the first of them can be placed from. */
    private static final int WALK_CELLS = 24;
    /** How many blocks of distance a layer of height counts for when choosing them: low work goes first. */
    private static final double LAYER_WEIGHT = 6.0;
    private static final int WALKS_BEFORE_GIVING_UP = 3;
    static final String NOT_TRIED = "not tried: no way was found to any of the " + WALK_CELLS * WALKS_BEFORE_GIVING_UP
        + " nearest and lowest cells before these";

    /** On the way to where some of the cells still to do are within reach, and which cells the walk is for. */
    private boolean walkingToWork;
    private List<int[]> walkedFor;
    private int walksFailed;
    /** A way to cells was found that stacks blocks to climb on, and the bot carries none. */
    protected boolean needsClimbingBlocks;

    /**
     * The next cell to place, taken out of the targets, chosen as a player builds: from where the bot stands,
     * the lowest cell within reach that a try settles, and of those the nearest; and when nothing is within reach,
     * a walk to wherever any of the nearest and lowest of the rest can be placed from, one search for many cells at
     * once. Null while that walk goes on, and when it found no way: then the cells it was for are skipped, and
     * after three such walks in a row with nothing placed in between, the rest too, untried. Cells with nothing to
     * go against yet are deferred.
     */
    protected int[] nextToPlace() {
        if (walkingToWork) {
            Navigator.Status st = nav.tick();
            if (st == Navigator.Status.WORKING) return null;
            walkingToWork = false;
            if (st == Navigator.Status.FAILED) {
                noWayToAny();
                return null;
            }
        }
        int[] cell = takeWithinReach();
        if (cell == null && walkedFor != null) {
            // The walk ended and still nothing is within reach: take the cells it was for one at a time.
            walkedFor.retainAll(targets);
            cell = takeNearest(walkedFor, true);
            targets.remove(cell);
        }
        walkedFor = null;
        if (cell == null) walkToWork();
        return cell;
    }

    private double eyesDistanceSq(int[] c) {
        EntityPlayerMP p = bot.player();
        return Reach.distanceSq(p.posX, p.posY + Reach.EYE_HEIGHT, p.posZ, c[0], c[1], c[2]);
    }

    /** Takes a cell out of a list whose order does not matter. */
    protected static int[] take(List<int[]> cells, int i) {
        int[] c = cells.get(i);
        cells.set(i, cells.get(cells.size() - 1));
        cells.remove(cells.size() - 1);
        return c;
    }

    private int[] takeWithinReach() {
        // A block is placed by clicking the one beside it: the cell itself may be a block further than the arm goes.
        double far = (Reach.BLOCK_REACH + 1) * (Reach.BLOCK_REACH + 1);
        int best = -1, lowest = 0;
        double bestDist = 0;
        for (int i = 0; i < targets.size(); i++) {
            int[] t = targets.get(i);
            double d = eyesDistanceSq(t);
            if (d > far || best >= 0 && (t[1] > lowest || t[1] == lowest && d >= bestDist)) continue;
            if (!Placer.settlesFromHere(bot, t[0], t[1], t[2], itemFor(t), wantFor(t), againstFor(t), lookFor(t))) continue;
            best = i;
            lowest = t[1];
            bestDist = d;
        }
        return best < 0 ? null : take(targets, best);
    }

    /** Sets off to where the nearest and lowest cells that have something to go against can be placed from. */
    private void walkToWork() {
        if (targets.isEmpty()) return;
        EntityPlayerMP p = bot.player();
        World w = p.worldObj;
        final Map<int[], Double> score = new IdentityHashMap<>();
        for (int[] t : targets) score.put(t, t[1] * LAYER_WEIGHT + Math.sqrt(eyesDistanceSq(t)));
        List<int[]> order = new ArrayList<>(targets);
        order.sort(Comparator.comparing(score::get));
        List<Goal> goals = new ArrayList<>();
        List<int[]> cells = new ArrayList<>();
        // Cells whose click no walk can end at, as things stand, and why. Looked into for the first few cells only.
        Map<int[], String> noFooting = new LinkedHashMap<>();
        int looked = 0;
        for (int[] t : order) {
            if (cells.size() >= WALK_CELLS) break;
            Goal g = null;
            ItemFilter item = itemFor(t);
            int want = wantFor(t), against = againstFor(t), look = lookFor(t);
            if (against >= 0 || look >= 0) {
                g = Placer.clickGoal(w, t[0], t[1], t[2], against, look);
                String why = g != null && looked++ < WALK_CELLS ? noFootingToClick(t) : null;
                if (why != null) {
                    noFooting.put(t, why);
                    continue;
                }
            } else {
                int slot = want >= 0 && item != null ? Inventories.find(p, item) : -1;
                if (slot >= 0) g = Placer.facingGoal(w, t[0], t[1], t[2], p.inventory.mainInventory[slot], want);
                if (g == null) g = Placer.supportGoal(w, t[0], t[1], t[2]);
            }
            if (g == null) continue;
            goals.add(g);
            cells.add(t);
        }
        if (cells.isEmpty()) {
            // Nothing a walk could be for: cells no click can be made for are settled now. While other cells can be
            // walked to they wait instead, since what is placed first may be what they are clicked from.
            noFooting.forEach((c, why) -> {
                targets.remove(c);
                skip(c, why);
            });
            if (!noFooting.isEmpty()) return;
            // None of what is left has anything to go against yet.
            deferred.addAll(targets);
            targets.clear();
            return;
        }
        walkedFor = cells;
        nav.go(Goal.any(goals), rule);
        walkingToWork = true;
    }

    /**
     * Why no walk can end where the click for a cell is made from: none of the cells with the eyes in reach of the
     * face has a floor, and the bot stacks no blocks to stand on. Null when one has, or when it may stack blocks and
     * carries some, which is then the search's to work out.
     */
    private String noFootingToClick(int[] c) {
        EntityPlayerMP p = bot.player();
        if (travel.climb && Rules.scaffold(p) != null) return null;
        // A bot the game lets fly needs no floor.
        if (p.capabilities.allowFlying) return null;
        int look = lookFor(c);
        Placer.Footing f = Placer.footingToClick(p.worldObj, p, c[0], c[1], c[2], againstFor(c), look);
        if (f.any || f.cells == 0) return null;
        return "nothing to stand on for it: the click on " + clicked(againstFor(c))
            + (look >= 0 ? " while looking " + Placer.LOOKS[look] : "")
            + " can only be made with the feet at y " + f.lowest + (f.highest > f.lowest ? " to " + f.highest : "")
            + ", and no place within reach at those heights has a floor; "
            + (travel.climb ? "the bot carries no blocks to stack and stand on" : "stacking blocks to stand on is off (climb)");
    }

    /** The search found no way to stand within reach of any cell the walk was for. */
    private void noWayToAny() {
        String why = nav.failCode + ": " + nav.failMessage;
        if (nav.climbingBlocksWouldTake > 0 && Rules.scaffold(bot.player()) == null) needsClimbingBlocks = true;
        for (int[] c : walkedFor) if (targets.remove(c)) skip(c, why);
        walkedFor = null;
        if (++walksFailed < WALKS_BEFORE_GIVING_UP) return;
        // Further off and higher than all of those: most likely as far out of reach, and each search for a way
        // costs time. Those cells were not tried, and the result says so.
        for (int[] t : targets) skip(t, NOT_TRIED);
        targets.clear();
        walksFailed = 0;
    }

    /** What the placed blocks were placed from, by kind: the variants that actually went in. */
    private final Kinds placedItems = new Kinds();

    /** Removes and returns the target nearest to the bot's eyes; with {@code lowestFirst}, among the lowest layer. */
    protected int[] takeNearest(List<int[]> targets, boolean lowestFirst) {
        int lowest = Integer.MAX_VALUE;
        if (lowestFirst) for (int[] t : targets) lowest = Math.min(lowest, t[1]);
        int best = -1;
        double bestDist = Double.MAX_VALUE;
        for (int i = 0; i < targets.size(); i++) {
            int[] t = targets.get(i);
            if (lowestFirst && t[1] != lowest) continue;
            double d = eyesDistanceSq(t);
            if (d < bestDist) {
                bestDist = d;
                best = i;
            }
        }
        return best < 0 ? null : take(targets, best);
    }

    // ---- errands --------------------------------------------------------------------------------------------

    /**
     * Runs whatever errand is in progress (a container trip or an item sweep). Returns true while one is, in which
     * case the task should do nothing else this tick.
     */
    protected boolean busyWithErrand() {
        if (collector != null) {
            if (collector.tick()) return true;
            String lowAir = "interrupted".equals(collector.failCode) && collector.failMessage != null
                && collector.failMessage.startsWith("air running low underwater") ? collector.failMessage : null;
            remainingDrops = collector.remaining();
            collectionProblem = collector.failCode == null ? null : collector.failCode + ": " + collector.failMessage;
            collectionSweeps.add(
                Json.put(
                    collecting,
                    "observedAt", System.currentTimeMillis(),
                    "pickedUpStacks", collector.picked,
                    "remaining", remainingDrops,
                    "problem", collectionProblem,
                    "disappearedTargets", Json.some(collector.disappeared)));
            collecting = null;
            collector = null;
            if (lowAir != null && !bot.invulnerable && bot.player().isInsideOfMaterial(net.minecraft.block.material.Material.water)) {
                fail("interrupted", lowAir);
                return true;
            }
        }
        if (trip == null) return false;
        ContainerTrip.Status st = trip.tick();
        if (st == ContainerTrip.Status.WORKING) return true;
        ContainerTrip finished = trip;
        trip = null;
        if (st == ContainerTrip.Status.FAILED && !tripIsDropoff) {
            supplyProblem = finished.failCode + ": " + finished.failMessage;
        }
        List<int[]> places = tripIsDropoff ? dropoff : supply;
        boolean incomplete = st == ContainerTrip.Status.FAILED
            || (tripIsDropoff ? finished.session.containerFull : !supplySatisfied());
        if (incomplete && tripIndex + 1 < places.size()) {
            // Try the next chest in the list.
            tripIndex++;
            beginTrip();
            return true;
        }
        if (incomplete && tripIsDropoff) {
            if (st == ContainerTrip.Status.FAILED) fail(finished);
            else fail("container_full", "the drop-off containers are full");
            return true;
        }
        Runnable next = afterTrip;
        afterTrip = null;
        if (next != null) next.run();
        return finished();
    }

    private Set<String> dropKeep;
    private List<ItemFilter> supplyWant;
    private int[] supplyHad;

    private boolean supplySatisfied() {
        for (int i = 0; i < supplyWant.size(); i++) {
            ItemFilter f = supplyWant.get(i);
            if (f.count > 0 && Inventories.count(bot.player(), f) - supplyHad[i] < f.count) return false;
        }
        return true;
    }

    private void beginTrip() {
        int[] at = (tripIsDropoff ? dropoff : supply).get(tripIndex);
        // The task's own permissions also apply while fetching material or unloading.
        trip = new ContainerTrip(bot, at, travel.dig).turns(Params.failIfBusy(params), false);
        travel.limitDrop(trip.nav);
        if (tripIsDropoff) {
            trip.session.deposit(dropPlan(dropKeep));
            return;
        }
        // Ask each further chest only for what the earlier ones did not provide.
        List<ItemFilter> rest = new ArrayList<>();
        for (int i = 0; i < supplyWant.size(); i++) {
            ItemFilter f = supplyWant.get(i);
            int gained = Inventories.count(bot.player(), f) - supplyHad[i];
            int need = f.count < 0 ? -1 : Math.max(0, f.count - Math.max(0, gained));
            if (need != 0) rest.add(new ItemFilter(f.id, f.meta, need));
        }
        if (rest.isEmpty()) rest.add(new ItemFilter(supplyWant.get(0).id, supplyWant.get(0).meta, 0));
        trip.session.withdraw(rest);
    }

    /** At most this many items of the kinds to keep stay with the bot on a drop-off trip. */
    private static final int KEEP_LIMIT = 256;

    protected int keepLimit() {
        return KEEP_LIMIT;
    }

    /** What to leave at a drop-off: everything but tools, food, a limited amount of what the task needs, and one
     * stack of filler to climb with. A fresh plan for each chest, since it counts what it has let through. */
    private ContainerSession.DepositPlan dropPlan(final Set<String> keep) {
        final ItemFilter scaffold = Rules.scaffold(bot.player());
        return new ContainerSession.DepositPlan() {

            private final Map<ItemStack, Integer> decided = new java.util.IdentityHashMap<>();
            private boolean keptScaffold;
            private int kept;

            @Override
            public int wanted(ItemStack stack) {
                // Asked more than once about the same stack, the answer must not change.
                Integer known = decided.get(stack);
                if (known != null) return known;
                int answer = -1;
                if (Inventories.isTool(stack) || Inventories.isFood(stack)) {
                    answer = 0;
                } else if (keep != null && keep.contains(Names.itemId(stack.getItem())) && kept < keepLimit()) {
                    kept += stack.stackSize;
                    answer = 0;
                } else if (scaffold != null && !keptScaffold && scaffold.matches(stack)) {
                    keptScaffold = true;
                    answer = 0;
                }
                decided.put(stack, answer);
                return answer;
            }

            @Override
            public void moved(ItemStack type, int count) {
                if (count > 0) unloaded.add(type, count);
            }
        };
    }

    /** What drop-off trips have left in the drop-off containers. */
    private final Kinds unloaded = new Kinds();

    /** Whether the inventory is full enough that digging should stop to deal with it. */
    protected boolean inventoryFull() {
        return Inventories.freeSlots(bot.player()) == 0;
    }

    /**
     * Deals with a full inventory. Returns true if work can go on (after a drop-off trip, or at once when drops
     * may be left lying); false if the task has failed.
     */
    protected boolean relieveInventory(final Set<String> keep) {
        if (!dropoff.isEmpty()) {
            startDropoff(keep, () -> {
                if (inventoryFull()) fail("inventory_full", "the drop-off trip did not free any space");
            });
            return true;
        }
        if (overflow.equals("leave")) return true;
        fail("inventory_full", "the inventory is full and no drop-off container was given");
        return false;
    }

    protected void startDropoff(final Set<String> keep, Runnable then) {
        phase = "emptying inventory";
        tripIsDropoff = true;
        tripIndex = 0;
        afterTrip = then;
        dropKeep = keep;
        beginTrip();
    }

    /** Fetches items from the supply containers. Fails the task if none were given. */
    protected void startSupply(List<ItemFilter> want, String missingMessage, JsonObject detail) {
        if (supply.isEmpty()) {
            fail("no_material", missingMessage, detail);
            return;
        }
        int before = countAll(want);
        fetch(want, () -> {
            // Nothing gained from any supply chest: the material is simply not there.
            if (countAll(supplyWant) <= before) fail("no_material", missingMessage, detail);
        });
    }

    /** The same for one kind. */
    protected void startSupply(ItemFilter item, int missing, String missingMessage) {
        List<ItemFilter> want = new ArrayList<>();
        want.add(new ItemFilter(item.id, item.meta, missing));
        startSupply(want, missingMessage, Json.of("item", item.toJson(), "missing", missing));
    }

    /**
     * Goes round the supply containers for the listed items, then runs {@code then}. Coming back with less than
     * asked, or nothing, is not a failure here; the caller looks at what the bot now carries.
     */
    protected void fetch(List<ItemFilter> want, Runnable then) {
        phase = "fetching material";
        tripIsDropoff = false;
        tripIndex = 0;
        supplyWant = want;
        supplyHad = new int[want.size()];
        for (int i = 0; i < supplyHad.length; i++) supplyHad[i] = Inventories.count(bot.player(), want.get(i));
        afterTrip = then;
        beginTrip();
    }

    private int countAll(List<ItemFilter> filters) {
        int n = 0;
        for (ItemFilter f : filters) n += Inventories.count(bot.player(), f);
        return n;
    }

    /** Starts picking up the drops lying in and around a box. */
    protected void sweep(int x1, int y1, int z1, int x2, int y2, int z2) {
        beginCollection("work_drops", AxisAlignedBB.getBoundingBox(x1 - 3, y1 - 2, z1 - 3, x2 + 4, y2 + 3, z2 + 4),
            20 * 90, travel.climb);
    }

    /** Each sweep observes one box at one time, not the whole task's current remainder. */
    private void beginCollection(String kind, AxisAlignedBB box, int ticks, boolean climb) {
        collecting = Json.of(
            "kind", kind,
            "dim", bot.player().dimension,
            "bounds", Json.of(
                "minX", box.minX,
                "minY", box.minY,
                "minZ", box.minZ,
                "maxX", box.maxX,
                "maxY", box.maxY,
                "maxZ", box.maxZ));
        collector = new Collector(bot, box, travel.dig ? rule : Rules.NO_BREAK, ticks, climb);
        travel.limitDrop(collector.nav);
    }

    // ---- tidying up -----------------------------------------------------------------------------------------

    private List<int[]> tidyList;
    private int[] tidyCurrent;
    /** Climbing blocks taken down while tidying, and the box they were in. */
    private int tidiedDown;
    private AxisAlignedBB tidied;
    /** Climbing blocks carried when tidying began; after the drops are swept up, how many did not come back. */
    private int fillerBeforeTidying;
    private boolean tidySwept;
    private int dropsNotPickedUp;
    /** Climbing blocks that tidying could not take down. */
    private final List<int[]> scaffoldLeft = new ArrayList<>();

    /** Whether a block at this cell is part of what the task is meant to leave behind. */
    protected boolean keepsBlock(int x, int y, int z) {
        return false;
    }

    /**
     * Takes down the climbing blocks this task put down, highest first. Returns true while it is still at it. What
     * it cannot get at without building more is left and listed in the result. Climbing blocks an earlier task left
     * standing are that task's to report, not this one's to go after: walking off to them took the bot away from
     * its work and into places it then needed new climbing blocks to leave.
     */
    protected boolean tidying() {
        EntityPlayerMP p = bot.player();
        World w = p.worldObj;
        if (tidyList == null) {
            tidyList = new ArrayList<>();
            for (TerrainLog.Cell c : bot.terrain()
                .stillStanding(w)) {
                if (!w.blockExists(c.x, c.y, c.z)) continue;
                if (keepsBlock(c.x, c.y, c.z)) {
                    bot.forgetScaffold(c.x, c.y, c.z);
                    continue;
                }
                tidyList.add(new int[] { c.x, c.y, c.z });
            }
            if (!tidyList.isEmpty()) phase = "tidying up";
            fillerBeforeTidying = Rules.fillerCarried(p);
        }
        if (tidyCurrent != null) {
            int[] c = tidyCurrent;
            Act a = digCell(c);
            if (a == Act.BUSY || a == Act.FAILED) return true;
            if (a == Act.OK) {
                bot.forgetScaffold(c[0], c[1], c[2]);
                tidiedDown++;
                AxisAlignedBB cell = AxisAlignedBB.getBoundingBox(c[0], c[1], c[2], c[0], c[1], c[2]);
                tidied = tidied == null ? cell : tidied.func_111270_a(cell); // the box around both
            } else {
                scaffoldLeft.add(c);
            }
            tidyCurrent = null;
        }
        if (tidyList.isEmpty()) {
            if (tidiedDown == 0) return false;
            if (!tidySwept) {
                // What was taken down dropped where it stood, or rolled off: pick it up again, as a player would.
                // Climbing to get at a drop would leave a new climbing block, so this walk does not.
                tidySwept = true;
                beginCollection("climbing_cleanup",
                    AxisAlignedBB.getBoundingBox(
                        tidied.minX - 3, tidied.minY - 6, tidied.minZ - 3, tidied.maxX + 4, tidied.maxY + 3, tidied.maxZ + 4),
                    20 * 60, false);
                return true;
            }
            dropsNotPickedUp = Math.max(0, tidiedDown - (Rules.fillerCarried(p) - fillerBeforeTidying));
            tidiedDown = 0;
            return false;
        }
        // The first of the highest.
        tidyCurrent = Collections.max(tidyList, Comparator.comparingInt(c -> c[1]));
        tidyList.remove(tidyCurrent);
        return true;
    }

    // ---- helpers for subclasses -----------------------------------------------------------------------------

    /**
     * Whether this block was asked for by its position (not merely lies inside an area). Such a block is dug
     * like a player digs it, contents and all: what was inside drops. Area work leaves blocks with contents
     * standing, so that clearing a box does not empty somebody's chests on the way.
     */
    protected boolean named(int x, int y, int z) {
        return false;
    }

    /** Why a block must be left alone, or null if it may be dug out. */
    protected static String untouchable(World w, int x, int y, int z, Block b) {
        if (b.getMaterial()
            .isLiquid()) return "liquid";
        if (w.getTileEntity(x, y, z) != null) return "has contents";
        if (b.getBlockHardness(w, x, y, z) < 0.0F) return "unbreakable";
        return null;
    }

    protected List<int[]> cellsToDig(int x1, int y, int z1, int x2, int z2) {
        World w = bot.player().worldObj;
        List<int[]> out = new ArrayList<>();
        for (int x = x1; x <= x2; x++) {
            for (int z = z1; z <= z2; z++) {
                if (!w.blockExists(x, y, z)) continue;
                Block b = w.getBlock(x, y, z);
                if (b.isAir(w, x, y, z) || gaveUp.contains(key(x, y, z))) continue;
                String why = untouchable(w, x, y, z, b);
                if (why != null) {
                    // Flowing liquid goes away by itself once its source or its bed is dealt with.
                    if (!why.equals("liquid") || w.getBlockMetadata(x, y, z) == 0) skip(new int[] { x, y, z }, why);
                    else gaveUp.add(key(x, y, z));
                    continue;
                }
                out.add(new int[] { x, y, z });
            }
        }
        return out;
    }

    @Override
    protected boolean reportsTerrain() {
        return true;
    }

    @Override
    protected JsonObject summary() {
        JsonObject o = Json.of(
            "removed", removed,
            "clearedInFront", Json.some(clearedInFront),
            "placed", placed,
            "alreadyMatches", Json.some(alreadyMatches),
            "remainingDrops", Json.some(remainingDrops),
            "collectionProblem", collectionProblem,
            "collectionSweeps", Json.some(collectionSweeps),
            "placedItems", Json.some(placedItems.toJson()),
            "cameOutAs", Json.some(cameOutAs),
            "cameOutAsNotListed", Json.some(cameOutAsCount - cameOutAs.size()),
            "cameOutDifferent", Json.some(cameOutCount),
            "cameOutExamples", Json.some(cameOut));
        if (!skipCounts.isEmpty()) {
            JsonObject s = new JsonObject();
            skipCounts.forEach(s::addProperty);
            Json.put(o, "skipped", s, "skippedExamples", skipExamples);
        }
        JsonArray left = new JsonArray();
        for (int[] c : scaffoldLeft) left.add(Json.put(Json.pos(c), "reason", why(c, "could not take down")));
        Json.put(o, "climbingBlocksLeftStanding", Json.some(left.size()), "climbingBlocksLeft", Json.some(left));
        if (online()) bot.terrain()
            .addTo(o, bot.player().worldObj);
        return Json.put(
            o,
            "climbingBlockDropsNotPickedUp", Json.some(dropsNotPickedUp),
            "unloaded", Json.some(unloaded.toJson()),
            "freeSlots", freeSlots());
    }
}
