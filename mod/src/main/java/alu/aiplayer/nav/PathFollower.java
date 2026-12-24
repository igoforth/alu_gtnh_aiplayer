package alu.aiplayer.nav;

import java.util.List;

import net.minecraft.block.Block;
import net.minecraft.block.BlockDoor;
import net.minecraft.block.BlockFenceGate;
import net.minecraft.block.BlockTrapDoor;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.util.MathHelper;
import net.minecraft.world.World;
import net.minecraftforge.fluids.IFluidBlock;

import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.act.Digger;
import alu.aiplayer.act.Elevators;
import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.act.Placer;
import alu.aiplayer.act.Reach;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.nav.PathSearch.Step;

/**
 * Walks a path by pressing movement keys, so the body moves under ordinary player physics. Before each step it
 * looks at the world as it is now and digs away whatever blocks the way, if allowed; when a step does not work out
 * within its time it reports BLOCKED and the navigator plans again from wherever the bot ended up.
 */
public final class PathFollower {

    public enum Status {
        MOVING,
        ARRIVED,
        /** The path no longer works; plan again. */
        BLOCKED,
        /** Planning again will not help; see failCode. */
        FAILED
    }

    /** Level steps in a line that must lie ahead before the bot runs: room to slow down again. */
    private static final int SPRINT_CLEAR_STEPS = 3;

    private final Bot bot;
    private final List<Step> steps;
    /** Where the path begins, as the step before its first. */
    private final Step start;
    private final NavWorld.BreakRule rule;
    private final boolean gentle;
    private final boolean swim;
    private final Digger digger;
    private final TerrainLog log;
    private final WalkReport report;
    /** The block being dug out of the way, as it was before digging started. */
    private TerrainLog.Cell digging;
    private int index;
    private int stepTicks;
    private int pushTicks;
    private int stepsDone;
    private int doorWait;
    private int doorTries;
    private int rideWait;

    public String failCode;
    public String failMessage;
    public String failBlock;

    /** @param steps a path that begins where the bot is now */
    public PathFollower(Bot bot, List<Step> steps, NavWorld.BreakRule rule, boolean gentle, WalkReport report,
        boolean swim, int maxDrop) {
        this.swim = swim;
        this.log = bot.terrain();
        this.report = report;
        this.gentle = gentle;
        this.bot = bot;
        this.steps = steps;
        this.start = new Step(bot.blockX(), bot.blockY(), bot.blockZ(), (byte) 0);
        this.rule = rule;
        this.digger = new Digger(bot, maxDrop);
    }

    public int stepsDone() {
        return stepsDone;
    }

    public void stop() {
        digger.abort();
    }

    /** Whether an elevator has just been asked to carry the bot: a move by the server that the walk itself caused. */
    public boolean riding() {
        return rideWait > 0;
    }

    /** The step did not work out: notes what the walk knows about it, for a failure that has to say why. */
    private Status blocked(String why, int... cell) {
        Step s = steps.get(Math.min(index, steps.size() - 1));
        World w = bot.player().worldObj;
        String block = null;
        if (cell.length == 3 && w.blockExists(cell[0], cell[1], cell[2])) {
            TerrainLog.Cell there = new TerrainLog.Cell(w, cell[0], cell[1], cell[2]);
            block = there.id + "/" + there.meta;
        }
        report.blocked(moveName(s.move), s.x, s.y, s.z, why, cell, block);
        return Status.BLOCKED;
    }

    private static String moveName(byte move) {
        return switch (move) {
            case PathSearch.TRAVERSE -> "walk";
            case PathSearch.ASCEND -> "step up";
            case PathSearch.DESCEND -> "step down";
            case PathSearch.PILLAR -> "stack a block to climb";
            case PathSearch.DIG_DOWN -> "dig down";
            case PathSearch.ELEVATOR -> "ride an elevator";
            case PathSearch.CLIMB_UP -> "climb up";
            case PathSearch.CLIMB_DOWN -> "climb down";
            case PathSearch.SWIM -> "swim";
            default -> "move";
        };
    }

    /** The step before the current one: where the bot comes from. */
    private Step previous() {
        return index == 0 ? start : steps.get(index - 1);
    }

    private void head(EntityPlayerMP p, int x, int z) {
        bot.motion.moveToward(p, x + 0.5, z + 0.5);
    }

