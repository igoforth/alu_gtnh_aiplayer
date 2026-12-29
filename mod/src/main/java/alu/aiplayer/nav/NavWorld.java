package alu.aiplayer.nav;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import net.minecraft.block.Block;
import net.minecraft.block.BlockBasePressurePlate;
import net.minecraft.block.BlockDoor;
import net.minecraft.block.BlockLadder;
import net.minecraft.block.BlockVine;
import net.minecraft.block.material.Material;
import net.minecraft.entity.EntityLivingBase;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.init.Blocks;
import net.minecraft.util.AxisAlignedBB;
import net.minecraft.util.MathHelper;
import net.minecraft.world.World;

import alu.aiplayer.act.Doors;
import alu.aiplayer.act.Elevators;
import alu.aiplayer.act.Tools;

/**
 * The world as the pathfinder sees it: every cell is one of a few movement classes, cached for the lifetime of one
 * search. Also answers whether a cell may be broken to get through, and what that would cost.
 */
public class NavWorld {

    /** Nothing to bump into: air, plants, torches, thin snow. */
    public static final byte OPEN = 0;
    /** A full-height block: blocks the way, can be stood on. */
    public static final byte SOLID = 1;
    /** Water and other harmless liquids; the bot floats at the surface. */
    public static final byte WATER = 2;
    /** Lava, fire and the like: never enter, never stand next to. */
    public static final byte HAZARD = 3;
    /** Something with an odd shape (fence, chest, pane, door): blocks the way, cannot be stood on. */
    public static final byte OBSTACLE = 4;
    /** A lower half block: step onto it, stand half a block up. */
    public static final byte SLAB = 5;
    /** Chunk not loaded: unknown, treated as impassable. */
    public static final byte UNLOADED = 6;
    /** A closed door or gate that a right-click opens. */
    public static final byte DOOR = 7;
    /**
     * Something a player climbs: a ladder, a vine. It does not fill the cell, so the bot can be in it; while its feet
     * are in such a cell it holds on, goes up by pushing toward the wall and slides down when it lets go.
     */
    public static final byte CLIMB = 8;

    /** Decides which blocks may be broken to make a path. */
    public interface BreakRule {

        /** Whether the block may be broken to get through when there is no other way. */
        boolean mayBreak(World w, int x, int y, int z, Block block);

        /**
         * Whether breaking the block is the task's own work (it lies in the box being cleared). Such blocks may be
         * broken freely; everything else is only touched once walking around has been tried and found impossible.
         */
        default boolean isJob(World w, int x, int y, int z, Block block) {
            return false;
        }
    }

    public final World world;
    private final EntityPlayerMP player;
    private final BreakRule rule;
    private final boolean gentle;
    private final Set<Long> ownScaffold;
    private final Set<Long> shutDoors;
    private final Cells classes = new Cells();
    private final Map<Long, Integer> breakCosts = new HashMap<>();
    private final Map<Integer, Integer> digTicks = new HashMap<>();
    public boolean sawUnloaded;

    /**
     * @param gentle      plan without altering terrain: only the task's own work and the bot's own leftover
     *                    climbing blocks may be broken
     * @param ownScaffold cells where this bot has put climbing blocks; taking those away again is always welcome
     * @param shutDoors   doors that did not open when tried; they count as walls
     */
    public NavWorld(EntityPlayerMP player, BreakRule rule, boolean gentle, Set<Long> ownScaffold,
        Set<Long> shutDoors) {
        this.shutDoors = shutDoors;
        this.world = player.worldObj;
        this.player = player;
        this.rule = rule;
        this.gentle = gentle;
        this.ownScaffold = ownScaffold;
    }

    /**
     * For terrain that is no live world (a simulation, a recording): the subclass answers what the methods below
     * that read the world ask, and there is no player. Nothing may be broken unless it overrides the break cost.
     */
    protected NavWorld() {
        this.shutDoors = new java.util.HashSet<>();
        this.world = null;
        this.player = null;
        this.rule = Rules.NO_BREAK;
        this.gentle = true;
        this.ownScaffold = new java.util.HashSet<>();
    }

    /** The movement class of a cell, read from the world (not from this search's memory of it). */
    protected byte classifyCell(int x, int y, int z) {
        return classify(world, x, y, z, player);
    }

    /** The boxes a body in this cell collides with; null if the block threw. */
    protected List<AxisAlignedBB> cellBoxes(int x, int y, int z) {
        return collisionBoxes(world, x, y, z, world.getBlock(x, y, z), player);
    }

    /** Whether the block in this cell moves a body standing on it as plain ground does (not ice, soul sand, slime). */
    protected boolean plainGround(int x, int y, int z) {
        Block b = world.getBlock(x, y, z);
        return b.slipperiness == 0.6F && b != Blocks.soul_sand;
    }

    public static long key(int x, int y, int z) {
        return ((long) (x + 30000000) << 38) | ((long) (z + 30000000) << 12) | (y & 0xFFFL);
    }

