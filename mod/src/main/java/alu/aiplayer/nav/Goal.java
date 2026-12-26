package alu.aiplayer.nav;

import java.util.Arrays;
import java.util.List;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.util.AxisAlignedBB;
import net.minecraft.util.MathHelper;

import alu.aiplayer.act.DigFooting;
import alu.aiplayer.act.Drawers;
import alu.aiplayer.act.Placer;
import alu.aiplayer.act.Reach;
import alu.aiplayer.bot.Bot;

/** Where a path should end. Positions are feet cells. */
public abstract class Goal {

    static final double WALK = 4.7;

    public abstract boolean reached(int x, int y, int z);

    /** Runtime arrival may need the actual body, rather than its rounded feet cell. */
    public boolean reached(EntityPlayerMP p) {
        int[] feet = Bot.feet(p);
        return reached(feet[0], feet[1], feet[2]);
    }

    /** How far from the middle of its last cell a walk may end. */
    private static final double ARRIVAL = 0.3;

    /** Pickup uses the player's collision query, not the map destination's symmetric height slack. */
    public static Goal pickup(final EntityPlayerMP p, final AxisAlignedBB item) {
        final double half = p.width / 2.0;
        return new Goal() {

            @Override
            public boolean reached(int x, int y, int z) {
                // The cell the body is in counts as it stands there, which may be off the middle. Any other cell is
                // one it walks to, and it ends a walk within ARRIVAL of the middle: in range from all of that.
                if (Arrays.equals(new int[] { x, y, z }, Bot.feet(p))) return reached(p);
                return AxisAlignedBB.getBoundingBox(x + 0.5 - half, y, z + 0.5 - half, x + 0.5 + half, y + p.height, z + 0.5 + half)
                    .expand(1 - ARRIVAL, 0.5, 1 - ARRIVAL).intersectsWith(item);
            }

            @Override
            public boolean reached(EntityPlayerMP who) {
                return who.boundingBox.expand(1, 0.5, 1).intersectsWith(item);
            }

            @Override
            public double heuristic(int x, int y, int z) {
                double dx = Math.max(0, Math.max(item.minX - (x + 0.5 + half + 1), x + 0.5 - half - 1 - item.maxX));
                double dz = Math.max(0, Math.max(item.minZ - (z + 0.5 + half + 1), z + 0.5 - half - 1 - item.maxZ));
                double dy = Math.max(0, Math.max(item.minY - (y + p.height + 0.5), y - 0.5 - item.maxY));
                return (dx + dz) * WALK + dy * 6;
            }
        };
    }

    /** A lower bound on the remaining cost, in ticks. */
    public abstract double heuristic(int x, int y, int z);

    /**
     * Within a horizontal range of a block position, and about level with it: up to two blocks off in height (four
     * for a wide range), so a position read off a map or a player still counts when the ground there is a little
     * higher or lower.
     */
    public static Goal near(final int gx, final int gy, final int gz, final int range) {
        return near(gx, gy, gz, range, defaultHeightSlack(range));
    }

    /** How far off in height {@link #near(int, int, int, int)} lets the feet be: 2, or up to 4 for a wide range. */
    public static int defaultHeightSlack(int range) {
        return Math.max(2, Math.min(4, range));
    }

    /** Within a horizontal range of a block position, with the feet at most {@code slack} above or below it. */
    public static Goal near(final int gx, final int gy, final int gz, final int range, final int slack) {
        return new Goal() {

            @Override
            public boolean reached(int x, int y, int z) {
                int dx = x - gx, dz = z - gz;
                return dx * dx + dz * dz <= range * range && Math.abs(y - gy) <= slack;
            }

            @Override
            public double heuristic(int x, int y, int z) {
                int flat = Math.max(0, Math.abs(x - gx) + Math.abs(z - gz) - range);
                int vert = Math.max(0, Math.abs(y - gy) - slack);
                return flat * WALK + vert * 6.0;
            }
        };
    }

    /** Within a horizontal range of a column, at whatever height the ground is. */
    public static Goal column(final int gx, final int gz, final int range) {
        return near(gx, 0, gz, range, Integer.MAX_VALUE);
    }

    /** Near enough to one block to reach it. */
    private abstract static class Around extends Goal {

        final int bx, by, bz;

        Around(int bx, int by, int bz) {
            this.bx = bx;
            this.by = by;
            this.bz = bz;
        }

        @Override
        public double heuristic(int x, int y, int z) {
            int dy = by - y;
            // Reach extends about five blocks up from the feet and three down.
            int vert = dy > 5 ? dy - 5 : (dy < -3 ? -3 - dy : 0);
            int flat = Math.max(0, Math.abs(x - bx) + Math.abs(z - bz) - 4);
            return flat * WALK + vert * 6.0;
        }
    }

    /** Somewhere to stand from which something is done at a cell, with neither feet nor head in it. */
    public abstract static class Beside extends Around {

        protected Beside(int bx, int by, int bz) {
            super(bx, by, bz);
        }

