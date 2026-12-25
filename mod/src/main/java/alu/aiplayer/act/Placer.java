package alu.aiplayer.act;

import java.util.ArrayList;
import java.util.List;

import net.minecraft.block.Block;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.item.ItemStack;
import net.minecraft.util.AxisAlignedBB;
import net.minecraft.util.MathHelper;
import net.minecraft.world.World;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Motion;
import alu.aiplayer.nav.Goal;
import alu.aiplayer.nav.NavWorld;
import alu.aiplayer.util.Names;

/**
 * Places one block from the inventory by right-clicking a neighbouring block's face, as a player must: there has
 * to be something to click on, within reach, and the bot may not be standing in the way.
 */
public final class Placer {

    private Placer() {}

    public enum Result {
        PLACED,
        /** The cell already holds a block. */
        OCCUPIED,
        NO_ITEM,
        /** No neighbouring block to place against. */
        NO_SUPPORT,
        OUT_OF_REACH,
        /** The bot itself stands in the cell. */
        IN_THE_WAY,
        /** The click went through but no block appeared (protection, another entity, a block that refuses). */
        REJECTED,
        /** It has to come out as a given meta, and no click in this cell can give that (see {@link Facing#why}). */
        NO_WAY,
        /** Placed, but it came out as another meta than the one wanted ({@link Facing#got}). */
        WRONG,
        /** A way is in reach from the middle of the bot's own cell, not from where it stands in it. */
        OFF_CENTRE
    }

    /** What a placement that must come out as a given meta has to say beyond its result. */
    public static final class Facing {

        /** Why it cannot be done here (NO_WAY, NO_SUPPORT, and WRONG when the block could not be foreseen). */
        public String why;
        /** The meta it came out as (WRONG). */
        public int got = -1;
    }

    // Neighbour offsets in the order they are tried, and the face of that neighbour that looks at the cell.
    private static final int[][] NEIGHBOURS = { { 0, -1, 0, 1 }, { 0, 0, -1, 3 }, { 0, 0, 1, 2 }, { -1, 0, 0, 5 },
        { 1, 0, 0, 4 }, { 0, 1, 0, 0 } };

    /** Whether a block could be placed in the cell. Cells in chunks that are not loaded count as occupied. */
    public static boolean isReplaceable(World w, int x, int y, int z) {
        if (y < 0 || y > 255 || !w.blockExists(x, y, z)) return false;
        Block b = w.getBlock(x, y, z);
        return b.isAir(w, x, y, z) || b.isReplaceable(w, x, y, z);
    }

    /** Whether some neighbour offers a face to place against. */
    public static boolean hasSupport(World w, int x, int y, int z) {
        for (int[] n : NEIGHBOURS) {
            if (!isReplaceable(w, x + n[0], y + n[1], z + n[2])) return true;
        }
        return false;
    }

    /** Whether a cell beside this one is still empty: a block to place against may yet come to stand there. */
    public static boolean lacksNeighbour(World w, int x, int y, int z) {
        for (int[] n : NEIGHBOURS) {
            if (isReplaceable(w, x + n[0], y + n[1], z + n[2])) return true;
        }
        return false;
    }

    public static boolean bodyIntersects(EntityPlayerMP p, int x, int y, int z) {
        return p.boundingBox.intersectsWith(AxisAlignedBB.getBoundingBox(x, y, z, x + 1, y + 1, z + 1));
    }

