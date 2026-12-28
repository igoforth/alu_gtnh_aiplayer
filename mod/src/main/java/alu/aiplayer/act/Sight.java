package alu.aiplayer.act;

import net.minecraft.block.Block;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.util.MathHelper;
import net.minecraft.util.MovingObjectPosition;
import net.minecraft.util.Vec3;
import net.minecraft.world.World;

import com.google.gson.JsonObject;

import alu.aiplayer.nav.Goal;
import alu.aiplayer.util.Cells;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;

/**
 * What a player's look meets. Two rays matter when a player right-clicks. The client's crosshair goes through
 * liquids and picks the first solid block within 4.5 blocks: that block is clicked, and if the click comes to
 * nothing the client also uses the item in the air. Then the item may cast a ray of its own along the same look
 * (a bucket, a cell: 5 blocks, stopping at a liquid source): that is how a liquid is taken, since no click can be
 * aimed at a liquid. So to use a thing on a liquid a player looks at the liquid from where it can be seen.
 */
public final class Sight {

    private Sight() {}

    /** How far a survival client's crosshair reaches. */
    public static final double CROSSHAIR_REACH = 4.5;
    private static final String[] SIDES = { "down", "up", "north", "south", "west", "east" };

    /** The eyes, as the game puts them for an item's ray (feet plus the eye height). */
    public static Vec3 eyes(EntityPlayerMP p) {
        return Vec3.createVectorHelper(p.posX, p.posY + p.getEyeHeight(), p.posZ);
    }

    /** The look as a unit vector, worked out from yaw and pitch the way the game's items do. */
    public static Vec3 look(EntityPlayerMP p) {
        float yaw = p.rotationYaw, pitch = p.rotationPitch;
        float f3 = MathHelper.cos(-yaw * 0.017453292F - (float) Math.PI);
        float f4 = MathHelper.sin(-yaw * 0.017453292F - (float) Math.PI);
        float f5 = -MathHelper.cos(-pitch * 0.017453292F);
        float f6 = MathHelper.sin(-pitch * 0.017453292F);
        return Vec3.createVectorHelper(f4 * f5, f6, f3 * f5);
    }

    private static MovingObjectPosition ray(EntityPlayerMP p, double reach, boolean liquids, boolean ignoreNoBox) {
        Vec3 from = eyes(p);
        Vec3 dir = look(p);
        Vec3 to = from.addVector(dir.xCoord * reach, dir.yCoord * reach, dir.zCoord * reach);
        MovingObjectPosition mo = p.worldObj.func_147447_a(from, to, liquids, ignoreNoBox, false);
        return mo != null && mo.typeOfHit == MovingObjectPosition.MovingObjectType.BLOCK ? mo : null;
    }

    /** How many blocks that let light through (glass, leaves, fences) a look at a player may pass. */
    private static final int SEEN_THROUGH = 16;

    /**
     * Whether one player sees another: a straight line from eyes to eyes that meets nothing but air and blocks that
     * light goes through.
     */
    public static boolean sees(EntityPlayerMP p, EntityPlayerMP other) {
        World w = p.worldObj;
        Vec3 from = eyes(p);
        double tx = other.posX, ty = other.posY + other.getEyeHeight(), tz = other.posZ;
        double dx = tx - from.xCoord, dy = ty - from.yCoord, dz = tz - from.zCoord;
        double length = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (length < 1.0e-3) return true;
        double ux = dx / length, uy = dy / length, uz = dz / length;
        double x = from.xCoord, y = from.yCoord, z = from.zCoord;
        for (int passed = 0; passed <= SEEN_THROUGH; passed++) {
            // The game's ray moves the vectors it is given.
            MovingObjectPosition mo = w
                .rayTraceBlocks(Vec3.createVectorHelper(x, y, z), Vec3.createVectorHelper(tx, ty, tz));
            if (mo == null || mo.typeOfHit != MovingObjectPosition.MovingObjectType.BLOCK) return true;
            if (w.getBlock(mo.blockX, mo.blockY, mo.blockZ)
                .getLightOpacity(w, mo.blockX, mo.blockY, mo.blockZ) >= 255) return false;
            // On from the far side of that block.
            x = mo.hitVec.xCoord;
            y = mo.hitVec.yCoord;
            z = mo.hitVec.zCoord;
            do {
                x += ux * 0.25;
                y += uy * 0.25;
                z += uz * 0.25;
                if ((x - from.xCoord) * ux + (y - from.yCoord) * uy + (z - from.zCoord) * uz >= length) return true;
            } while (MathHelper.floor_double(x) == mo.blockX && MathHelper.floor_double(y) == mo.blockY
                && MathHelper.floor_double(z) == mo.blockZ);
        }
        return false;
    }