    /** Heads for the middle of a column unless the bot is that close to it already; whether it had to. */
    private boolean centering(EntityPlayerMP p, int x, int z, double tolerance) {
        if (centered(p, x, z, tolerance)) return false;
        head(p, x, z);
        return true;
    }

    public Status tick() {
        if (index >= steps.size()) return Status.ARRIVED;
        EntityPlayerMP p = bot.player();
        Step s = steps.get(index);
        Step from = previous();

        if (digger.busy()) {
            if (p.isInWater()) bot.motion.jump = true;
            Digger.Status ds = digger.tick();
            if (ds == Digger.Status.DONE && digging != null) {
                log.dug(digging);
                digging = null;
            }
            if (ds == Digger.Status.FAILED) {
                failCode = digger.failCode;
                failMessage = digger.failMessage;
                failBlock = digger.failBlock;
                if ("no_tool".equals(failCode)) return Status.FAILED;
                TerrainLog.Cell cell = digging;
                digging = null;
                return blocked("digging it out of the way failed (" + failCode + ": " + failMessage + ")", cell.x, cell.y, cell.z);
            }
            return Status.MOVING;
        }

        if (doorWait > 0) {
            // A door was just clicked; give it a moment to swing before judging the way again.
            doorWait--;
            return Status.MOVING;
        }

        if (arrived(p, s)) {
            index++;
            stepsDone++;
            stepTicks = 0;
            pushTicks = 0;
            doorTries = 0;
            rideWait = 0;
            // Go straight on to the next step. Ending the tick here would leave the bot without input for it:
            // one tick of braking in every block, and a run that breaks off and starts again each time.
            return tick();
        }
        if (++stepTicks > limit(s)) {
            String pushing = p.isCollidedHorizontally ? ", pushing against something" : "";
            return blocked("not completed within " + limit(s) + " ticks" + pushing);
        }

        NavWorld nav = new NavWorld(p, rule, gentle, bot.scaffoldCells(), bot.shutDoors());
        if (s.move == PathSearch.ELEVATOR) return ride(p, s, from);
        int[] blocked = firstBlocked(nav, s, from);
        if (blocked != null) {
            if (blocked.length == 0) return blocked("something is in the way that digging cannot open");
            int x = blocked[0], y = blocked[1], z = blocked[2];
            if (nav.cls(x, y, z) == NavWorld.DOOR) return openDoor(p, x, y, z);
            if (nav.breakCost(x, y, z) < 0) return blocked("this walk may not or cannot dig what is in the way", blocked);
            if (s.move == PathSearch.DIG_DOWN && centering(p, from.x, from.z, 0.18)) return Status.MOVING;
            if (!Reach.canReach(p, x, y, z)) return blocked("what is in the way is out of reach to dig", blocked);
            digging = new TerrainLog.Cell(p.worldObj, x, y, z);
            digger.begin(x, y, z);
            stepTicks = 0;
            return Status.MOVING;
        }

        if (p.isInWater()) bot.motion.jump = !swim || p.posY < s.y + 0.1;
        switch (s.move) {
            case PathSearch.SWIM -> centering(p, s.x, s.z, 0.2);
            case PathSearch.CLIMB_UP -> climbUp(p, s, from);
            // Let go: the ladder lets the bot down slowly. Keep to the column without pushing into the wall,
            // which would make it climb again.
            case PathSearch.CLIMB_DOWN -> centering(p, s.x, s.z, 0.15);
            case PathSearch.ASCEND -> {
                head(p, s.x, s.z);
                if ((p.onGround || p.isInWater()) && s.y - p.posY > 0.6) bot.motion.jump = true;
            }
            case PathSearch.PILLAR -> {
                return pillar(p, s);
            }
            // The floor is gone; gravity does the rest.
            case PathSearch.DIG_DOWN -> centering(p, s.x, s.z, 0.25);
            default -> {
                head(p, s.x, s.z);
                // Pushing against something low the planner did not model (a rim, a snow drift): hop over it.
                if (!p.isCollidedHorizontally || !p.onGround) pushTicks = 0;
                else if (++pushTicks > 4) bot.motion.jump = true;
                bot.motion.sprint = pushTicks == 0 && p.onGround && straightAhead(p, SPRINT_CLEAR_STEPS);
            }
        }
        return Status.MOVING;
    }