    /**
     * Places one block so that it comes out with meta {@code want}: picks a face to click and the point on it, and
     * the look, that give that meta (see {@link Orientation}), and clicks it if the bot stands where that look is
     * its own. OUT_OF_REACH means a way exists from somewhere else ({@link #facingGoal}). A block whose placing
     * code the body cannot foresee is placed the usual way and checked afterwards.
     */
    public static Result placeAs(Bot bot, int x, int y, int z, ItemFilter item, int want, Facing out) {
        EntityPlayerMP p = bot.player();
        World w = p.worldObj;
        if (!w.blockExists(x, y, z)) return Result.OUT_OF_REACH;
        if (!isReplaceable(w, x, y, z)) return Result.OCCUPIED;
        int slot = Inventories.find(p, item);
        if (slot < 0) return Result.NO_ITEM;
        ItemStack stack = p.inventory.mainInventory[slot];
        Block b = Orientation.blockOf(stack.getItem());
        Orientation.Rule r = b == null ? Orientation.Rule.UNKNOWN : Orientation.rule(b);
        if (r == Orientation.Rule.UNKNOWN) {
            out.why = b == null ? "it is placed by an item that is not a plain block item, which the body cannot foresee"
                : "which way it comes out is decided by its own placing code (" + Orientation.placedByClass(b)
                    .getName() + "), which the body cannot foresee";
            Result plain = place(bot, x, y, z, item);
            return plain == Result.PLACED ? checked(w, x, y, z, want, out) : plain;
        }
        List<Orientation.Way> present = present(w, x, y, z, stack, b, r, want, out);
        if (present == null) return Result.NO_WAY;
        if (present.isEmpty()) return Result.NO_SUPPORT;
        if (bodyIntersects(p, x, y, z)) return Result.IN_THE_WAY;
        for (Orientation.Way way : present) {
            if (!Orientation.stanceGives(w, b, r, way, x, y, z, p.posX, p.posY, p.posZ, want, Reach.BLOCK_REACH)) continue;
            Inventories.hold(bot, slot);
            click(bot, way.sx, way.sy, way.sz, way.side, way.hx, way.hy, way.hz);
            if (isReplaceable(w, x, y, z)) return Result.REJECTED;
            return checked(w, x, y, z, want, out);
        }
        double cx = MathHelper.floor_double(p.posX) + 0.5, cz = MathHelper.floor_double(p.posZ) + 0.5;
        for (Orientation.Way way : present) {
            if (Orientation.stanceGives(w, b, r, way, x, y, z, cx, p.posY, cz, want, Reach.BLOCK_REACH)) return Result.OFF_CENTRE;
        }
        return Result.OUT_OF_REACH;
    }

    private static Result checked(World w, int x, int y, int z, int want, Facing out) {
        out.got = w.getBlockMetadata(x, y, z);
        return out.got == want ? Result.PLACED : Result.WRONG;
    }

    /**
     * The clicks that can give {@code want} and have a block to click on now. Null when no click in this cell can
     * give it (why in {@code out}); empty when the blocks to click on are missing (why in {@code out}).
     */
    private static List<Orientation.Way> present(World w, int x, int y, int z, ItemStack stack, Block b,
        Orientation.Rule r, int want, Facing out) {
        int placedMeta;
        try {
            placedMeta = Orientation.placedMeta(stack.getItem(), stack.getItemDamage());
        } catch (Throwable t) {
            placedMeta = 0;
        }
        List<Orientation.Way> all = Orientation.ways(w, x, y, z, b, placedMeta);
        List<Orientation.Way> giving = new ArrayList<>();
        for (Orientation.Way way : all) if (Orientation.canGive(r, way, want)) giving.add(way);
        String what = Names.itemId(stack.getItem()) + ":" + stack.getItemDamage();
        if (giving.isEmpty()) {
            out.why = "no click gives /" + want
                + " with "
                + what
                + ": placed in this cell it comes out as "
                + Orientation.metas(Orientation.allOutcomes(r, all));
            // A block that hangs on its neighbour (a ladder, a torch on a wall) comes out by what stands beside
            // it: while a cell beside it is still empty, the block that would give the meta may only be missing.
            if (!lacksNeighbour(w, x, y, z)) return null;
            out.why += " as things stand, and a block it could go against is missing beside it";
            return new ArrayList<>();
        }
        List<Orientation.Way> present = new ArrayList<>();
        boolean joins = false;
        for (Orientation.Way way : giving) {
            if (isReplaceable(w, way.sx, way.sy, way.sz)) continue;
            // Clicking the top or bottom of a slab of the same kind makes the two one double slab instead.
            if (way.side <= 1 && Orientation.joinsSlab(stack.getItem(), w.getBlock(way.sx, way.sy, way.sz))) {
                joins = true;
                continue;
            }
            present.add(way);
        }
        if (present.isEmpty()) {
            out.why = "to come out as /" + want
                + " it has to be placed by clicking "
                + Orientation.facesFor(r, giving, x, y, z, want)
                + "; there is no such block there"
                + (joins ? " (the slab of the same kind there would only be made a double slab by that click)" : "");
        }
        return present;
    }