    public byte cls(int x, int y, int z) {
        if (y < 0) return OBSTACLE;
        if (y > 255) return OPEN;
        long k = key(x, y, z);
        byte cached = classes.get(k);
        if (cached != Cells.NONE) return cached;
        byte c = classifyCell(x, y, z);
        if (c == DOOR && shutDoors.contains(k)) c = OBSTACLE;
        if (c == UNLOADED) sawUnloaded = true;
        classes.put(k, c);
        return c;
    }

    public static byte classify(World w, int x, int y, int z) {
        return classify(w, x, y, z, null);
    }

    /** @param who the player whose way this is, for blocks that are solid or climbable for some only; may be null */
    public static byte classify(World w, int x, int y, int z, EntityLivingBase who) {
        if (!w.blockExists(x, y, z)) return UNLOADED;
        Block b = w.getBlock(x, y, z);
        Material m = b.getMaterial();
        if (m == Material.air) return OPEN;
        if (m == Material.lava || m == Material.fire || b == Blocks.cactus) return HAZARD;
        if (m.isLiquid()) return WATER;
        int door = Doors.state(w, x, y, z, b);
        if (door == Doors.OPEN) return OPEN;
        if (door == Doors.CLOSED) return DOOR;
        byte shape = shape(w, x, y, z, b, who);
        if (shape != SOLID && shape != SLAB && climbable(w, x, y, z, b, who)) return CLIMB;
        return shape;
    }

    /**
     * The movement class of a block's shape, from the boxes the game's physics collides a player with. Not from the
     * block's bounds: some blocks keep bounds that are only true for the last thing asked of them. Stairs are the
     * case in point: once anything traces a ray through a stair (a player pointing at one, a mob checking whether it
     * can see someone), every stair of that kind reports an eighth of a block as its bounds until a moving entity
     * next bumps into one, and was then taken for something that cannot be stood on.
     */
    private static byte shape(World w, int x, int y, int z, Block b, EntityLivingBase who) {
        List<AxisAlignedBB> boxes = collisionBoxes(w, x, y, z, b, who);
        if (boxes == null) return OBSTACLE;
        if (boxes.isEmpty()) return b == Blocks.web ? OBSTACLE : OPEN;
        double top = Double.NEGATIVE_INFINITY;
        boolean fullWidth = false, fullWidthFromBottom = false;
        for (AxisAlignedBB bb : boxes) {
            top = Math.max(top, bb.maxY - y);
            if (bb.minX <= x + 0.01 && bb.maxX >= x + 0.99 && bb.minZ <= z + 0.01 && bb.maxZ >= z + 0.99) {
                fullWidth = true;
                if (bb.minY <= y + 0.01) fullWidthFromBottom = true;
            }
        }
        if (top <= 0.26) return OPEN;
        if (!fullWidth) return OBSTACLE;
        if (top >= 0.85 && top <= 1.01) return SOLID;
        if (top >= 0.4 && top <= 0.6 && fullWidthFromBottom) return SLAB;
        return OBSTACLE;
    }

    /** The boxes a player in this cell collides with, as the game's physics finds them; null if the block threw. */
    private static List<AxisAlignedBB> collisionBoxes(World w, int x, int y, int z, Block b, EntityLivingBase who) {
        List<AxisAlignedBB> boxes = new ArrayList<>();
        try {
            b.addCollisionBoxesToList(w, x, y, z, AxisAlignedBB.getBoundingBox(x, y, z, x + 1, y + 1, z + 1), boxes, who);
        } catch (Throwable t) {
            return null;
        }
        return boxes;
    }