    /**
     * Climbs into the ladder cell above: pushes toward the wall the ladder hangs on, which is what makes a player
     * climb. From the ground under a ladder that starts at head height, jumps to catch it.
     */
    private void climbUp(EntityPlayerMP p, Step s, Step from) {
        int[] wall = NavWorld.climbWall(p.worldObj, s.x, s.y, s.z);
        if (wall == null) wall = NavWorld.climbWall(p.worldObj, from.x, from.y, from.z);
        if (wall != null) {
            // Aim at the wall's middle: that keeps the bot in the column while it presses into the ladder.
            bot.motion.moveToward(p, s.x + 0.5 + wall[0] * 0.9, s.z + 0.5 + wall[1] * 0.9);
        } else {
            centering(p, s.x, s.z, 0.2);
        }
        if (p.onGround) bot.motion.jump = true;
    }

    /** Right-clicks a closed door in the way. One that stays shut after two tries is remembered as a wall. */
    private Status openDoor(EntityPlayerMP p, int x, int y, int z) {
        if (!Reach.canReach(p, x, y, z)) return blocked("a shut door in the way is out of reach", x, y, z);
        if (doorTries >= 2 || bot.clickWasRefused(x, y, z)) {
            bot.noteShutDoor(x, y, z);
            return blocked("a door in the way stays shut", x, y, z);
        }
        doorTries++;
        ContainerSession.clickEmptyHanded(bot, x, y, z);
        bot.noteOpenedDoor(x, y, z);
        doorWait = 8;
        stepTicks = 0;
        return Status.MOVING;
    }

    /** Stands in the middle of the elevator block and asks to be taken up or down. */
    private Status ride(EntityPlayerMP p, Step s, Step from) {
        if (centering(p, from.x, from.z, 0.25) || !p.onGround) return Status.MOVING;
        if (rideWait > 0) {
            // Asked already: the server either moved the bot (and this step has been arrived at) or declined.
            if (--rideWait == 0) return blocked("the elevator did not carry the bot", from.x, from.y - 1, from.z);
            return Status.MOVING;
        }
        Elevators.ride(p, from.x, from.y - 1, from.z, s.y > from.y);
        rideWait = 15;
        stepTicks = 0;
        return Status.MOVING;
    }

    private Status pillar(EntityPlayerMP p, Step s) {
        int cellY = s.y - 1; // the cell the feet are leaving, where the block goes
        if (p.onGround && centering(p, s.x, s.z, 0.2)) return Status.MOVING;
        // Already placed: just land on it.
        if (!Placer.isReplaceable(p.worldObj, s.x, cellY, s.z)) return Status.MOVING;
        if (p.onGround) {
            bot.motion.jump = true;
            return Status.MOVING;
        }
        if (p.posY > s.y + 0.02) {
            ItemFilter scaffold = Rules.scaffold(p);
            if (scaffold == null) {
                failCode = "no_material";
                failMessage = "no filler blocks left to climb with";
                return Status.FAILED;
            }
            Placer.Result r = Placer.place(bot, s.x, cellY, s.z, scaffold);
            if (r == Placer.Result.PLACED) {
                bot.noteScaffold(s.x, cellY, s.z);
                log.placed(p.worldObj, s.x, cellY, s.z);
            } else if (r != Placer.Result.IN_THE_WAY) {
                return blocked("the climbing block could not be placed", s.x, cellY, s.z);
            }
        }
        return Status.MOVING;
    }

    /**
     * The first cell that has to be opened for this step and is not. An empty array means something is in the way
     * that digging cannot fix.
     */
    private static int[] firstBlocked(NavWorld nav, Step s, Step from) {
        int[] feet = { s.x, s.y, s.z }, head = { s.x, s.y + 1, s.z }, closed = {};
        boolean open = nav.passable(s.x, s.y, s.z);
        boolean enter = open || nav.cls(s.x, s.y, s.z) == NavWorld.SLAB;
        boolean headOpen = nav.passable(s.x, s.y + 1, s.z);
        switch (s.move) {
            case PathSearch.ASCEND:
                if (!nav.passable(from.x, from.y + 2, from.z)) return new int[] { from.x, from.y + 2, from.z };
                // then as on the level
            case PathSearch.TRAVERSE:
                return !headOpen ? head : enter ? null : feet;
            case PathSearch.DESCEND:
                for (int y = from.y + 1; y > s.y; y--) {
                    if (!nav.passable(s.x, y, s.z)) return y >= from.y ? new int[] { s.x, y, s.z } : closed;
                }
                return enter ? null : closed;
            case PathSearch.PILLAR:
                return headOpen ? null : head;
            case PathSearch.DIG_DOWN:
                return open ? null : feet;
            case PathSearch.SWIM:
                return open && headOpen ? null : closed;
            case PathSearch.CLIMB_UP:
                return !headOpen ? head : open ? null : closed;
            default:
                return null;
        }
    }

