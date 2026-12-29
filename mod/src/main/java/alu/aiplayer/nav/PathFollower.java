package alu.aiplayer.nav;

import java.util.List;
import java.util.Locale;

import net.minecraft.block.Block;
import net.minecraft.block.BlockDoor;
import net.minecraft.block.BlockFenceGate;
import net.minecraft.block.BlockTrapDoor;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.util.AxisAlignedBB;
import net.minecraft.util.MathHelper;
import net.minecraft.world.World;
import net.minecraftforge.fluids.IFluidBlock;

import alu.aiplayer.AiPlayerMod;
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
 * <p>
 * A path is a chain of cells in the four directions, so a way across open ground comes as a staircase. On level
 * ground the follower does not walk it cell by cell: it looks along the path for the furthest step it can walk to in
 * a straight line over floor, and goes there, running when that is far enough off.
 * <p>
 * Steps of flight start the flight of creative mode as two taps of jump do and steer it with jump and sneak, aiming
 * at the furthest step of the flight that lies in a straight open line; the flight is ended before any other kind
 * of step and at the end of the way.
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

    /** How far above a ladder cell's floor level the feet may be when the bot pushes off the ladder sideways. */
    private static final double LADDER_LEAVE_HEIGHT = 0.2;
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
    /** The step last looked from for a straight way on foot (-1 before any), and how long ago. */
    private int walkLookedFrom = -1;
    private int walkLooked;
    /** Ticks the step in hand is given beyond its own limit, for the length of a straight way to it. */
    private int longWayTicks;
    /** Whether the step in hand was chosen as the end of a straight way over floor. */
    private boolean straightWay;
    /** The step of a flight being flown to (-1 before any), and what was so when it was chosen. */
    private int flyAim = -1;
    private int flyLooked;
    private boolean flyThrough;
    private double flyFromY, flyFromAcross;
    /** Where a jump across a gap has got to: lining up, running at the edge, in the air. */
    private int leapStage;
    private int leapAirTicks;
    /** How the jump across in hand is made, settled when it starts. */
    private Leaps.Jump leapJump;
    /** The jump the step before was, when it was one, and its line: what a jump made on from it starts with. */
    /** How high the floor the jump in hand lands on is, and the ground it is run at over, as it was worked out. */
    private double leapRise;
    private Leaps.Ground leapGround;
    private Leaps.Jump landedJump;
    private Leaps.Offset landedLine;
    /** How the jump in hand left the floor, in words, for a miss to tell and for the jump log. */
    private String leapTookOff;
    /** Whether the jump in hand was gone into from a run, without lining up first. */
    private boolean leapFromRun;
    /** A jump across a gap that did not make it: the cell it left and the cell it was for; null when none. */
    public int[] missedLeap;
    /** Set with -Daiplayer.dev.logJumps=true: every jump across a gap is written to the server log as it ends. */
    private static final boolean LOG_JUMPS = Boolean.getBoolean("aiplayer.dev.logJumps");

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
            case PathSearch.FLY -> "fly";
            case PathSearch.LEAP, PathSearch.LEAP_ON -> "jump across";
            default -> "move";
        };
    }

    /** The step before the current one: where the bot comes from. */
    private Step previous() {
        return index == 0 ? start : steps.get(index - 1);
    }

    /** The world as it is now, by the rules of this walk. */
    private NavWorld look(EntityPlayerMP p) {
        return new NavWorld(p, rule, gentle, bot.scaffoldCells(), bot.shutDoors());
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

        if (straighten(p, s)) return tick();
        NavWorld nav = look(p);
        if (arrived(nav, p, s)) {
            index++;
            stepsDone++;
            stepTicks = 0;
            pushTicks = 0;
            doorTries = 0;
            rideWait = 0;
            if (leapTookOff != null) logJump(p, s, "landed");
            // What a jump made on from this one starts with.
            landedJump = PathSearch.leaps(s.move) ? leapJump : null;
            landedLine = landedJump == null ? null : Leaps.offset(s.x - from.x, s.z - from.z);
            leapStage = 0;
            leapAirTicks = 0;
            leapTookOff = null;
            leapFromRun = false;
            leapJump = null;
            longWayTicks = 0;
            straightWay = false;
            // Go straight on to the next step. Ending the tick here would leave the bot without input for it:
            // one tick of braking in every block, and a run that breaks off and starts again each time.
            return tick();
        }
        int limit = limit(s) + longWayTicks;
        if (++stepTicks > limit) {
            String pushing = p.isCollidedHorizontally ? ", pushing against something" : "";
            return blocked("not completed within " + limit + " ticks" + pushing);
        }

        if (settling(p, s)) return Status.MOVING;
        if (s.move == PathSearch.FLY) return fly(p);
        // Walking is done on the ground: let go of the flight and come down the little that is left.
        if (p.capabilities.isFlying) bot.fly(false);
        if (s.move == PathSearch.ELEVATOR) return ride(p, s, from);
        if (PathSearch.leaps(s.move)) return leap(nav, p, s, from);
        int[] blocked = firstBlocked(nav, s, from, swim);
        if (blocked != null) {
            if (blocked.length == 0) return blocked("something is in the way that digging cannot open");
            int x = blocked[0], y = blocked[1], z = blocked[2];
            if (nav.cls(x, y, z) == NavWorld.DOOR) return openDoor(p, x, y, z);
            if (s.move == PathSearch.TRAVERSE && nav.plateOpensIronDoor(from.x, from.y, from.z, x, z)) {
                if (stepTicks <= 12) {
                    if (!centering(p, from.x, from.z, 0.12)) head(p, s.x, s.z);
                    return Status.MOVING;
                }
                bot.shutDoors().add(NavWorld.key(x, from.y, z));
                return blocked("the pressure plate did not open the iron door", new int[] { x, from.y, z });
            }
            if (nav.breakCost(x, y, z) < 0) return blocked("this walk may not or cannot dig what is in the way", blocked);
            if (s.move == PathSearch.DIG_DOWN && centering(p, from.x, from.z, 0.18)) return Status.MOVING;
            if (!Reach.canReach(p, x, y, z)) return blocked("what is in the way is out of reach to dig", blocked);
            digging = new TerrainLog.Cell(p.worldObj, x, y, z);
            digger.begin(x, y, z);
            stepTicks = 0;
            return Status.MOVING;
        }

        // Leaving a ladder sideways on the way down. A ladder cell counts as reached as soon as the feet are in it,
        // near its top, where the body still stands a block higher than the cells this step was planned through;
        // pushing against whatever is beside that block makes a player on a ladder climb, back up to where it came
        // from. So slide on until the body is down in the cell, and only then push off.
        if (from.move == PathSearch.CLIMB_DOWN
            && s.move != PathSearch.CLIMB_UP
            && s.move != PathSearch.CLIMB_DOWN
            && p.isOnLadder()
            && p.posY > from.y + LADDER_LEAVE_HEIGHT) {
            centering(p, from.x, from.z, 0.15);
            return Status.MOVING;
        }
        if (p.isInWater()) {
            bot.motion.jump = !swim || p.posY < s.y + 0.1;
            bot.motion.sink = !bot.motion.jump;
        }
        switch (s.move) {
            case PathSearch.SWIM -> centering(p, s.x, s.z, 0.2);
            case PathSearch.CLIMB_UP -> climbUp(p, s, from);
            // Let go: the ladder lets the bot down slowly. Keep to the column without pushing into the wall,
            // which would make it climb again.
            case PathSearch.CLIMB_DOWN -> centering(p, s.x, s.z, 0.15);
            case PathSearch.ASCEND -> {
                boolean aligning = steerThrough(nav, p, s, from);
                double entryY = nav.standEntryY(s.x, s.y, s.z);
                if (!aligning && (p.onGround || p.isInWater()) && entryY - p.posY > 0.501) bot.motion.jump = true;
            }
            case PathSearch.PILLAR -> {
                return pillar(p, s);
            }
            // The floor is gone; gravity does the rest.
            case PathSearch.DIG_DOWN -> centering(p, s.x, s.z, 0.25);
            default -> {
                boolean aligning = steerThrough(nav, p, s, from);
                double entryY = nav.standEntryY(s.x, s.y, s.z);
                if (!aligning && (p.onGround || p.isInWater()) && entryY - p.posY > 0.501) {
                    bot.motion.jump = true;
                    pushTicks = 0;
                } else if (!p.isCollidedHorizontally || !p.onGround) {
                    pushTicks = 0;
                } else if (++pushTicks > 4 && canHop(nav, p, s, from)) {
                    bot.motion.jump = true;
                }
                bot.motion.sprint = pushTicks == 0 && p.onGround
                    && (straightAhead(nav, p, SPRINT_CLEAR_STEPS) || (straightWay && sprintRoom(p, s)) || runsUpToJump(nav, p, s));
            }
        }
        return Status.MOVING;
    }

    /**
     * Steers into a cardinal step along its clear lane when flanking walls or an open door narrow the opening. Returns
     * true while holding back at the threshold to line up before entering; false once aligned and heading through.
     */
    private boolean steerThrough(NavWorld nav, EntityPlayerMP p, Step s, Step from) {
        if (straightWay) {
            head(p, s.x, s.z);
            return false;
        }
        double[] lane = nav.doorwayLane(from.x, from.y, from.z, s.x, s.y, s.z, p.boundingBox.minY, p.width / 2.0);
        if (lane == null) {
            head(p, s.x, s.z);
            return false;
        }
        int dx = s.x - from.x, dz = s.z - from.z;
        double min = lane[0], max = lane[1], aim = lane[2];
        double margin = Math.min(0.02, Math.max(0.0, (max - min) * 0.25));
        double along = dx != 0 ? (p.posX - (from.x + 0.5)) * dx : (p.posZ - (from.z + 0.5)) * dz;
        double lat = dx != 0 ? p.posZ : p.posX;
        double nextLat = lat + (dx != 0 ? p.motionZ : p.motionX);
        boolean outside = lat < min + margin || lat > max - margin
            || nextLat < min + margin * 0.5
            || nextLat > max - margin * 0.5;
        if (stepTicks <= 15 && along < 0.35 && min < max && outside) {
            if (dx != 0) bot.motion.moveToward(p, from.x + 0.5 + dx * 0.15, aim);
            else bot.motion.moveToward(p, aim, from.z + 0.5 + dz * 0.15);
            return true;
        }
        if (dx != 0) bot.motion.moveToward(p, s.x + 0.5, aim);
        else bot.motion.moveToward(p, aim, s.z + 0.5);
        return false;
    }

    /** Whether there is room above the head here and toward {@code s} to hop without hitting a ceiling or lintel. */
    private boolean canHop(NavWorld nav, EntityPlayerMP p, Step s, Step from) {
        if (!straightWay && s.y >= from.y && !nav.passable(s.x, s.y + 2, s.z)) return false;
        AxisAlignedBB b = p.boundingBox;
        AxisAlignedBB overhead = AxisAlignedBB.getBoundingBox(b.minX, b.maxY, b.minZ, b.maxX, b.maxY + 0.45, b.maxZ);
        if (!Bot.collidingBlocks(p, overhead).isEmpty()) return false;
        double dx = s.x + 0.5 - p.posX, dz = s.z + 0.5 - p.posZ;
        double len = Math.hypot(dx, dz);
        if (len < 1.0e-4) return true;
        double sx = dx / len * 0.35, sz = dz / len * 0.35;
        return Bot.collidingBlocks(p, overhead.getOffsetBoundingBox(sx, 0.0, sz)).isEmpty();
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

    /**
     * Speed along the line of a jump from which a body counts as already coming at it. Read between ticks, after
     * the floor has taken its share: a walk leaves 0.12 of its 0.22 blocks a tick, a run 0.15 of its 0.28.
     */
    private static final double LEAP_RUNNING = 0.1;

    /**
     * Jumps across a gap, as a player does: stands on the line of the jump and still (further back along it when the
     * jump needs a run), goes at the edge, at a walk or a run as {@link Leaps} worked out for this jump, jumps on the
     * last tick it still stands on the floor it leaves, and in the air holds forward only for as long as its speed
     * would not carry it past the middle of the floor it lands on. That floor may lie at an angle, higher or lower.
     * A jump that comes down anywhere else is told to the navigator, with how it left the floor and where it came down.
     */
    private String tookOff(EntityPlayerMP p, double along, double aside, double speed, double ux, double uz) {
        return String.format(
            Locale.ROOT,
            "left the floor %.2f along and %.2f beside the line of the jump, at %.3f a tick along it and %.3f across, %s, %s, after %d ticks of the step",
            along,
            aside,
            speed,
            Math.abs(p.motionX * uz - p.motionZ * ux),
            p.isSprinting() ? "running" : "walking",
            leapJump != null && leapJump.chained ? (leapJump.hop ? "on from the jump before, the moment it was down" : "on from the jump before, running on to the edge")
                : leapFromRun ? "without stopping to line up" : "after lining up and standing still",
            stepTicks);
    }

    private Status leap(NavWorld nav, EntityPlayerMP p, Step s, Step from) {
        int ox = s.x - from.x, oz = s.z - from.z;
        Leaps.Offset o = Leaps.offset(ox, oz);
        if (o == null) return blocked("the jump across is not one the body makes");
        double length = o.length, ux = ox / length, uz = oz / length;
        double pace = bot.motion.pace(p);
        // How the jump is made is settled once, before it starts: what changes on the way (food spent by the jump
        // itself) does not unmake a jump that is under way.
        double rx = p.posX - (from.x + 0.5), rz = p.posZ - (from.z + 0.5);
        double along = rx * ux + rz * uz;
        double speed = p.motionX * ux + p.motionZ * uz;
        // Across the line, to its left, and how fast the body goes that way.
        double across = -rx * uz + rz * ux, drift = -p.motionX * uz + p.motionZ * ux;
        double aside = Math.abs(across);
        if (leapJump == null) {
            double rise = s.y + nav.floorHeightFrom(s.x, s.y, s.z, ux, uz) - from.y;
            Leaps.Ground ground = nav.ground(from.x, from.y, from.z, o);
            leapRise = rise;
            leapGround = ground;
            // On from the jump before, when going on from where the body is down and how it moves now lands as
            // that was worked out to. Otherwise this is a jump of its own, if one reaches.
            if (s.move == PathSearch.LEAP_ON && landedJump != null && p.onGround && bot.motion.canSprint(p)) {
                Leaps.Jump on = Leaps.chain(o, rise, pace, ground, landedJump, landedLine);
                if (on != null && Leaps.carries(o, rise, pace, ground, on, along, across, speed, drift) >= 0) leapJump = on;
            }
            if (leapJump == null) leapJump = Leaps.jump(o, rise, bot.motion.canSprint(p), pace, ground);
        }
        Leaps.Jump jump = leapJump;
        if (jump == null) {
            return blocked("the jump across cannot be made as things are now (no run, or less floor to run on)");
        }
        boolean run = jump.run;
        double last = jump.last;
        if (leapStage == 0 && jump.chained) {
            leapFromRun = true;
            if (!jump.hop) {
                leapStage = 1;
            } else {
                head(p, s.x, s.z);
                bot.motion.sprint = true;
                bot.motion.jump = true;
                leapStage = 2;
                leapAirTicks = 0;
                leapTookOff = tookOff(p, along, aside, speed, ux, uz);
                return Status.MOVING;
            }
        }
        // Coming at the gap already, on its line and at speed: that is the run. Stopping to line up is for a body
        // that comes from the side or stands, and for a jump that has to start further back.
        // Whether going straight on lands is worked out from where the body is and how fast it goes, over the
        // same ground the jump was worked out over.
        // It may come at the line from beside it and across it: it turns toward the floor it jumps for as it goes.
        if (leapStage == 0 && !jump.chained && p.onGround && speed * speed + drift * drift >= LEAP_RUNNING * LEAP_RUNNING
            && Leaps.carries(o, leapRise, pace, leapGround, jump, along, across, speed, drift) >= 0) {
            leapStage = 1;
            leapFromRun = true;
        }
        if (leapStage == 0) {
            // The start is on the line of the jump, which is not the middle of a cell when the line is slanted.
            double fx = from.x + 0.5 - jump.back * ux, fz = from.z + 0.5 - jump.back * uz;
            double dx = p.posX - fx, dz = p.posZ - fz;
            if (!p.onGround || dx * dx + dz * dz > 0.1 * 0.1) {
                bot.motion.moveToward(p, fx, fz);
                return Status.MOVING;
            }
            // Still, and facing the way it goes, before the run starts.
            bot.motion.lookAt(p, s.x + 0.5, p.posY + p.getEyeHeight(), s.z + 0.5);
            if (p.motionX * p.motionX + p.motionZ * p.motionZ > 0.03 * 0.03) return Status.MOVING;
            leapStage = 1;
            stepTicks = 0;
        }
        if (leapStage == 1) {
            head(p, s.x, s.z);
            bot.motion.sprint = run;
            // The last tick on the floor: the next step would carry the body off it, or off whatever it stands on.
            // A step down within half a block is still floor to go on over.
            if (p.onGround && (along + Leaps.nextStep(speed, run, pace) > last || bot.motion.leavesFloor(p, ux, uz, Leaps.nextStep(speed, run, pace), 0.6))) {
                bot.motion.jump = true;
                leapStage = 2;
                leapAirTicks = 0;
                leapTookOff = tookOff(p, along, aside, speed, ux, uz);
            }
            return Status.MOVING;
        }
        if (p.onGround || p.isInWater()) {
            // Still on the floor it left: the jump has not happened yet (something overhead, a tick late).
            if (p.onGround && along < last + 0.1 && p.posY > from.y - 0.75) {
                head(p, s.x, s.z);
                bot.motion.sprint = run;
                bot.motion.jump = true;
                return Status.MOVING;
            }
            // Down on the lip of the floor it jumped for, short of that cell: the jump is made, walk on to the middle.
            if (p.onGround && Math.abs(p.posY - s.y) <= 0.75
                && Math.abs(p.posX - (s.x + 0.5)) < 0.8
                && Math.abs(p.posZ - (s.z + 0.5)) < 0.8) {
                head(p, s.x, s.z);
                return Status.MOVING;
            }
            missedLeap = new int[] { from.x, from.y, from.z, s.x, s.y, s.z };
            String how = String.format(
                Locale.ROOT,
                "came down at (%.2f, %.2f, %.2f)%s",
                p.posX,
                p.posY,
                p.posZ,
                leapTookOff == null ? "" : "; it " + leapTookOff);
            logJump(p, s, "missed");
            return blocked("the jump across did not reach the other side: " + how);
        }
        // With the keys let go a body in the air goes its speed in the next tick and 0.91 of the last in each after:
        // how far that still takes it in the ticks left of the jump.
        double glide = (1 - Math.pow(0.91, Math.max(0, jump.airTicks - ++leapAirTicks))) / 0.09;
        // A jump the next is made on from keeps forward held all the way, as that one was worked out.
        boolean goesOn = index + 1 < steps.size() && steps.get(index + 1).move == PathSearch.LEAP_ON;
        if (goesOn || along + speed * glide < length) {
            head(p, s.x, s.z);
            bot.motion.sprint = run;
        }
        return Status.MOVING;
    }

    private void logJump(EntityPlayerMP p, Step s, String outcome) {
        if (!LOG_JUMPS) return;
        Leaps.Jump j = leapJump;
        AiPlayerMod.LOG.info(
            String.format(
                Locale.ROOT,
                "jump %s to (%d,%d,%d): %s; planned %s, %d back, %.2f to spare, %d ticks in the air; %s at (%.2f, %.2f, %.2f) after %d ticks in the air",
                p.getCommandSenderName(),
                s.x,
                s.y,
                s.z,
                leapTookOff,
                j == null ? "nothing" : j.chained ? "to go on from the jump before" : j.run ? "a run" : "a walk",
                j == null ? 0 : j.back,
                j == null ? 0 : j.spare,
                j == null ? 0 : j.airTicks,
                outcome,
                p.posX,
                p.posY,
                p.posZ,
                leapAirTicks));
    }

    /**
     * Whether the body, close to the middle of the cell its walk ends in, is let roll to a stop there: pushing on
     * until the middle would carry it past by as much as its speed.
     */
    private boolean settling(EntityPlayerMP p, Step s) {
        if (index + 1 < steps.size() || !p.onGround || Math.abs(p.posY - s.y) > 0.75) return false;
        double dx = p.posX - (s.x + 0.5), dz = p.posZ - (s.z + 0.5);
        double dist = Math.sqrt(dx * dx + dz * dz);
        double speed = Math.sqrt(p.motionX * p.motionX + p.motionZ * p.motionZ);
        // With the keys let go, a body on plain ground still goes about 1.2 times what it went in the last tick.
        return dist <= 0.3 && dist <= 1.2 * speed + 0.1;
    }

    /** How many steps of the path past the one in hand are looked at for a straight way on foot, and how often. */
    private static final int WALK_LOOK_AHEAD = 12;
    private static final int WALK_LOOK_EVERY = 4;
    /** Half the body's width, and a little: what has to be open beside the line walked. */
    private static final double WALK_ROOM_BESIDE = 0.35;
    /** A straight way is run along until this close to its end, and walked from there. */
    private static final double WALK_RUN_UNTIL = 2.0;
    /** Ticks a block of a straight way is given at a walk, with some to spare. */
    private static final int WALK_TICKS_PER_BLOCK = 6;

    /**
     * On level ground, makes the furthest step of the path that can be walked to in a straight line the step in
     * hand, passing over the ones between. Only along a stretch of plain walking at one height, and only where there is
     * floor under the line, with no lava or fire by it, and every cell the body's width touches is open: so it
     * never cuts across a drop, water, a door or a corner of a wall, and may run along the edge of one. Returns whether the step in hand changed.
     */
    private boolean straighten(EntityPlayerMP p, Step s) {
        if (s.move != PathSearch.TRAVERSE || !p.onGround || p.isInWater() || Math.abs(p.posY - s.y) > 0.1) return false;
        if (walkLookedFrom == index && ++walkLooked < WALK_LOOK_EVERY) return false;
        walkLookedFrom = index;
        walkLooked = 0;
        if (previous().y != s.y || !plainGround(p, s)) return false;
        int last = index;
        while (last + 1 < steps.size() && last < index + WALK_LOOK_AHEAD) {
            Step next = steps.get(last + 1);
            if (next.move != PathSearch.TRAVERSE || next.y != s.y || !plainGround(p, next)) break;
            last++;
        }
        if (last == index) return false;
        NavWorld nav = look(p);
        for (int j = last; j > index; j--) {
            Step to = steps.get(j);
            if (!floorAllTheWay(nav, p, to)) continue;
            stepsDone += j - index;
            index = j;
            walkLookedFrom = j;
            stepTicks = 0;
            pushTicks = 0;
            straightWay = true;
            longWayTicks = (int) (across(p, to) * WALK_TICKS_PER_BLOCK);
            return true;
        }
        return false;
    }

    /**
     * Whether the body can walk in a straight line from where it stands to the middle of the step's cell: floor
     * under the line it walks, with no lava or fire by it, and every cell its width touches on the way open. Floor
     * under its middle is enough, as it is for a player: how near an edge the line runs does not count.
     */
    private static boolean floorAllTheWay(NavWorld nav, EntityPlayerMP p, Step s) {
        double dx = s.x + 0.5 - p.posX, dz = s.z + 0.5 - p.posZ;
        int n = Math.max(1, (int) Math.ceil(Math.sqrt(dx * dx + dz * dz) * 10));
        for (int i = 0; i <= n; i++) {
            double x = p.posX + dx * i / n, z = p.posZ + dz * i / n;
            int mx = MathHelper.floor_double(x), mz = MathHelper.floor_double(z);
            if (nav.cls(mx, s.y - 1, mz) != NavWorld.SOLID || nav.nearHazard(mx, s.y, mz)) return false;
            if (!open(nav, x, z, WALK_ROOM_BESIDE, s.y, s.y + 1)) return false;
        }
        return true;
    }

    /** Whether every cell that comes this near to a point across is open, from one height to another. */
    private static boolean open(NavWorld nav, double x, double z, double beside, int y0, int y1) {
        int x0 = MathHelper.floor_double(x - beside), x1 = MathHelper.floor_double(x + beside);
        int z0 = MathHelper.floor_double(z - beside), z1 = MathHelper.floor_double(z + beside);
        for (int cx = x0; cx <= x1; cx++) {
            for (int cz = z0; cz <= z1; cz++) {
                for (int cy = y0; cy <= y1; cy++) if (nav.cls(cx, cy, cz) != NavWorld.OPEN) return false;
            }
        }
        return true;
    }

    /** Whether to run on along a straight way: its end is still far off, or it ends at a gap to run and jump. */
    private boolean sprintRoom(EntityPlayerMP p, Step s) {
        if (!bot.manager()
            .config().sprint) return false;
        if (across(p, s) > WALK_RUN_UNTIL) return true;
        if (index + 1 >= steps.size()) return false;
        Step next = steps.get(index + 1);
        if (next.move != PathSearch.LEAP) return false;
        Leaps.Offset o = Leaps.offset(next.x - s.x, next.z - s.z);
        Leaps.Jump jump = o == null ? null : Leaps.jump(o, next.y - s.y, true, 0, 1);
        // Run on into a jump that is itself made at a run from where the body comes off this way.
        return jump != null && jump.run;
    }

    /** Whether the flight ends in this step's cell: no step of flight follows it. */
    private boolean landing() {
        return index + 1 >= steps.size() || steps.get(index + 1).move != PathSearch.FLY;
    }

    /** The last step of the flight the current step belongs to: where it lands. */
    private int lastOfFlight() {
        int last = index;
        while (last + 1 < steps.size() && steps.get(last + 1).move == PathSearch.FLY) last++;
        return last;
    }

    /**
     * Flies toward the step's cell. Off the ground first, as the first of a player's two taps of jump takes it, then
     * the flight is started.
     * <p>
     * It does not fly from cell to cell: every few ticks it looks along the flight for the furthest step it can
     * reach in a straight line with room around the body, and makes that the step in hand. Height follows the line
     * from where that step was chosen to its cell, going by where the present upward speed will leave the body once
     * it has glided out. Toward a step it has to stop or turn at it lets the speed fall with the distance left,
     * since a flying body glides on for about ten times its speed. Over the cell the flight ends in, and slow, it
     * sinks until it stands, which ends the flight.
     */
    private Status fly(EntityPlayerMP p) {
        Step s = steps.get(index);
        boolean lands = landing();
        if (!p.capabilities.isFlying) {
            // Down already, beside the middle of the cell the flight ends in: the rest is a step on foot.
            if (lands && p.onGround && MathHelper.floor_double(p.posX) == s.x && MathHelper.floor_double(p.posZ) == s.z) {
                head(p, s.x, s.z);
                return Status.MOVING;
            }
            if (!p.capabilities.allowFlying) return blocked("the bot may no longer fly");
            if (p.onGround) {
                bot.motion.jump = true;
                return Status.MOVING;
            }
            bot.fly(true);
        }
        if (flyAim != index || ++flyLooked >= FLY_LOOK_EVERY) {
            flyLooked = 0;
            int last = lastOfFlight();
            int furthest = Math.min(last, index + FLY_LOOK_AHEAD);
            int aim = index;
            NavWorld nav = look(p);
            for (int j = furthest; j > index; j--) {
                if (clearFlight(nav, p, steps.get(j))) {
                    aim = j;
                    break;
                }
            }
            // Past the step aimed at the way goes on in sight only when the look-ahead, not a wall, ended the look.
            flyThrough = aim == furthest && aim < last;
            if (aim != flyAim) {
                stepsDone += aim - index;
                index = aim;
                flyAim = aim;
                stepTicks = 0;
                s = steps.get(index);
                lands = landing();
                flyFromY = p.posY;
                flyFromAcross = across(p, s);
            }
        }
        double across = across(p, s);
        double toY = s.y + FLY_HEIGHT_IN_CELL;
        double lineY = flyFromAcross < 0.5 ? toY : toY + (flyFromY - toY) * Math.min(1.0, across / flyFromAcross);
        double settles = p.posY + p.motionY * FLY_GLIDE;
        double speed = Math.sqrt(p.motionX * p.motionX + p.motionZ * p.motionZ);
        boolean over = across <= 0.3;
        if (lands && over) {
            if (speed < FLY_SLOWEST) bot.motion.sneak = true;
            return Status.MOVING;
        }
        if (settles < lineY - FLY_HEIGHT_SLACK) bot.motion.jump = true;
        else if (settles > lineY + FLY_HEIGHT_SLACK) bot.motion.sneak = true;
        // Far off the line in height, the body waits where it is across until it is back on it.
        if (over || Math.abs(p.posY - lineY) > 1.0) return Status.MOVING;
        double toward = (p.motionX * (s.x + 0.5 - p.posX) + p.motionZ * (s.z + 0.5 - p.posZ)) / across;
        double fastest = flyThrough ? Double.MAX_VALUE : Math.max(FLY_SLOWEST, across * FLY_SLOWING);
        if (toward < fastest) head(p, s.x, s.z);
        return Status.MOVING;
    }

    private static double across(EntityPlayerMP p, Step s) {
        double dx = s.x + 0.5 - p.posX, dz = s.z + 0.5 - p.posZ;
        return Math.sqrt(dx * dx + dz * dz);
    }

    /**
     * Whether the body can fly in a straight line from where it is into the step's cell: at every half block of the
     * way, the cells its box would be in, with a margin beside and above it, are open.
     */
    private static boolean clearFlight(NavWorld nav, EntityPlayerMP p, Step s) {
        double dx = s.x + 0.5 - p.posX, dy = s.y + FLY_HEIGHT_IN_CELL - p.posY, dz = s.z + 0.5 - p.posZ;
        int n = Math.max(1, (int) Math.ceil(Math.sqrt(dx * dx + dy * dy + dz * dz) * 2));
        for (int i = 1; i <= n; i++) {
            double x = p.posX + dx * i / n, y = p.posY + dy * i / n, z = p.posZ + dz * i / n;
            int y0 = MathHelper.floor_double(y + 0.05), y1 = MathHelper.floor_double(y + FLY_ROOM_ABOVE);
            if (!open(nav, x, z, FLY_ROOM_BESIDE, y0, y1)) return false;
        }
        return true;
    }

    /** How many times its present upward speed a flying body still rises once the keys are let go (it keeps 0.6 a tick). */
    private static final double FLY_GLIDE = 2.5;
    /** How many steps of the flight past the one in hand are looked at for a straight way, and how often in ticks. */
    private static final int FLY_LOOK_AHEAD = 6;
    private static final int FLY_LOOK_EVERY = 4;
    /** Where in a cell's height the feet are flown to, and how far from the line they may settle before a key is pressed. */
    private static final double FLY_HEIGHT_IN_CELL = 0.5;
    private static final double FLY_HEIGHT_SLACK = 0.25;
    /** Half the body's width with a margin, and its height with one: the room a straight way needs. */
    private static final double FLY_ROOM_BESIDE = 0.45;
    private static final double FLY_ROOM_ABOVE = 2.1;
    /** Speed across allowed per block still to go toward a step to stop or turn at, and the least it is let fall to. */
    private static final double FLY_SLOWING = 0.12;
    private static final double FLY_SLOWEST = 0.12;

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
    static int[] firstBlocked(NavWorld nav, Step s, Step from, boolean swim) {
        int[] feet = { s.x, s.y, s.z }, head = { s.x, s.y + 1, s.z }, closed = {};
        boolean open = nav.passable(s.x, s.y, s.z);
        NavWorld.StepSupport toLow = nav.lowStep(s.x, s.y, s.z);
        NavWorld.StepSupport fromLow = nav.lowStep(from.x, from.y, from.z);
        boolean fromElevated = nav.cls(from.x, from.y, from.z) == NavWorld.SLAB || fromLow != null;
        boolean toElevated = nav.cls(s.x, s.y, s.z) == NavWorld.SLAB || toLow != null;
        double fromY = nav.standSurfaceY(from.x, from.y, from.z);
        if (Double.isNaN(fromY)) fromY = from.y;
        double toEntryY = nav.standEntryY(s.x, s.y, s.z);
        boolean laneSqueeze = !open && !toElevated
            && nav.cardinalLaneClear(from.x, from.z, s.x, s.z, Math.max(fromY, toEntryY) + 0.02, Math.max(fromY, toEntryY) + 1.80, swim);
        boolean enter = open || toElevated || laneSqueeze;
        boolean headOpen = nav.headClear(s.x, s.y + 1, s.z, toEntryY + 1.82, swim)
            || nav.cardinalLaneClear(from.x, from.z, s.x, s.z, Math.max(fromY, toEntryY) + 0.02, Math.max(fromY, toEntryY) + 1.80, swim);
        switch (s.move) {
            case PathSearch.ASCEND: {
                double rise = toEntryY - fromY;
                if (rise > 0.501 && !nav.headClear(from.x, from.y + 1, from.z, from.y + 2.0, swim)) {
                    return new int[] { from.x, from.y + 1, from.z };
                }
                if (!nav.headClear(from.x, from.y + 2, from.z, toEntryY + 1.82, swim)) {
                    return new int[] { from.x, from.y + 2, from.z };
                }
                if (toEntryY + 1.82 > from.y + 3.0 && !nav.headClear(from.x, from.y + 3, from.z, toEntryY + 1.82, swim)) {
                    return new int[] { from.x, from.y + 3, from.z };
                }
                if (toElevated && !nav.headClear(s.x, s.y + 2, s.z, toEntryY + 1.82, swim)) {
                    return new int[] { s.x, s.y + 2, s.z };
                }
                return !headOpen ? head : enter ? null : feet;
            }
            case PathSearch.TRAVERSE: {
                double rise = toEntryY - fromY;
                if (toElevated && rise > 0.02) {
                    if (rise > 0.501 && !nav.headClear(from.x, from.y + 1, from.z, from.y + 2.0, swim)) {
                        return new int[] { from.x, from.y + 1, from.z };
                    }
                    if (!nav.headClear(from.x, from.y + 2, from.z, toEntryY + 1.82, swim)) {
                        return new int[] { from.x, from.y + 2, from.z };
                    }
                }
                if (toElevated && !nav.headClear(s.x, s.y + 2, s.z, toEntryY + 1.82, swim)) {
                    return new int[] { s.x, s.y + 2, s.z };
                }
                if (fromElevated && fromY - toEntryY > 0.02 && !nav.headClear(s.x, s.y + 2, s.z, fromY + 1.82, swim)) {
                    return new int[] { s.x, s.y + 2, s.z };
                }
                return !headOpen ? head : enter ? null : feet;
            }
            case PathSearch.DESCEND: {
                int topCell = fromElevated ? from.y + 2 : from.y + 1;
                for (int y = topCell; y > s.y; y--) {
                    boolean clear = y == topCell
                        ? nav.headClear(s.x, y, s.z, fromY + 1.82, swim)
                            || nav.cardinalLaneClear(from.x, from.z, s.x, s.z, fromY + 0.02, fromY + 1.80, swim)
                        : nav.passable(s.x, y, s.z)
                            || nav.cardinalLaneClear(from.x, from.z, s.x, s.z, y + 0.02, y + 1.0, swim);
                    if (!clear) return y >= from.y ? new int[] { s.x, y, s.z } : closed;
                }
                return enter ? null : closed;
            }
            case PathSearch.PILLAR:
                return headOpen ? null : head;
            case PathSearch.DIG_DOWN:
                return open ? null : feet;
            case PathSearch.SWIM:
                return open && nav.passable(s.x, s.y + 1, s.z) ? null : closed;
            case PathSearch.CLIMB_UP:
                return !nav.passable(s.x, s.y + 1, s.z) ? head : open ? null : closed;
            default:
                return null;
        }
    }

    private boolean arrived(NavWorld nav, EntityPlayerMP p, Step s) {
        // Down from a jump that the next is made on from: anywhere on the floor it jumped for, its lip too, since
        // walking on to the middle first would spend the speed the next jump counts on.
        if (leapStage == 2 && PathSearch.leaps(s.move) && index + 1 < steps.size() && steps.get(index + 1).move == PathSearch.LEAP_ON) {
            return p.onGround && Math.abs(p.posY - s.y) <= 0.75
                && Math.abs(p.posX - (s.x + 0.5)) < 0.8
                && Math.abs(p.posZ - (s.z + 0.5)) < 0.8;
        }
        if (MathHelper.floor_double(p.posX) != s.x || MathHelper.floor_double(p.posZ) != s.z) return false;
        // Passing through in flight: there once the body is within the cell's height. A flight that ends here has
        // arrived as any step has, standing.
        if (s.move == PathSearch.FLY && !landing()) return p.posY > s.y - 0.05 && p.posY < s.y + 1.0;
        if (!(p.onGround || p.isInWater())) {
            // Holding on to a ladder: there once the feet are in the step's cell.
            return p.isOnLadder() && NavWorld.feetCell(p.posY) == s.y && index + 1 < steps.size();
        }
        if (swim && p.isInWater()) {
            if (Math.abs(p.posY - s.y) > 0.25) return false;
        } else {
            double standY = nav.standSurfaceY(s.x, s.y, s.z);
            if (!Double.isNaN(standY)) {
                if (Math.abs(p.posY - standY) > 0.30) return false;
            } else if (Math.abs(p.posY - s.y) > 0.75) {
                return false;
            }
        }
        if (!needsCentering(nav)) return true;
        if (!centered(p, s.x, s.z, 0.3)) return false;
        // Where the walk ends the body is there once it stands still: it stops near the middle whichever side it
        // came from, and what is done next starts from a body at rest.
        return index + 1 < steps.size() || !p.onGround || p.motionX * p.motionX + p.motionZ * p.motionZ <= 0.03 * 0.03;
    }

    /**
     * Whether the way goes on level and in one line for this many steps past the current one, so that running
     * cannot carry the bot past a turn, a drop, a jump or the end of the path.
     */
    /**
     * Whether the way goes level and in one line from here into a jump across a gap within a few steps: the body
     * runs at it, and whether it can go straight on into the jump is worked out when it gets there.
     */
    private boolean runsUpToJump(NavWorld nav, EntityPlayerMP p, Step s) {
        if (!bot.manager()
            .config().sprint || s.move != PathSearch.TRAVERSE) return false;
        Step from = previous();
        int dx = s.x - from.x, dz = s.z - from.z;
        if (s.y != from.y || isPipeStep(nav, s) || !plainGround(p, s)) return false;
        from = s;
        for (int i = 1; i <= SPRINT_CLEAR_STEPS && index + i < steps.size(); i++) {
            Step next = steps.get(index + i);
            if (PathSearch.leaps(next.move)) return true;
            if (next.move != PathSearch.TRAVERSE || next.y != s.y || next.x - from.x != dx || next.z - from.z != dz
                || isPipeStep(nav, next) || !plainGround(p, next)) return false;
            from = next;
        }
        return false;
    }

    private boolean straightAhead(NavWorld nav, EntityPlayerMP p, int more) {
        if (!bot.manager()
            .config().sprint || index + more >= steps.size()) return false;
        Step s = steps.get(index);
        if (s.move != PathSearch.TRAVERSE) return false;
        Step from = previous();
        int dx = s.x - from.x, dz = s.z - from.z;
        if (s.y != from.y || isPipeStep(nav, s) || !plainGround(p, s)) return false;
        from = s;
        for (int i = 1; i <= more; i++) {
            Step next = steps.get(index + i);
            if (next.move != PathSearch.TRAVERSE || next.y != s.y || next.x - from.x != dx || next.z - from.z != dz
                || isPipeStep(nav, next) || !plainGround(p, next)) return false;
            from = next;
        }
        return true;
    }

    private static boolean isPipeStep(NavWorld nav, Step c) {
        return nav.lowStep(c.x, c.y, c.z) != null || nav.highStep(c.x, c.y - 1, c.z) != null;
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
    private boolean needsCentering(NavWorld nav) {
        if (index + 1 >= steps.size()) return true;
        if (straightWay) return true;
        Step s = steps.get(index);
        if (isPipeStep(nav, s)) return true;
        // Down from a jump across a gap anywhere on the floor is there; the next step lines itself up.
        if (PathSearch.leaps(s.move)) return false;
        Step next = steps.get(index + 1);
        if (isPipeStep(nav, next)) return true;
        if (next.move == PathSearch.PILLAR || next.move == PathSearch.DIG_DOWN) return true;
        if (s.move == PathSearch.PILLAR || s.move == PathSearch.DIG_DOWN) return false;
        if (s.move == PathSearch.CLIMB_UP || s.move == PathSearch.CLIMB_DOWN
            || next.move == PathSearch.CLIMB_UP
            || next.move == PathSearch.CLIMB_DOWN) return false;
        Step from = previous();
        // Keep walking through cells that lie on a straight line, and on into a jump that lies on it.
        int nx = next.x - s.x, nz = next.z - s.z;
        if (next.move == PathSearch.LEAP) {
            nx = Integer.signum(nx);
            nz = Integer.signum(nz);
        }
        return nx != s.x - from.x || nz != s.z - from.z;
    }

    private static boolean centered(EntityPlayerMP p, int x, int z, double tolerance) {
        double dx = p.posX - (x + 0.5), dz = p.posZ - (z + 0.5);
        return dx * dx + dz * dz <= tolerance * tolerance;
    }

    private static int limit(Step s) {
        return switch (s.move) {
            case PathSearch.DESCEND -> 80;
            case PathSearch.PILLAR -> 70;
            case PathSearch.FLY -> 240;
            case PathSearch.LEAP, PathSearch.LEAP_ON -> 120;
            default -> 50;
        };
    }
}