    /**
     * Where to stand to place a block that must come out as {@code want}: in reach of a face that gives it, looking
     * the way that gives it, and out of the cell. Null when there is no such way here.
     */
    public static Goal facingGoal(World w, final int x, final int y, final int z, ItemStack stack, final int want) {
        final Block b = Orientation.blockOf(stack.getItem());
        if (b == null) return null;
        final Orientation.Rule r = Orientation.rule(b);
        if (r == Orientation.Rule.UNKNOWN) return null;
        final List<Orientation.Way> present = present(w, x, y, z, stack, b, r, want, new Facing());
        if (present == null || present.isEmpty()) return null;
        final World world = w;
        return new Goal() {

            @Override
            public boolean reached(int sx, int sy, int sz) {
                if (sx == x && sz == z && (sy == y || sy + 1 == y)) return false;
                for (Orientation.Way way : present) {
                    if (Orientation.stanceGives(world, b, r, way, x, y, z, sx + 0.5, sy, sz + 0.5, want, Reach.PLANNING_REACH)) return true;
                }
                return false;
            }

            @Override
            public double heuristic(int sx, int sy, int sz) {
                int flat = Math.max(0, Math.abs(sx - x) + Math.abs(sz - z) - 4);
                int dy = y - sy;
                int vert = dy > 5 ? dy - 5 : (dy < -3 ? -3 - dy : 0);
                return flat * 4.7 + vert * 6.0;
            }
        };
    }

    /**
     * The cell a right-click with a block item on that face of that block puts the block into, as the game picks it:
     * the clicked block itself when it gives way (tall grass, a thin snow layer, vines), else the cell on that face.
     */
    public static int[] targetOfClick(World w, int x, int y, int z, int side) {
        Block clicked = w.getBlock(x, y, z);
        if ((clicked == net.minecraft.init.Blocks.snow_layer && (w.getBlockMetadata(x, y, z) & 7) < 1)
            || clicked == net.minecraft.init.Blocks.vine
            || clicked == net.minecraft.init.Blocks.tallgrass
            || clicked == net.minecraft.init.Blocks.deadbush
            || clicked.isReplaceable(w, x, y, z)) return new int[] { x, y, z };
        int[][] off = { { 0, -1, 0 }, { 0, 1, 0 }, { 0, 0, -1 }, { 0, 0, 1 }, { -1, 0, 0 }, { 1, 0, 0 } };
        int s = side < 0 || side > 5 ? 1 : side;
        return new int[] { x + off[s][0], y + off[s][1], z + off[s][2] };
    }