    private boolean arrived(EntityPlayerMP p, Step s) {
        if (MathHelper.floor_double(p.posX) != s.x || MathHelper.floor_double(p.posZ) != s.z) return false;
        if (!(p.onGround || p.isInWater())) {
            // Holding on to a ladder: there once the feet are in the step's cell.
            return p.isOnLadder() && MathHelper.floor_double(p.posY + 0.01) == s.y && index + 1 < steps.size();
        }
        if (Math.abs(p.posY - s.y) > (swim && p.isInWater() ? 0.25 : 0.75)) return false;
        return !needsCentering() || centered(p, s.x, s.z, 0.3);
    }

    /**
     * Whether the way goes on level and in one line for this many steps past the current one, so that running
     * cannot carry the bot past a turn, a drop, a jump or the end of the path.
     */
    private boolean straightAhead(EntityPlayerMP p, int more) {
        if (!bot.manager()
            .config().sprint || index + more >= steps.size()) return false;
        Step s = steps.get(index);
        if (s.move != PathSearch.TRAVERSE) return false;
        Step from = previous();
        int dx = s.x - from.x, dz = s.z - from.z;
        if (s.y != from.y || !plainGround(p, s)) return false;
        from = s;
        for (int i = 1; i <= more; i++) {
            Step next = steps.get(index + i);
            if (next.move != PathSearch.TRAVERSE || next.y != s.y || next.x - from.x != dx || next.z - from.z != dz
                || !plainGround(p, next)) return false;
            from = next;
        }
        return true;
    }

    /**
     * Whether a step's cell is plain walking: the planner also walks level through water, ladder cells and doors,
     * where a running body would splash in, catch on the ladder or hit the door before it opens.
     */
    private static boolean plainGround(EntityPlayerMP p, Step c) {
        World w = p.worldObj;
        for (int y = c.y; y <= c.y + 1; y++) {
            Block b = w.getBlock(c.x, y, c.z);
            if (b.getMaterial()
                .isLiquid() || b instanceof IFluidBlock
                || b instanceof BlockDoor
                || b instanceof BlockFenceGate
                || b instanceof BlockTrapDoor) return false;
            try {
                if (b.isLadder(w, c.x, y, c.z, p)) return false;
            } catch (Throwable t) {
                return false;
            }
        }
        return true;
    }

    /** Whether the bot should settle in the middle of this step's cell before going on. */
    private boolean needsCentering() {
        if (index + 1 >= steps.size()) return true;
        Step s = steps.get(index);
        Step next = steps.get(index + 1);
        if (next.move == PathSearch.PILLAR || next.move == PathSearch.DIG_DOWN) return true;
        if (s.move == PathSearch.PILLAR || s.move == PathSearch.DIG_DOWN) return false;
        if (s.move == PathSearch.CLIMB_UP || s.move == PathSearch.CLIMB_DOWN
            || next.move == PathSearch.CLIMB_UP
            || next.move == PathSearch.CLIMB_DOWN) return false;
        Step from = previous();
        // Keep walking through cells that lie on a straight line.
        return next.x - s.x != s.x - from.x || next.z - s.z != s.z - from.z;
    }

    private static boolean centered(EntityPlayerMP p, int x, int z, double tolerance) {
        double dx = p.posX - (x + 0.5), dz = p.posZ - (z + 0.5);
        return dx * dx + dz * dz <= tolerance * tolerance;
    }

    private static int limit(Step s) {
        return s.move == PathSearch.DESCEND ? 80 : s.move == PathSearch.PILLAR ? 70 : 50;
    }
}