        /** Whether it can be done with the feet in the middle of this cell. */
        protected abstract boolean from(int x, int y, int z);

        @Override
        public boolean reached(int x, int y, int z) {
            return !(x == bx && z == bz && (y == by || y + 1 == by)) && from(x, y, z);
        }
    }

    /** Anywhere one block can be touched from; the kinds below narrow down where from. */
    private static class Touch extends Around {

        Touch(int bx, int by, int bz) {
            super(bx, by, bz);
        }

        /** Whether the body may do it from where it is, reach aside. */
        boolean suits(EntityPlayerMP p) {
            return true;
        }

        /** Whether a feet cell is one to do it from, reach aside. */
        boolean suits(int x, int y, int z) {
            return true;
        }

        @Override
        public boolean reached(EntityPlayerMP p) {
            return suits(p) && Reach.canReach(p, bx, by, bz);
        }

        @Override
        public boolean reached(int x, int y, int z) {
            return suits(x, y, z) && Reach.canPlanReachFrom(x + 0.5, y, z + 0.5, bx, by, bz);
        }
    }

    /**
     * Within reach of a block and on the side one of its faces looks at (2 north, 3 south, 4 west, 5 east), for
     * things that are used from the front only.
     */
    public static Goal reachFacing(final int bx, final int by, final int bz, final int side) {
        return new Touch(bx, by, bz) {

            @Override
            boolean suits(EntityPlayerMP p) {
                return Drawers.inFront(p, bx, by, bz, side);
            }

            @Override
            boolean suits(int x, int y, int z) {
                return switch (side) {
                    case 2 -> z < bz;
                    case 3 -> z > bz;
                    case 4 -> x < bx;
                    case 5 -> x > bx;
                    default -> true;
                };
            }
        };
    }

    /**
     * At least {@code distance} blocks, measured on the ground, from every one of the points: getting away. The
     * estimate is the distance still to be put between the body and the nearest of them, so a search that runs out
     * before it finds such a place ends at the farthest place it saw.
     */
    public static Goal away(final double[][] points, final double distance) {
        return new Goal() {

            private double shortBy(int x, int z) {
                double least = Double.MAX_VALUE;
                for (double[] at : points) least = Math.min(least, Math.hypot(x + 0.5 - at[0], z + 0.5 - at[2]));
                return Math.max(0, distance - least);
            }

            @Override
            public boolean reached(int x, int y, int z) {
                return shortBy(x, z) <= 0;
            }

            @Override
            public double heuristic(int x, int y, int z) {
                return shortBy(x, z) * WALK;
            }
        };
    }

    /** Any one of several goals: there once one of them is, and as far off as the nearest. */
    public static Goal any(final List<Goal> goals) {
        return new Goal() {

            @Override
            public boolean reached(EntityPlayerMP p) {
                for (Goal g : goals) if (g.reached(p)) return true;
                return false;
            }

            @Override
            public boolean reached(int x, int y, int z) {
                for (Goal g : goals) if (g.reached(x, y, z)) return true;
                return false;
            }

            @Override
            public double heuristic(int x, int y, int z) {
                double least = Double.MAX_VALUE;
                for (Goal g : goals) least = Math.min(least, g.heuristic(x, y, z));
                return least;
            }
        };
    }

    /** Move off the block before digging. An adjacent feet cell is not enough if a shoulder is still
     * balancing on the target; test the living body and the remaining landing again on arrival. */
    public static Goal besideFooting(final Bot bot, final int bx, final int by, final int bz, final int maxDrop) {
        return new Touch(bx, by, bz) {

            @Override
            public boolean reached(int x, int y, int z) {
                if (x == bx && z == bz || !super.reached(x, y, z)) return false;
                // The route's start is the rounded body cell, even when only its shoulder rests on a block
                // behind it. Do not accept that empty path instead of looking for actual ground on the far side.
                return x != bot.blockX() || y != bot.blockY() || z != bot.blockZ()
                    || DigFooting.canCenterBeside(bot.player(), bx, by, bz, maxDrop);
            }

            @Override
            public boolean reached(EntityPlayerMP p) {
                return (p.onGround || p.isInWater())
                    && (MathHelper.floor_double(p.posX) != bx || MathHelper.floor_double(p.posZ) != bz)
                    && super.reached(p) && !DigFooting.unsafe(p, bx, by, bz, maxDrop);
            }
        };
    }

    /**
     * Anywhere the block can be touched from. With {@code clear}, the bot must also not occupy the block's cell,
     * which placing a block there requires.
     */
    public static Goal reach(final int bx, final int by, final int bz, final boolean clear) {
        if (!clear) return new Touch(bx, by, bz);
        return new Touch(bx, by, bz) {

            @Override
            boolean suits(EntityPlayerMP p) {
                return !Placer.bodyIntersects(p, bx, by, bz);
            }

            @Override
            boolean suits(int x, int y, int z) {
                return !(x == bx && z == bz && (y == by || y + 1 == by));
            }
        };
    }
}