    /**
     * Why a block item held in the hand did not go into the cell a click on that face aimed at, by the checks the
     * game itself makes before placing it, in its order; null when the item is not a plain block item. Called when
     * the cell did not change.
     */
    public static String whyNotPlaced(Bot bot, ItemStack stack, int x, int y, int z, int side) {
        EntityPlayerMP p = bot.player();
        World w = p.worldObj;
        Block b = stack == null ? null : Orientation.blockOf(stack.getItem());
        if (b == null) return null;
        String cell = "(" + x + "," + y + "," + z + ")";
        if (y < 0 || y > 255) return "the cell " + cell + " is outside the world's height";
        if (!w.blockExists(x, y, z)) return "the cell " + cell + " is not loaded";
        if (stack.stackSize <= 0) return "the hand was empty when it clicked";
        if (!p.canPlayerEdit(x, y, z, side, stack)) return "the game does not let the bot change blocks there (it may not edit them)";
        if (y == 255 && b.getMaterial()
            .isSolid()) return "a solid block cannot go at y 255, the top of the world";
        Block there = w.getBlock(x, y, z);
        if (!there.isReplaceable(w, x, y, z)) {
            return "the cell the block would go into, " + cell
                + ", is taken by "
                + Names.blockId(there)
                + "/"
                + w.getBlockMetadata(x, y, z)
                + " \""
                + alu.aiplayer.world.WorldQueries.blockName(there, w.getBlockMetadata(x, y, z))
                + "\"";
        }
        AxisAlignedBB box = null;
        try {
            box = b.getCollisionBoundingBoxFromPool(w, x, y, z);
        } catch (Throwable t) {
            // a block that cannot say how big it is
        }
        if (box != null && box.intersectsWith(p.boundingBox)) {
            return "the bot itself stands in the cell " + cell
                + ": a block does not go where the one placing it stands; step out of the cell first";
        }
        if (box != null) {
            List<String> who = new ArrayList<>();
            for (Object o : w.getEntitiesWithinAABBExcludingEntity(null, box)) {
                net.minecraft.entity.Entity e = (net.minecraft.entity.Entity) o;
                // The one placing it does not count, as in the game's own check.
                if (e.isDead || !e.preventEntitySpawning || e == p) continue;
                String name = e.getCommandSenderName();
                if (!who.contains(name)) who.add(name);
            }
            if (!who.isEmpty()) return "something stands in the cell " + cell + ": " + String.join(", ", who);
        }
        boolean fits;
        try {
            fits = b.canReplace(w, x, y, z, side, stack);
        } catch (Throwable t) {
            fits = true;
        }
        if (!fits) {
            return "the block's own rule says it cannot stand in " + cell
                + " placed against that face (some blocks need a solid block behind them, or a certain ground)";
        }
        if (bot.placementWasRefused() || bot.serverRefusal() != null) return bot.refused("placing it");
        return "the game made all its checks and the cell did not change; nothing the body can see says why";
    }

    /**
     * The look a click that gives {@code want} needs, in words ("looking south, so standing north of the point
     * clicked"); null when the look does not matter for it.
     */
    public static String lookNeeded(World w, int x, int y, int z, ItemStack stack, int want) {
        Block b = Orientation.blockOf(stack.getItem());
        if (b == null) return null;
        Orientation.Rule r = Orientation.rule(b);
        if (r == Orientation.Rule.UNKNOWN) return null;
        List<Orientation.Way> present = present(w, x, y, z, stack, b, r, want, new Facing());
        if (present == null || present.isEmpty()) return null;
        java.util.TreeSet<Integer> looks = new java.util.TreeSet<>();
        for (Orientation.Way way : present) {
            if (!Orientation.readsLook(r, way.m0)) return null;
            for (int q = 0; q < 4; q++) {
                if (Orientation.apply(r, way.m0, w, b, x, y, z, 1.0e6, 0, 1.0e6, q * 90.0F) == want) looks.add(q);
            }
        }
        if (looks.isEmpty()) return null;
        String[] look = { "south", "west", "north", "east" };
        String[] stand = { "north", "east", "south", "west" };
        List<String> a = new ArrayList<>(), s = new ArrayList<>();
        for (int q : looks) {
            a.add(look[q]);
            s.add(stand[q]);
        }
        return "looking " + String.join(" or ", a) + " as it clicks, so standing " + String.join(" or ", s) + " of the point it clicks";
    }

    /** Right-clicks a face to place against, as a player does: looking at the point, sneaking past its screen. */
    private static void click(Bot bot, int sx, int sy, int sz, int side, float hx, float hy, float hz) {
        EntityPlayerMP p = bot.player();
        Motion.face(p, sx + hx, sy + hy, sz + hz);
        boolean wasSneaking = p.isSneaking();
        p.setSneaking(true);
        try {
            bot.conn()
                .useOnBlock(sx, sy, sz, side, hx, hy, hz);
        } finally {
            p.setSneaking(wasSneaking);
        }
        bot.conn()
            .swingArm();
    }

    // ---- placing against a chosen neighbour, with a chosen look ------------------------------------------------

    /** The neighbours a block can be placed against, as {@code against} names them, in the order of NEIGHBOURS. */
    public static final String[] AGAINST = { "below", "north", "south", "west", "east", "above" };
    /** The ways a look can go, as {@code look} names them: the block sides, 0 down to 5 east. */
    public static final String[] LOOKS = { "down", "up", "north", "south", "west", "east" };

    /** Past this pitch a look counts as up or down, and no longer as one of the four ways round. */
    private static final double STEEP = 65.0;
    private static final double PITCH_MARGIN = 5.0;
    /** Where on a face a click may land: the middle first, then towards its corners. */
    private static final float[] ON_FACE = { 0.5F, 0.15F, 0.85F };