    /** Whether a player in this cell holds on to it, as on a ladder. */
    private static boolean climbable(World w, int x, int y, int z, Block b, EntityLivingBase who) {
        try {
            return b.isLadder(w, x, y, z, who);
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * The horizontal direction {dx, dz} from a climbable cell toward what it hangs on: the way to push to climb it.
     * Null when it hangs on nothing the bot can push against.
     */
    public static int[] climbWall(World w, int x, int y, int z) {
        Block b = w.getBlock(x, y, z);
        int meta = w.getBlockMetadata(x, y, z);
        if (b instanceof BlockLadder) {
            if (meta >= 2 && meta <= 5) return AROUND[meta - 2];
        } else if (b instanceof BlockVine) {
            if ((meta & 1) != 0) return AROUND[0];
            if ((meta & 4) != 0) return AROUND[1];
            if ((meta & 2) != 0) return AROUND[3];
            if ((meta & 8) != 0) return AROUND[2];
        }
        // Anything else that is climbed: whatever solid neighbour it has.
        for (int[] d : AROUND) {
            byte c = classify(w, x + d[0], y, z + d[1]);
            if (c == SOLID || c == OBSTACLE) return d;
        }
        return null;
    }

    /** Toward the wall of a ladder with metadata 2, 3, 4 and 5. */
    private static final int[][] AROUND = { { 0, 1 }, { 0, -1 }, { 1, 0 }, { -1, 0 } };

    /**
     * How far feet at this height are above what holds them up in their column: the top of the highest collision
     * box at or below them, or a liquid's surface. -1 if nothing does within the given depth or that part of the
     * world is not loaded.
     */
    public static double heightAboveSupport(World w, double px, double feetY, double pz, int depth) {
        int x = MathHelper.floor_double(px), z = MathHelper.floor_double(pz);
        int top = MathHelper.floor_double(feetY);
        for (int y = top; y >= Math.max(0, top - depth); y--) {
            if (!w.blockExists(x, y, z)) return -1;
            Block b = w.getBlock(x, y, z);
            if (b.getMaterial()
                .isLiquid()) return Math.max(0, feetY - (y + 1));
            List<AxisAlignedBB> boxes = collisionBoxes(w, x, y, z, b, null);
            if (boxes == null) continue;
            double best = Double.NEGATIVE_INFINITY;
            for (AxisAlignedBB bb : boxes) if (bb.maxY <= feetY + 1.0e-6) best = Math.max(best, bb.maxY);
            if (best > Double.NEGATIVE_INFINITY) return feetY - best;
        }
        return -1;
    }

    /** For a bot standing with its feet at x y z: the feet level it would arrive at by elevator, or -1. */
    public int elevatorTarget(int x, int y, int z, boolean up) {
        if (y < 1 || !world.blockExists(x, y - 1, z)) return -1;
        Block here = world.getBlock(x, y - 1, z);
        if (!Elevators.is(here)) return -1;
        int colour = Elevators.colour(world, x, y - 1, z);
        // The mod's own search is the judge; this only has to be right often enough to be worth trying.
        for (int d = 2; d <= ELEVATOR_REACH; d++) {
            int by = up ? y - 1 + d : y - 1 - d;
            if (by < 1 || by > 253) break;
            if (!Elevators.is(world.getBlock(x, by, z)) || Elevators.colour(world, x, by, z) != colour) continue;
            if (cls(x, by + 1, z) != OPEN || cls(x, by + 2, z) != OPEN) continue;
            return by + 1;
        }
        return -1;
    }

    private static final int ELEVATOR_REACH = 20;

    /** Whether a bot with its feet here stands on an elevator block. */
    public boolean onElevator(int x, int y, int z) {
        return y >= 1 && world.blockExists(x, y - 1, z) && Elevators.is(world.getBlock(x, y - 1, z));
    }

    /** Nothing in the cell keeps the bot out of it: open, water, or something it climbs. */
    /**
     * Whether a body can stand in this cell to run at a jump or to make one: on a block under it or a slab in it,
     * with room for the body, away from lava and fire, and on ground that moves a body as plain ground does (not
     * ice, soul sand or slime, which change how fast it gets going and how far it slides).
     */
    public boolean plainFloor(int x, int y, int z) {
        byte feet = cls(x, y, z);
        int under;
        if (feet == SLAB) {
            if (!passable(x, y + 1, z) || !passable(x, y + 2, z)) return false;
            under = y;
        } else {
            if (feet != OPEN || cls(x, y - 1, z) != SOLID || !passable(x, y + 1, z)) return false;
            under = y - 1;
        }
        if (nearHazard(x, y, z)) return false;
        if (!plainGround(x, under, z)) return false;
        if (feet == SLAB) return true;
        // A floor a little lower than a whole block (a path) is jumped from and onto at its own height.
        return floorHeight(x, y, z) >= -0.1;
    }

    /** Whether the block supporting feet in (x, y, z) is slippery or sticky ground (ice, soul sand, slime). */
    public boolean nonPlainSupport(int x, int y, int z) {
        int under = cls(x, y, z) == SLAB ? y : y - 1;
        byte c = cls(x, under, z);
        return (c == SOLID || c == SLAB) && !plainGround(x, under, z);
    }

    /**
     * Centered sub-block support in cell (x, y, z) (pipes, cables, conduits, chests): {centerTop, entryTop, wide}
     * with heights 0..1 above y, or null when the cell has no centered top <= 1.01 that a 0.6-wide body rests on.
     */
    public static final class StepSupport {

        public final double centerTop;
        public final double entryTop;
        public final boolean wide;

        StepSupport(double centerTop, double entryTop, boolean wide) {
            this.centerTop = centerTop;
            this.entryTop = entryTop;
            this.wide = wide;
        }
    }

    private final Map<Long, StepSupport> stepSupports = new HashMap<>();
    private static final StepSupport NO_STEP_SUPPORT = new StepSupport(0, 0, false);

    /** Centered sub-block support of an OBSTACLE cell (x, y, z), or null when it cannot support centered feet. */
    public StepSupport stepSupport(int x, int y, int z) {
        if (cls(x, y, z) != OBSTACLE) return null;
        long k = key(x, y, z);
        StepSupport cached = stepSupports.get(k);
        if (cached == null) {
            cached = computeStepSupport(x, y, z);
            stepSupports.put(k, cached == null ? NO_STEP_SUPPORT : cached);
        }
        return cached == NO_STEP_SUPPORT ? null : cached;
    }

    private StepSupport computeStepSupport(int x, int y, int z) {
        List<AxisAlignedBB> b = boxesOf(x, y, z);
        if (b == null || b.isEmpty()) return null;
        double top = Double.NEGATIVE_INFINITY;
        double centerTop = Double.NEGATIVE_INFINITY;
        double midTop = Double.NEGATIVE_INFINITY;
        boolean wide = false;
        for (AxisAlignedBB bb : b) {
            double h = bb.maxY - y;
            top = Math.max(top, h);
            if (bb.minX <= x + 0.441 && bb.maxX >= x + 0.559 && bb.minZ <= z + 0.441 && bb.maxZ >= z + 0.559) {
                centerTop = Math.max(centerTop, h);
            }
            if (bb.maxX > x + 0.21 && bb.minX < x + 0.79 && bb.maxZ > z + 0.21 && bb.minZ < z + 0.79) {
                midTop = Math.max(midTop, h);
            }
        }
        if (centerTop <= 0.26 || centerTop > 1.01 || top > 1.01) return null;
        if (midTop > centerTop + 0.02 || top - centerTop > 0.501) return null;
        for (AxisAlignedBB bb : b) {
            if (bb.maxY - y >= centerTop - 0.05
                && bb.minX <= x + 0.151 && bb.maxX >= x + 0.849
                && bb.minZ <= z + 0.151 && bb.maxZ >= z + 0.849) {
                wide = true;
                break;
            }
        }
        return new StepSupport(centerTop, Math.max(centerTop, top), wide);
    }

    /** Centered obstacle in (x, y, z) whose top puts feetCell(y + centerTop) == y (0.26 < centerTop < 0.85). */
    public StepSupport lowStep(int x, int y, int z) {
        StepSupport s = stepSupport(x, y, z);
        return s != null && s.centerTop < 0.85 ? s : null;
    }

    /** Centered obstacle in (x, y, z) whose top puts feetCell(y + centerTop) == y + 1 (0.85 <= centerTop <= 1.01). */
    public StepSupport highStep(int x, int y, int z) {
        StepSupport s = stepSupport(x, y, z);
        return s != null && s.centerTop >= 0.85 ? s : null;
    }

    /**
     * Whether a centered sub-block obstacle at (x, supportY, z) is wide enough on its own or has solid/slab floor
     * within {@code maxDrop} cells underneath, so turning or chaining steps across it cannot drop past maxDrop.
     */
    public boolean backedByFloor(int x, int supportY, int z, int maxDrop) {
        StepSupport s = stepSupport(x, supportY, z);
        if (s != null && s.wide) return true;
        int depth = Math.max(1, maxDrop);
        for (int d = 1; d <= depth; d++) {
            int by = supportY - d;
            if (by < 0) return false;
            byte c = cls(x, by, z);
            if (c == HAZARD || c == UNLOADED) return false;
            if (nearHazard(x, by + 1, z)) return false;
            if (c == SOLID || c == SLAB) return true;
        }
        return false;
    }

    /**
     * Expected resting feet Y when standing centered at planner cell (x, y, z), or NaN when no floor/pipe supports it.
     */
    public double standSurfaceY(int x, int y, int z) {
        byte feet = cls(x, y, z);
        if (feet == SLAB) return y + 0.5;
        StepSupport low = lowStep(x, y, z);
        if (low != null) return y + low.centerTop;
        if (feet == WATER || feet == CLIMB) return y;
        byte below = cls(x, y - 1, z);
        if (below == SOLID) return y + floorHeight(x, y, z);
        StepSupport high = highStep(x, y - 1, z);
        if (high != null) return (y - 1) + high.centerTop;
        return Double.NaN;
    }

    /** Highest lip Y the feet must rise to when entering planner cell (x, y, z). */
    public double standEntryY(int x, int y, int z) {
        byte feet = cls(x, y, z);
        if (feet == SLAB) return y + 0.5;
        StepSupport low = lowStep(x, y, z);
        if (low != null) return y + low.entryTop;
        byte below = cls(x, y - 1, z);
        if (below == SOLID) return y + floorHeight(x, y, z);
        StepSupport high = highStep(x, y - 1, z);
        if (high != null) return (y - 1) + high.entryTop;
        return y;
    }

    /**
     * Whether cell (x, cy, z) leaves everything below {@code minClearY} free of collision boxes (true when OPEN/CLIMB,
     * or when every box in the cell sits at or above {@code minClearY}, such as a ceiling wire or high pipe).
     */
    public boolean headClear(int x, int cy, int z, double minClearY, boolean swim) {
        byte c = cls(x, cy, z);
        if (c == OPEN || c == CLIMB || (swim && c == WATER)) return true;
        if (c != OBSTACLE && c != SOLID) return false;
        if (minClearY <= cy + 0.02) return false;
        List<AxisAlignedBB> b = boxesOf(x, cy, z);
        if (b == null || b.isEmpty()) return false;
        for (AxisAlignedBB bb : b) {
            if (bb.minY < minClearY) return false;
        }
        return true;
    }

    /**
     * Whether cell (x, cy, z) has no collision box intersecting the vertical body interval [lowY, highY] of a jump.
     */
    public boolean jumpSliceClear(int x, int cy, int z, double lowY, double highY) {
        byte c = cls(x, cy, z);
        if (c == OPEN) return true;
        if (c != OBSTACLE && c != SLAB) return false;
        List<AxisAlignedBB> b = boxesOf(x, cy, z);
        if (b == null || b.isEmpty()) return false;
        for (AxisAlignedBB bb : b) {
            if (bb.maxY > lowY - 0.02 && bb.minY < highY + 0.02) return false;
        }
        return true;
    }

    /**
     * Clear horizontal rectangle {minX, maxX, minZ, maxZ} inside column (x, z) over [yLow, yHigh] when only thin
     * wall-hugging attachments (<= 0.26 thick, leaving >= 0.74 clear width on both axes) are present; null otherwise.
     */
    public double[] clearColumnLane(int x, int z, double yLow, double yHigh, boolean swim) {
        double minX = x, maxX = x + 1.0, minZ = z, maxZ = z + 1.0;
        int c0 = Math.max(0, MathHelper.floor_double(yLow)), c1 = Math.min(255, MathHelper.floor_double(yHigh - 1.0e-6));
        for (int cy = c0; cy <= c1; cy++) {
            byte c = cls(x, cy, z);
            if (c == OPEN || c == CLIMB || (swim && c == WATER)) continue;
            if (c != OBSTACLE && c != SOLID) return null;
            List<AxisAlignedBB> b = boxesOf(x, cy, z);
            if (b == null || b.isEmpty()) return null;
            for (AxisAlignedBB bb : b) {
                if (bb.maxY <= yLow || bb.minY >= yHigh) continue;
                if (bb.minX <= x + 0.05 && bb.maxX <= x + 0.26) minX = Math.max(minX, bb.maxX);
                else if (bb.maxX >= x + 0.95 && bb.minX >= x + 0.74) maxX = Math.min(maxX, bb.minX);
                else if (bb.minZ <= z + 0.05 && bb.maxZ <= z + 0.26) minZ = Math.max(minZ, bb.maxZ);
                else if (bb.maxZ >= z + 0.95 && bb.minZ >= z + 0.74) maxZ = Math.min(maxZ, bb.minZ);
                else return null;
            }
        }
        return maxX - minX >= 0.74 && maxZ - minZ >= 0.74 ? new double[] { minX, maxX, minZ, maxZ } : null;
    }

    /**
     * Whether a body can pass horizontally across the shared cardinal face from (fromX, fromZ) into (toX, toZ) over
     * the vertical span [yLow, yHigh], accounting for thin wall-mounted wires or covers on either cell.
     */
    public boolean cardinalLaneClear(int fromX, int fromZ, int toX, int toZ, double yLow, double yHigh, boolean swim) {
        double[] a = clearColumnLane(fromX, fromZ, yLow, yHigh, swim);
        if (a == null) return false;
        double[] b = clearColumnLane(toX, toZ, yLow, yHigh, swim);
        if (b == null) return false;
        int dx = toX - fromX, dz = toZ - fromZ;
        if (dx == 1) return a[1] >= fromX + 0.999 && b[0] <= toX + 0.001 && Math.min(a[3], b[3]) - Math.max(a[2], b[2]) >= 0.74;
        if (dx == -1) return a[0] <= fromX + 0.001 && b[1] >= toX + 0.999 && Math.min(a[3], b[3]) - Math.max(a[2], b[2]) >= 0.74;
        if (dz == 1) return a[3] >= fromZ + 0.999 && b[2] <= toZ + 0.001 && Math.min(a[1], b[1]) - Math.max(a[0], b[0]) >= 0.74;
        if (dz == -1) return a[2] <= fromZ + 0.001 && b[3] >= toZ + 0.999 && Math.min(a[1], b[1]) - Math.max(a[0], b[0]) >= 0.74;
        return false;
    }

    /**
     * Whether this cell holds a sub-block-width obstacle (a pane, iron bars, a fence, an open trapdoor) whose
     * collision box still has a top a player can stand on with manual movement controls.
     */
    public boolean narrowTop(int x, int y, int z) {
        if (cls(x, y, z) != OBSTACLE) return false;
        List<AxisAlignedBB> b = boxesOf(x, y, z);
        if (b == null || b.isEmpty()) return false;
        double top = Double.NEGATIVE_INFINITY;
        for (AxisAlignedBB bb : b) top = Math.max(top, bb.maxY - y);
        return top >= 0.85 && top <= 1.55;
    }

    /**
     * Whether stepping onto (fromX, y, fromZ) steps on a pressure plate right next to an iron door at (doorX, y, doorZ)
     * that has not previously failed to open from a plate on this walk.
     */
    public boolean plateOpensIronDoor(int fromX, int y, int fromZ, int doorX, int doorZ) {
        if (world == null || Math.abs(fromX - doorX) + Math.abs(fromZ - doorZ) != 1) return false;
        if (shutDoors.contains(key(doorX, y, doorZ))) return false;
        if (!world.blockExists(fromX, y, fromZ) || !world.blockExists(doorX, y, doorZ)
            || !world.blockExists(doorX, y + 1, doorZ)) return false;
        if (!(world.getBlock(fromX, y, fromZ) instanceof BlockBasePressurePlate)) return false;
        Block lower = world.getBlock(doorX, y, doorZ), upper = world.getBlock(doorX, y + 1, doorZ);
        return lower instanceof BlockDoor && lower.getMaterial() == Material.iron && upper == lower;
    }

    /**
     * The cell a body's feet are in, from the height it stands at. A floor that is a little lower than a whole block
     * (a path, soul sand) is a whole block to the planner, which puts the feet in the cell above it; so a
     * body resting up to 0.15 under a whole number is in that cell above. On a slab or a carpet it is in the cell of
     * the slab or carpet.
     */
    public static int feetCell(double y) {
        return net.minecraft.util.MathHelper.floor_double(y + 0.15);
    }

    /**
     * The floor a jump from this cell is run at over and left from, along the line of the jump: the floor of the
     * cell and of up to two blocks behind it, each at its own height, as the boxes the game collides a body with.
     * A cell behind counts while it is plain floor at the same height, one higher or one lower.
     */
    public Leaps.Ground ground(int x, int y, int z, Leaps.Offset o) {
        double ux = o.dx / o.length, uz = o.dz / o.length;
        List<double[]> stretches = new ArrayList<>();
        boolean flat = stretchesOf(x, y, z, x, y, z, ux, uz, stretches);
        int behind = 0;
        int level = y;
        back: for (int b = 1; b <= Leaps.FURTHEST_BACK; b++) {
            List<double[]> more = new ArrayList<>();
            int next = level;
            for (int[] c : Leaps.behind(o, b)) {
                int cy = Integer.MIN_VALUE;
                for (int dy : new int[] { 0, 1, -1 }) {
                    if (plainFloor(x + c[0], level + dy, z + c[1])) {
                        cy = level + dy;
                        break;
                    }
                }
                if (cy == Integer.MIN_VALUE) break back;
                boolean whole = stretchesOf(x + c[0], cy, z + c[1], x, y, z, ux, uz, more);
                if (cy != y || !whole) flat = false;
                next = cy;
            }
            stretches.addAll(more);
            level = next;
            behind = b;
        }
        if (flat) return Leaps.Ground.flat(o, behind);
        return Leaps.Ground.of(behind, stretches.toArray(new double[0][]));
    }

    /**
     * Adds the stretches of the line from (ox, oz)'s middle over which a body stands on the floor of the cell at
     * (cx, cy, cz), heights counted from oy. Returns whether that floor is a whole block's top at oy.
     */
    private boolean stretchesOf(int cx, int cy, int cz, int ox, int oy, int oz, double ux, double uz, List<double[]> out) {
        int fy = cls(cx, cy, cz) == SLAB ? cy : cy - 1;
        List<AxisAlignedBB> boxes = boxesOf(cx, fy, cz);
        if (boxes == null || boxes.isEmpty()) return false;
        boolean whole = boxes.size() == 1;
        for (AxisAlignedBB bb : boxes) {
            double[] t = { -Double.MAX_VALUE, Double.MAX_VALUE };
            // Counted from the cell the jump leaves, so that the same ground gives the same numbers wherever it is.
            if (!within(t, 0.5, ux, bb.minX - ox - 0.3, bb.maxX - ox + 0.3) || !within(t, 0.5, uz, bb.minZ - oz - 0.3, bb.maxZ - oz + 0.3)) continue;
            out.add(new double[] { t[0], t[1], bb.maxY - oy });
            if (bb.minX > cx + 0.01 || bb.maxX < cx + 0.99 || bb.minZ > cz + 0.01 || bb.maxZ < cz + 0.99 || Math.abs(bb.maxY - oy) > 0.001) whole = false;
        }
        return whole;
    }

    /** The boxes of the cells whose shape was asked for, each read from the world once. */
    private final java.util.Map<Long, List<AxisAlignedBB>> boxes = new java.util.HashMap<>();
    private static final List<AxisAlignedBB> THREW = new ArrayList<>();

    private List<AxisAlignedBB> boxesOf(int x, int y, int z) {
        long k = key(x, y, z);
        List<AxisAlignedBB> b = boxes.get(k);
        if (b == null) {
            b = cellBoxes(x, y, z);
            // The game hands out boxes from a pool it empties each tick: keep copies.
            if (b == null) b = THREW;
            else {
                List<AxisAlignedBB> copy = new ArrayList<>(b.size());
                for (AxisAlignedBB bb : b) copy.add(AxisAlignedBB.getBoundingBox(bb.minX, bb.minY, bb.minZ, bb.maxX, bb.maxY, bb.maxZ));
                b = copy;
            }
            boxes.put(k, b);
        }
        return b == THREW ? null : b;
    }

    /**
     * For a cardinal step from {@code (fromX, fromY, fromZ)} into {@code (toX, toY, toZ)}, returns the clear lateral
     * interval and aim point {@code {minCenter, maxCenter, aimCenter}} for a body of half-width {@code halfWidth}
     * entering {@code (toX, toZ)} above step-up height. Accounts for walls, hazards, and side obstructions such as an
     * open door leaf inside {@code (toX, toZ)}. Null when the cells are not cardinal neighbours.
     */
    public double[] doorwayLane(int fromX, int fromY, int fromZ, int toX, int toY, int toZ, double feetY,
        double halfWidth) {
        int dx = toX - fromX, dz = toZ - fromZ;
        if (Math.abs(dx) + Math.abs(dz) != 1) return null;
        double baseY = toY > fromY ? toY : Math.max(feetY, toY);
        double yLow = baseY + 0.27, yHigh = baseY + 1.79;
        if (dx != 0) {
            double minZ = sideOpen(toX, toZ - 1, baseY, yLow, yHigh) ? toZ - 0.2 : toZ + halfWidth;
            double maxZ = sideOpen(toX, toZ + 1, baseY, yLow, yHigh) ? toZ + 1.2 : toZ + 1.0 - halfWidth;
            for (AxisAlignedBB bb : columnBoxes(toX, toZ, yLow, yHigh)) {
                if (bb.maxX <= toX + 0.001 || bb.minX >= toX + 0.999) continue;
                if (bb.minZ <= toZ + 0.05 && bb.maxZ < toZ + 0.5) minZ = Math.max(minZ, bb.maxZ + halfWidth);
                if (bb.maxZ >= toZ + 0.95 && bb.minZ > toZ + 0.5) maxZ = Math.min(maxZ, bb.minZ - halfWidth);
            }
            return new double[] { minZ, maxZ, aimCenter(toZ + 0.5, minZ, maxZ) };
        }
        double minX = sideOpen(toX - 1, toZ, baseY, yLow, yHigh) ? toX - 0.2 : toX + halfWidth;
        double maxX = sideOpen(toX + 1, toZ, baseY, yLow, yHigh) ? toX + 1.2 : toX + 1.0 - halfWidth;
        for (AxisAlignedBB bb : columnBoxes(toX, toZ, yLow, yHigh)) {
            if (bb.maxZ <= toZ + 0.001 || bb.minZ >= toZ + 0.999) continue;
            if (bb.minX <= toX + 0.05 && bb.maxX < toX + 0.5) minX = Math.max(minX, bb.maxX + halfWidth);
            if (bb.maxX >= toX + 0.95 && bb.minX > toX + 0.5) maxX = Math.min(maxX, bb.minX - halfWidth);
        }
        return new double[] { minX, maxX, aimCenter(toX + 0.5, minX, maxX) };
    }

    private static double aimCenter(double nominal, double min, double max) {
        return max - min < 0.26 ? (min + max) * 0.5 : MathHelper.clamp_double(nominal, min + 0.06, max - 0.06);
    }

    private boolean sideOpen(int x, int z, double baseY, double yLow, double yHigh) {
        int c0 = MathHelper.floor_double(baseY), c1 = MathHelper.floor_double(yHigh);
        for (int cy = c0; cy <= c1; cy++) {
            if (cls(x, cy, z) != OPEN) return false;
        }
        return columnBoxes(x, z, yLow, yHigh).isEmpty();
    }

    private List<AxisAlignedBB> columnBoxes(int x, int z, double yLow, double yHigh) {
        List<AxisAlignedBB> out = new ArrayList<>();
        int c0 = Math.max(0, MathHelper.floor_double(yLow) - 1), c1 = Math.min(255, MathHelper.floor_double(yHigh));
        for (int cy = c0; cy <= c1; cy++) {
            List<AxisAlignedBB> cell = boxesOf(x, cy, z);
            if (cell == null) {
                out.add(AxisAlignedBB.getBoundingBox(x, cy, z, x + 1, cy + 1, z + 1));
                continue;
            }
            for (AxisAlignedBB bb : cell) {
                if (bb.maxY > yLow && bb.minY < yHigh) out.add(bb);
            }
        }
        return out;
    }

    /** Narrows t to where start + u * t lies between low and high; false when it never does. */
    private static boolean within(double[] t, double start, double u, double low, double high) {
        if (Math.abs(u) < 1.0e-9) return start >= low && start <= high;
        double a = (low - start) / u, b = (high - start) / u;
        t[0] = Math.max(t[0], Math.min(a, b));
        t[1] = Math.min(t[1], Math.max(a, b));
        return t[0] <= t[1];
    }

    /**
     * How far from the bottom of its cell a body stands on the top of this floor: half a block up on a slab, a little
     * below on a floor lower than a whole block, 0 on a whole one.
     */
    public double floorHeight(int x, int y, int z) {
        return heightOf(x, y, z, 0, 0);
    }

    /**
     * The same for a body that comes over this floor along a direction: the height of what it comes over first, which
     * on a stair whose low step is on that side is half a block under the stair's top.
     */
    public double floorHeightFrom(int x, int y, int z, double ux, double uz) {
        return heightOf(x, y, z, ux, uz);
    }

    private double heightOf(int x, int y, int z, double ux, double uz) {
        boolean slab = cls(x, y, z) == SLAB;
        int fy = slab ? y : y - 1;
        List<AxisAlignedBB> boxes = boxesOf(x, fy, z);
        if (boxes == null || boxes.isEmpty()) return slab ? 0.5 : 0;
        boolean alongX = Math.abs(ux) > Math.abs(uz);
        double top = Double.NEGATIVE_INFINITY;
        for (AxisAlignedBB bb : boxes) {
            // Coming from a side, only what reaches the block's face on that side is come over first.
            if (ux != 0 || uz != 0) {
                boolean near = alongX ? (ux > 0 ? bb.minX <= x + 0.01 : bb.maxX >= x + 0.99)
                    : (uz > 0 ? bb.minZ <= z + 0.01 : bb.maxZ >= z + 0.99);
                if (!near) continue;
            }
            top = Math.max(top, bb.maxY);
        }
        double h = top - y;
        if (slab) return h >= 0.4 && h <= 0.6 ? h : 0.5;
        return h < 0 && h >= -0.6 && (h >= -0.15 || ux != 0 || uz != 0) ? h : 0;
    }

    /** The id of the block in a cell, for a sentence that names it. */
    public String blockId(int x, int y, int z) {
        return alu.aiplayer.util.Names.blockId(world.getBlock(x, y, z));
    }

    public boolean passable(int x, int y, int z) {
        byte c = cls(x, y, z);
        return c == OPEN || c == WATER || c == CLIMB;
    }

    /** Lava or fire in the cell or right next to it. */
    public boolean nearHazard(int x, int y, int z) {
        return cls(x, y, z) == HAZARD || cls(x + 1, y, z) == HAZARD
            || cls(x - 1, y, z) == HAZARD
            || cls(x, y, z + 1) == HAZARD
            || cls(x, y, z - 1) == HAZARD
            || cls(x, y - 1, z) == HAZARD;
    }

    /**
     * Ticks to break the block in a cell so the bot can pass, or -1 if it must not or cannot be broken.
     * Blocks holding data, blocks next to lava or under a liquid, and blocks the rule protects are never broken.
     */
    public int breakCost(int x, int y, int z) {
        return breakCosts.computeIfAbsent(key(x, y, z), k -> computeBreakCost(x, y, z));
    }

    protected int computeBreakCost(int x, int y, int z) {
        if (rule == Rules.NO_BREAK) return -1;
        byte c = cls(x, y, z);
        if (c != SOLID && c != OBSTACLE && c != SLAB) return -1;
        Block b = world.getBlock(x, y, z);
        if (b.getBlockHardness(world, x, y, z) < 0.0F) return -1;
        if (world.getTileEntity(x, y, z) != null) return -1;
        boolean own = ownScaffold.contains(key(x, y, z)) && Rules.isFiller(b);
        if (!own && !(gentle ? rule.isJob(world, x, y, z, b) : rule.mayBreak(world, x, y, z, b))) return -1;
        // Opening a cell next to lava, or under any liquid, lets it flow in.
        for (int[] d : SIDES) {
            if (cls(x + d[0], y + d[1], z + d[2]) == HAZARD) return -1;
        }
        if (cls(x, y + 1, z) == WATER) return -1;
        // Which tool is best depends on the kind of block, not on where it is; asking is costly, so ask once.
        int kind = Block.getIdFromBlock(b) * 16 + (world.getBlockMetadata(x, y, z) & 15);
        int known = digTicks.computeIfAbsent(kind, k -> {
            Tools.Choice choice = Tools.best(player, world, x, y, z);
            int ticks = choice == null || !choice.worthwhile() ? -1 : choice.ticks();
            return ticks < 0 || ticks > 400 ? -1 : ticks + 6;
        });
        // Priced low on purpose: coming down through its own pillar tidies up after the bot.
        return own && known > 0 ? 1 : known;
    }

    /**
     * The movement classes this search has read, by cell: what the search asks most, many times a cell. Kept in two
     * plain arrays, with no object made per cell.
     */
    private static final class Cells {

        static final byte NONE = -1;
        private long[] keys = new long[1024];
        private byte[] values = new byte[1024];
        private int size;

        Cells() {
            java.util.Arrays.fill(values, NONE);
        }

        private static int slot(long key, int mask) {
            long h = key * 0x9E3779B97F4A7C15L;
            return (int) (h >>> 40) & mask;
        }

        byte get(long key) {
            int mask = keys.length - 1;
            for (int i = slot(key, mask);; i = (i + 1) & mask) {
                if (values[i] == NONE) return NONE;
                if (keys[i] == key) return values[i];
            }
        }

        void put(long key, byte value) {
            if (size * 2 >= keys.length) grow();
            int mask = keys.length - 1;
            int i = slot(key, mask);
            while (values[i] != NONE && keys[i] != key) i = (i + 1) & mask;
            if (values[i] == NONE) size++;
            keys[i] = key;
            values[i] = value;
        }

        private void grow() {
            long[] oldKeys = keys;
            byte[] oldValues = values;
            keys = new long[oldKeys.length * 2];
            values = new byte[oldValues.length * 2];
            java.util.Arrays.fill(values, NONE);
            size = 0;
            for (int i = 0; i < oldKeys.length; i++) if (oldValues[i] != NONE) put(oldKeys[i], oldValues[i]);
        }
    }

    private static final int[][] SIDES = { { 1, 0, 0 }, { -1, 0, 0 }, { 0, 0, 1 }, { 0, 0, -1 }, { 0, 1, 0 },
        { 0, -1, 0 } };
}