    /** The block a player's crosshair is on: the first solid one within reach; liquids are looked through. */
    public static MovingObjectPosition crosshair(EntityPlayerMP p) {
        return ray(p, CROSSHAIR_REACH, false, false);
    }

    /** What an item that takes liquids (a bucket, a cell) meets along the look: the first block or liquid source. */
    public static MovingObjectPosition itemRay(EntityPlayerMP p) {
        return ray(p, p.theItemInWorldManager.getBlockReachDistance(), true, false);
    }

    /** {x,y,z,side,block} of a ray's hit, for a task's result. */
    public static JsonObject json(World w, MovingObjectPosition mo) {
        JsonObject o = J.put(J.pos(mo.blockX, mo.blockY, mo.blockZ),
            "side", mo.sideHit >= 0 && mo.sideHit < 6 ? SIDES[mo.sideHit] : "?");
        Block b = w.getBlock(mo.blockX, mo.blockY, mo.blockZ);
        o.addProperty("block", Names.blockId(b) + "/" + w.getBlockMetadata(mo.blockX, mo.blockY, mo.blockZ));
        return o;
    }

    // ---- seeing a block -------------------------------------------------------------------------------------

    private static final float[][] POINTS = { { 0.5F, 0.5F }, { 0.25F, 0.25F }, { 0.75F, 0.25F }, { 0.25F, 0.75F },
        { 0.75F, 0.75F } };

    /**
     * The points of a liquid's face to try, the middle first. More of them than for a block: which one is looked at
     * decides whether the crosshair, going on through the liquid, lands on a block within reach.
     */
    private static final float[][] LIQUID_POINTS;
    static {
        float[] at = { 0.5F, 0.3F, 0.7F, 0.1F, 0.9F };
        LIQUID_POINTS = new float[at.length * at.length][];
        int n = 0;
        for (int s = 0; s < at.length; s++) for (int i = 0; i <= s; i++) {
            LIQUID_POINTS[n++] = new float[] { at[i], at[s] };
            if (i != s) LIQUID_POINTS[n++] = new float[] { at[s], at[i] };
        }
    }

    /** A point on a face of a block, each 0..1 from its lowest corner; {@code u, v} run across the face. */
    private static double[] point(int face, float u, float v) {
        return switch (face) {
            case 0 -> new double[] { u, 0, v };
            case 1 -> new double[] { u, 1, v };
            case 2 -> new double[] { u, v, 0 };
            case 3 -> new double[] { u, v, 1 };
            case 4 -> new double[] { 0, v, u };
            default -> new double[] { 1, v, u };
        };
    }

    /**
     * Whether eyes at (ex, ey, ez) see the point on the block's face: the face is turned to them, the point is within
     * {@code reach}, and nothing but the block itself stops a look at it. With {@code liquids} a liquid source stops
     * the look, as it stops a bucket's (that is how a liquid is seen); without, liquids are looked through, as the
     * crosshair does. Flowing liquid never stops it.
     */
    public static boolean sees(World w, double ex, double ey, double ez, int x, int y, int z, int face, double[] at,
        double reach, boolean liquids) {
        double[] target = rayTarget(ex, ey, ez, x, y, z, face, at, reach);
        if (target == null) return false;
        MovingObjectPosition mo = w.func_147447_a(
            Vec3.createVectorHelper(ex, ey, ez),
            Vec3.createVectorHelper(target[0], target[1], target[2]),
            liquids,
            false,
            false);
        if (mo == null || mo.typeOfHit != MovingObjectPosition.MovingObjectType.BLOCK) return true;
        return mo.blockX == x && mo.blockY == y && mo.blockZ == z;
    }