    /**
     * Which way eyes at one point look at another: a block side, 0 down to 5 east; -1 when the look is too near
     * the line between two of them to count on.
     */
    static int lookFrom(double ex, double ey, double ez, double tx, double ty, double tz) {
        double dx = tx - ex, dy = ty - ey, dz = tz - ez;
        double flat = Math.sqrt(dx * dx + dz * dz);
        double pitch = -Math.atan2(dy, flat) * 180.0 / Math.PI;
        if (pitch >= STEEP + PITCH_MARGIN) return 0;
        if (pitch <= -STEEP - PITCH_MARGIN) return 1;
        if (Math.abs(pitch) > STEEP - PITCH_MARGIN || flat < 0.3) return -1;
        double yaw = Math.atan2(-dx, dz) * 180.0 / Math.PI;
        yaw = ((yaw % 360.0) + 360.0) % 360.0;
        double inQuarter = (yaw + 45.0) % 90.0;
        if (inQuarter < Orientation.YAW_MARGIN || inQuarter > 90.0 - Orientation.YAW_MARGIN) return -1;
        // Yaw 0 looks south, 90 west, 180 north, 270 east.
        return new int[] { 3, 4, 2, 5 }[(int) ((yaw + 45.0) / 90.0) & 3];
    }

    /** The blocks beside the cell that stand and may be clicked: {x, y, z, side}; only {@code against} if given. */
    private static List<int[]> supports(World w, int x, int y, int z, int against) {
        List<int[]> out = new ArrayList<>();
        for (int i = 0; i < NEIGHBOURS.length; i++) {
            if (against >= 0 && i != against) continue;
            int[] n = NEIGHBOURS[i];
            if (!isReplaceable(w, x + n[0], y + n[1], z + n[2])) out.add(new int[] { x + n[0], y + n[1], z + n[2], n[3] });
        }
        return out;
    }

    /**
     * The point on a face of one of the blocks to click from which eyes at the given feet position reach it, see
     * that face, and look the wanted way (-1: any): {index of the block, hx, hy, hz}; null when there is none.
     */
    private static float[] clickFrom(List<int[]> supports, double px, double feetY, double pz, int look, double reach) {
        double ex = px, ey = feetY + Reach.EYE_HEIGHT, ez = pz;
        for (int i = 0; i < supports.size(); i++) {
            int[] s = supports.get(i);
            int side = s[3];
            // The eyes have to be on the side of the block that face looks at.
            double out = side == 0 ? s[1] - ey : side == 1 ? ey - (s[1] + 1) : side == 2 ? s[2] - ez
                : side == 3 ? ez - (s[2] + 1) : side == 4 ? s[0] - ex : ex - (s[0] + 1);
            if (out <= 0) continue;
            for (float a : ON_FACE) {
                for (float b : ON_FACE) {
                    float hx = side >= 4 ? (side == 4 ? 0F : 1F) : a;
                    float hy = side <= 1 ? (side == 0 ? 0F : 1F) : (side >= 4 ? a : b);
                    float hz = side == 2 || side == 3 ? (side == 2 ? 0F : 1F) : b;
                    double tx = s[0] + hx, ty = s[1] + hy, tz = s[2] + hz;
                    double dx = tx - ex, dy = ty - ey, dz = tz - ez;
                    if (dx * dx + dy * dy + dz * dz > reach * reach) continue;
                    if (look >= 0 && lookFrom(ex, ey, ez, tx, ty, tz) != look) continue;
                    return new float[] { i, hx, hy, hz };
                }
            }
        }
        return null;
    }

    /**
     * Places one block by clicking the neighbour named by {@code against} (an index in {@link #AGAINST}; -1: any
     * that stands) while looking the way named by {@code look} (an index in {@link #LOOKS}; -1: any): what a
     * player chooses when a block takes its facing from the look, or its first connection from the face clicked.
     * OUT_OF_REACH means it can be done from somewhere else ({@link #clickGoal}).
     */
    public static Result placeBy(Bot bot, int x, int y, int z, ItemFilter item, int against, int look, Facing out) {
        EntityPlayerMP p = bot.player();
        World w = p.worldObj;
        if (!w.blockExists(x, y, z)) return Result.OUT_OF_REACH;
        if (!isReplaceable(w, x, y, z)) return Result.OCCUPIED;
        int slot = Inventories.find(p, item);
        if (slot < 0) return Result.NO_ITEM;
        List<int[]> supports = supports(w, x, y, z, against);
        if (supports.isEmpty()) {
            if (against >= 0) out.why = "the block " + AGAINST[against] + " it, which it was to be placed against, is not there";
            return Result.NO_SUPPORT;
        }
        if (bodyIntersects(p, x, y, z)) return Result.IN_THE_WAY;
        float[] c = clickFrom(supports, p.posX, p.posY, p.posZ, look, Reach.BLOCK_REACH);
        if (c == null) {
            double cx = MathHelper.floor_double(p.posX) + 0.5, cz = MathHelper.floor_double(p.posZ) + 0.5;
            return clickFrom(supports, cx, p.posY, cz, look, Reach.BLOCK_REACH) != null ? Result.OFF_CENTRE : Result.OUT_OF_REACH;
        }
        int[] s = supports.get((int) c[0]);
        Inventories.hold(bot, slot);
        click(bot, s[0], s[1], s[2], s[3], c[1], c[2], c[3]);
        return isReplaceable(w, x, y, z) ? Result.REJECTED : Result.PLACED;
    }

    /**
     * Whether a body could stand anywhere within reach for {@link #placeBy}: a cell with room for feet and head from
     * which the click reaches and the look is the wanted one. Whether there is a way to that cell is the walk's to
     * find; false here means no walk can help.
     */
    public static boolean roomToClick(World w, int x, int y, int z, int against, int look) {
        List<int[]> supports = supports(w, x, y, z, against);
        if (supports.isEmpty()) return false;
        int r = (int) Math.ceil(Reach.PLANNING_REACH) + 1;
        for (int sy = y - r; sy <= y + r; sy++) {
            if (sy < 0 || sy > 254) continue;
            for (int sx = x - r; sx <= x + r; sx++) {
                for (int sz = z - r; sz <= z + r; sz++) {
                    if (sx == x && sz == z && (sy == y || sy + 1 == y)) continue;
                    if (clickFrom(supports, sx + 0.5, sy, sz + 0.5, look, Reach.PLANNING_REACH) == null) continue;
                    if (!w.blockExists(sx, sy, sz)) continue;
                    // Standing on the block below, or half a block up on a slab or the like in the cell itself.
                    if (roomFor(w, sx, sy + 1, sz) && (roomFor(w, sx, sy, sz) || low(w, sx, sy, sz) && roomFor(w, sx, sy + 2, sz))) return true;
                }
            }
        }
        return false;
    }

    /** What the cells a click for {@link #placeBy} could be made from offer a body to stand on. */
    public static final class Footing {

        /** How many cells there are with the eyes in reach of the face and the wanted look. */
        public int cells;
        /** The lowest and the highest height of the feet among them. */
        public int lowest = Integer.MAX_VALUE, highest = Integer.MIN_VALUE;
        /** One of them has a floor: a whole block under it, a slab in it, water to float in, or a ladder to hold on to. */
        public boolean any;
    }

    /**
     * Whether any cell the click for {@link #placeBy} could be made from has a floor, by the classes the walk's search
     * stands on. It asks for the floor only, not for room: what stands in a cell with a floor a walk may dig away, but
     * no walk ends where there is none. Stops at the first cell that has one.
     */
    public static Footing footingToClick(World w, EntityPlayerMP who, int x, int y, int z, int against, int look) {
        Footing f = new Footing();
        List<int[]> supports = supports(w, x, y, z, against);
        if (supports.isEmpty()) return f;
        int r = (int) Math.ceil(Reach.PLANNING_REACH) + 1;
        for (int sy = y - r; sy <= y + r; sy++) {
            if (sy < 0 || sy > 254) continue;
            for (int sx = x - r; sx <= x + r; sx++) {
                for (int sz = z - r; sz <= z + r; sz++) {
                    if (sx == x && sz == z && (sy == y || sy + 1 == y)) continue;
                    if (clickFrom(supports, sx + 0.5, sy, sz + 0.5, look, Reach.PLANNING_REACH) == null) continue;
                    if (!w.blockExists(sx, sy, sz)) continue;
                    f.cells++;
                    f.lowest = Math.min(f.lowest, sy);
                    f.highest = Math.max(f.highest, sy);
                    byte feet = NavWorld.classify(w, sx, sy, sz, who);
                    if (feet == NavWorld.SLAB || feet == NavWorld.WATER
                        || feet == NavWorld.CLIMB
                        || NavWorld.classify(w, sx, sy - 1, sz, who) == NavWorld.SOLID) {
                        f.any = true;
                        return f;
                    }
                }
            }
        }
        return f;
    }