    /**
     * Endpoint of a look ray from {@code (ex, ey, ez)} through {@code (x, y, z) + at} on {@code face}, pushed a little
     * way into {@code (x, y, z)} without leaving that cell so thin blocks (such as pipes whose 3x3 tool grid spans the
     * full 0..1 face) are not falsely occluded by a neighbour behind them. Null when out of reach or turned away.
     */
    static double[] rayTarget(double ex, double ey, double ez, int x, int y, int z, int face, double[] at,
        double reach) {
        int axis = face < 2 ? 1 : face < 4 ? 2 : 0;
        double ax = at[0], ay = at[1], az = at[2];
        if (at[axis] == (face & 1)) {
            if (axis != 0) ax = Math.max(1.0e-3, Math.min(1.0 - 1.0e-3, ax));
            if (axis != 1) ay = Math.max(1.0e-3, Math.min(1.0 - 1.0e-3, ay));
            if (axis != 2) az = Math.max(1.0e-3, Math.min(1.0 - 1.0e-3, az));
        }
        double px = x + ax, py = y + ay, pz = z + az;
        // The face turned to the eyes.
        double dx = ex - px, dy = ey - py, dz = ez - pz;
        if (dx * Cells.SIDES[face][0] + dy * Cells.SIDES[face][1] + dz * Cells.SIDES[face][2] <= 0.05) return null;
        double d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > reach * reach) return null;
        double len = Math.sqrt(d2);
        if (len < 1.0e-3) return null;
        double ux = -dx / len, uy = -dy / len, uz = -dz / len;
        double exit = Math.min(cellExit(ax, ux), Math.min(cellExit(ay, uy), cellExit(az, uz)));
        if (exit <= 1.0e-6) return null;
        double step = Math.min(0.3, exit * 0.5);
        return new double[] {
            clampInCell(x, px + ux * step),
            clampInCell(y, py + uy * step),
            clampInCell(z, pz + uz * step)
        };
    }

    /** Distance along {@code u} from {@code a} (0..1) to the boundary of the unit cell. */
    private static double cellExit(double a, double u) {
        if (u > 1.0e-9) return (1.0 - a) / u;
        if (u < -1.0e-9) return a / -u;
        return a > 0.0 && a < 1.0 ? Double.POSITIVE_INFINITY : 0.0;
    }

    private static double clampInCell(int cell, double coord) {
        return Math.max(cell + 1.0e-5, Math.min(cell + 1.0 - 1.0e-5, coord));
    }

    /** The faces to try, the one asked for alone or all of them (the top first: that is where a liquid is seen). */
    private static int[] faces(int side) {
        return side >= 0 ? new int[] { side } : new int[] { 1, 2, 3, 4, 5, 0 };
    }

    /**
     * A point of the block that the player sees from where it stands, within the crosshair's reach: {face, x, y, z}
     * with x, y, z each 0..1 from the block's lowest corner. {@code hit} given: that point only. Null when none.
     */
    public static double[] lookPoint(EntityPlayerMP p, int x, int y, int z, int side, float[] hit, boolean liquids) {
        double ex = p.posX, ey = p.posY + p.getEyeHeight(), ez = p.posZ;
        // A liquid: a point past which the crosshair lands on a block (the bottom under it, the wall behind it), when
        // there is one. A player looks there, so the click goes to a block: some items take a liquid only from a
        // click on a block (an IC2 cell), none from a click at nothing.
        double[] seenOnly = null;
        for (int face : faces(side)) {
            if (hit != null) {
                double[] at = { hit[0], hit[1], hit[2] };
                if (sees(p.worldObj, ex, ey, ez, x, y, z, face, at, CROSSHAIR_REACH, liquids)) return new double[] { face, at[0], at[1], at[2] };
                continue;
            }
            for (float[] uv : liquids ? LIQUID_POINTS : POINTS) {
                double[] at = point(face, uv[0], uv[1]);
                if (!sees(p.worldObj, ex, ey, ez, x, y, z, face, at, CROSSHAIR_REACH, liquids)) continue;
                double[] r = { face, at[0], at[1], at[2] };
                if (!liquids || landsOnBlock(p.worldObj, ex, ey, ez, x + at[0], y + at[1], z + at[2])) return r;
                if (seenOnly == null) seenOnly = r;
            }
        }
        return seenOnly;
    }

    /** Whether the crosshair, looking from the eyes at that point, lands on a block within reach (liquids looked through). */
    private static boolean landsOnBlock(World w, double ex, double ey, double ez, double px, double py, double pz) {
        double dx = px - ex, dy = py - ey, dz = pz - ez;
        double len = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (len < 1.0e-3) return false;
        // A little short of the full reach: the look is set from yaw and pitch, which round.
        double k = (CROSSHAIR_REACH - 0.05) / len;
        MovingObjectPosition mo = w.func_147447_a(
            Vec3.createVectorHelper(ex, ey, ez),
            Vec3.createVectorHelper(ex + dx * k, ey + dy * k, ez + dz * k),
            false,
            false,
            false);
        return mo != null && mo.typeOfHit == MovingObjectPosition.MovingObjectType.BLOCK;
    }

    /** First native crosshair hit on an allowed face. A covered machine must be opened from the face that
     * is actually visible, not merely a side whose half-space contains the player. No trial clicks. */
    private static MovingObjectPosition visibleFace(World w, double ex, double ey, double ez, int x, int y, int z,
        int mask, double reach) {
        if (Reach.distanceSq(ex, ey, ez, x, y, z) > reach * reach) return null;
        for (int face = 0; face < 6; face++) {
            if ((mask & (1 << face)) == 0) continue;
            for (float[] uv : POINTS) {
                double[] at = point(face, uv[0], uv[1]);
                double dx = x + at[0] - ex, dy = y + at[1] - ey, dz = z + at[2] - ez;
                if (dx * Cells.SIDES[face][0] + dy * Cells.SIDES[face][1] + dz * Cells.SIDES[face][2] >= 0) break;
                double scale = reach / Math.sqrt(dx * dx + dy * dy + dz * dz);
                // The 1.7 ray tracer advances its start vector while traversing cells. Each ray needs its own eye.
                Vec3 eye = Vec3.createVectorHelper(ex, ey, ez);
                MovingObjectPosition hit = w.func_147447_a(eye, eye.addVector(dx * scale, dy * scale, dz * scale), false, false, false);
                if (hit != null && hit.typeOfHit == MovingObjectPosition.MovingObjectType.BLOCK && hit.blockX == x
                    && hit.blockY == y && hit.blockZ == z && hit.sideHit == face) return hit;
            }
        }
        return null;
    }

    public static MovingObjectPosition visibleFace(EntityPlayerMP p, int x, int y, int z, int mask) {
        return visibleFace(p.worldObj, p.posX, p.posY + p.getEyeHeight(), p.posZ, x, y, z, mask, CROSSHAIR_REACH);
    }

    public static Goal seeingFaces(final World world, final int x, final int y, final int z, final int mask) {
        final Goal near = Goal.reach(x, y, z, false);
        return new Goal() {
            @Override
            public boolean reached(EntityPlayerMP p) { return visibleFace(p, x, y, z, mask) != null; }
            @Override
            public boolean reached(int sx, int sy, int sz) {
                return visibleFace(world, sx + 0.5, sy + Reach.EYE_HEIGHT, sz + 0.5, x, y, z, mask, Reach.PLANNING_REACH) != null;
            }
            @Override
            public double heuristic(int sx, int sy, int sz) { return near.heuristic(sx, sy, sz); }
        };
    }

    /** Somewhere to stand from which a face of the block is seen (its middle), within reach. */
    public static Goal seeing(final World w, final int x, final int y, final int z, final int side, final boolean liquids) {
        return seeing(w, x, y, z, side, liquids, null);
    }

    public static Goal seeing(final World w, final int x, final int y, final int z, final int side, final boolean liquids,
        final float[] hit) {
        final double[] target = hit == null ? null : new double[] { hit[0], hit[1], hit[2] };
        return new Goal.Beside(x, y, z) {

            @Override
            public boolean reached(EntityPlayerMP p) {
                return lookPoint(p, x, y, z, side, hit, liquids) != null;
            }

            @Override
            protected boolean from(int sx, int sy, int sz) {
                double ex = sx + 0.5, ey = sy + Reach.EYE_HEIGHT, ez = sz + 0.5;
                for (int face : faces(side)) {
                    double[] at = target != null ? target : point(face, 0.5F, 0.5F);
                    if (sees(w, ex, ey, ez, x, y, z, face, at, Reach.PLANNING_REACH, liquids)) return true;
                }
                return false;
            }
        };
    }
}