    /** Whether nothing in the cell stops a body. */
    private static boolean roomFor(World w, int x, int y, int z) {
        return w.getBlock(x, y, z)
            .getCollisionBoundingBoxFromPool(w, x, y, z) == null;
    }

    /** Whether what is in the cell is at most half a block high: something to stand on, not to stand in. */
    private static boolean low(World w, int x, int y, int z) {
        AxisAlignedBB box = w.getBlock(x, y, z)
            .getCollisionBoundingBoxFromPool(w, x, y, z);
        return box != null && box.maxY <= y + 0.5;
    }

    /** Where to stand for {@link #placeBy}; null when the block to click is not there. */
    public static Goal clickGoal(World w, final int x, final int y, final int z, int against, final int look) {
        final List<int[]> supports = supports(w, x, y, z, against);
        if (supports.isEmpty()) return null;
        return new Goal() {

            @Override
            public boolean reached(EntityPlayerMP p) {
                return !bodyIntersects(p, x, y, z)
                    && clickFrom(supports, p.posX, p.posY, p.posZ, look, Reach.BLOCK_REACH) != null;
            }

            @Override
            public boolean reached(int sx, int sy, int sz) {
                if (sx == x && sz == z && (sy == y || sy + 1 == y)) return false;
                return clickFrom(supports, sx + 0.5, sy, sz + 0.5, look, Reach.PLANNING_REACH) != null;
            }

            @Override
            public double heuristic(int sx, int sy, int sz) {
                int flat = Math.max(0, Math.abs(sx - x) + Math.abs(sz - z) - 4);
                int dy = y - sy;
                int vert = dy > 5 ? dy - 5 : (dy < -3 ? -3 - dy : 0);
                return flat * 4.7 + vert * 6.0;
            }
        };
    }

    /**
     * Whether a try at placing the block from where the bot stands settles the cell without a walk: the block goes
     * in, or the try finds out at once why it cannot (nothing to click on, nothing to place, no click that gives
     * {@code want}). False while a block to click on exists and is out of reach, or the bot stands in the cell.
     */
    public static boolean settlesFromHere(Bot bot, int x, int y, int z, ItemFilter item, int want, int against,
        int look) {
        EntityPlayerMP p = bot.player();
        World w = p.worldObj;
        if (!w.blockExists(x, y, z)) return false;
        if (!isReplaceable(w, x, y, z)) return true;
        int slot = item == null ? -1 : Inventories.find(p, item);
        if (slot < 0) return true;
        if (against >= 0 || look >= 0) {
            List<int[]> supports = supports(w, x, y, z, against);
            if (supports.isEmpty()) return true;
            return !bodyIntersects(p, x, y, z)
                && clickFrom(supports, p.posX, p.posY, p.posZ, look, Reach.BLOCK_REACH) != null;
        }
        if (want >= 0) {
            ItemStack stack = p.inventory.mainInventory[slot];
            Block b = Orientation.blockOf(stack.getItem());
            Orientation.Rule r = b == null ? Orientation.Rule.UNKNOWN : Orientation.rule(b);
            if (r != Orientation.Rule.UNKNOWN) {
                List<Orientation.Way> present = present(w, x, y, z, stack, b, r, want, new Facing());
                if (present == null || present.isEmpty()) return true;
                if (bodyIntersects(p, x, y, z)) return false;
                for (Orientation.Way way : present) {
                    if (Orientation.stanceGives(w, b, r, way, x, y, z, p.posX, p.posY, p.posZ, want, Reach.BLOCK_REACH)) return true;
                }
                return false;
            }
        }
        boolean sawSupport = false;
        for (int[] n : NEIGHBOURS) {
            int nx = x + n[0], ny = y + n[1], nz = z + n[2];
            if (isReplaceable(w, nx, ny, nz)) continue;
            sawSupport = true;
            if (Reach.canReach(p, nx, ny, nz)) return !bodyIntersects(p, x, y, z);
        }
        return !sawSupport;
    }

    /**
     * Where to stand to place a block in the cell: out of it, and in reach of a block beside it to click on. Null
     * when the cell has no such block yet.
     */
    public static Goal supportGoal(World w, final int x, final int y, final int z) {
        final List<int[]> supports = new ArrayList<>();
        for (int[] n : NEIGHBOURS) {
            if (!isReplaceable(w, x + n[0], y + n[1], z + n[2])) supports.add(new int[] { x + n[0], y + n[1], z + n[2] });
        }
        if (supports.isEmpty()) return null;
        return new Goal() {

            @Override
            public boolean reached(EntityPlayerMP p) {
                if (bodyIntersects(p, x, y, z)) return false;
                for (int[] s : supports) if (Reach.canReach(p, s[0], s[1], s[2])) return true;
                return false;
            }

            @Override
            public boolean reached(int sx, int sy, int sz) {
                if (sx == x && sz == z && (sy == y || sy + 1 == y)) return false;
                for (int[] s : supports) {
                    if (Reach.canPlanReachFrom(sx + 0.5, sy, sz + 0.5, s[0], s[1], s[2])) return true;
                }
                return false;
            }

            @Override
            public double heuristic(int sx, int sy, int sz) {
                int flat = Math.max(0, Math.abs(sx - x) + Math.abs(sz - z) - 4);
                int dy = y - sy;
                int vert = dy > 5 ? dy - 5 : (dy < -3 ? -3 - dy : 0);
                return flat * 4.7 + vert * 6.0;
            }
        };
    }

    public static Result place(Bot bot, int x, int y, int z, ItemFilter item) {
        EntityPlayerMP p = bot.player();
        World w = p.worldObj;
        if (!w.blockExists(x, y, z)) return Result.OUT_OF_REACH;
        if (!isReplaceable(w, x, y, z)) return Result.OCCUPIED;
        if (bodyIntersects(p, x, y, z)) return Result.IN_THE_WAY;
        int slot = Inventories.find(p, item);
        if (slot < 0) return Result.NO_ITEM;

        int[] support = null;
        boolean sawSupport = false;
        for (int[] n : NEIGHBOURS) {
            int nx = x + n[0], ny = y + n[1], nz = z + n[2];
            if (isReplaceable(w, nx, ny, nz)) continue;
            sawSupport = true;
            if (Reach.canReach(p, nx, ny, nz)) {
                support = new int[] { nx, ny, nz, n[3] };
                break;
            }
        }
        if (support == null) return sawSupport ? Result.OUT_OF_REACH : Result.NO_SUPPORT;

        Inventories.hold(bot, slot);
        int side = support[3];
        float hx = 0.5F, hy = 0.5F, hz = 0.5F;
        switch (side) {
            case 0:
                hy = 0.0F;
                break;
            case 1:
                hy = 1.0F;
                break;
            case 2:
                hz = 0.0F;
                break;
            case 3:
                hz = 1.0F;
                break;
            case 4:
                hx = 0.0F;
                break;
            default:
                hx = 1.0F;
                break;
        }
        Motion.face(p, support[0] + hx, support[1] + hy, support[2] + hz);
        // Sneaking makes the click place the block instead of opening whatever the clicked block is.
        boolean wasSneaking = p.isSneaking();
        p.setSneaking(true);
        try {
            bot.conn()
                .useOnBlock(support[0], support[1], support[2], side, hx, hy, hz);
        } finally {
            p.setSneaking(wasSneaking);
        }
        bot.conn()
            .swingArm();
        return isReplaceable(w, x, y, z) ? Result.REJECTED : Result.PLACED;
    }
}
