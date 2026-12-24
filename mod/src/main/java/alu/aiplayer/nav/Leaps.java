package alu.aiplayer.nav;

import java.util.ArrayList;
import java.util.List;

/**
 * The jumps a body on foot makes from one floor to another across cells without one: straight or at an angle, onto a
 * floor at the same height, one higher, or lower. This is the shape of such a jump only (how far, over which cells,
 * how long in the air); whether the cells are open and the floors are there is the search's to check.
 */
public final class Leaps {

    private Leaps() {}

    /** Half the body's width, and what it may be off the line of the jump as it goes. */
    private static final double BODY = 0.45;

    /** One floor a jump can land on, counted from the floor it leaves. */
    public static final class Offset {

        public final int dx, dz;
        /** The open distance between the two floors' nearest edges. */
        public final double edge;
        /** The way from middle to middle. */
        public final double length;
        /**
         * The cells the body passes over between the two floors, each {dx, dz, half}: half is 0 while it is nearer
         * the floor it left, 1 when nearer the one it lands on.
         */
        public final int[][] over;

        Offset(int dx, int dz) {
            this.dx = dx;
            this.dz = dz;
            this.edge = Math.hypot(Math.max(0, Math.abs(dx) - 1), Math.max(0, Math.abs(dz) - 1));
            this.length = Math.hypot(dx, dz);
            this.over = over(dx, dz);
        }
    }

    /** The widest open distance jumped onto a floor one higher, at the same height, and lower. */
    private static final double REACH_UP = 2.0, REACH_LEVEL = 3.0, REACH_DOWN = 3.5;

    /** Every floor within the longest reach, nearest first. */
    public static final Offset[] OFFSETS = offsets();

    private static Offset[] offsets() {
        List<Offset> all = new ArrayList<>();
        for (int dx = -5; dx <= 5; dx++) {
            for (int dz = -5; dz <= 5; dz++) {
                if (Math.max(Math.abs(dx), Math.abs(dz)) < 2) continue;
                Offset o = new Offset(dx, dz);
                if (o.edge <= REACH_DOWN) all.add(o);
            }
        }
        all.sort((a, b) -> Double.compare(a.length, b.length));
        return all.toArray(new Offset[0]);
    }

    /** How wide an open distance is jumped onto a floor this much higher (negative: lower). */
    public static double reach(int dy) {
        return dy > 0 ? REACH_UP : dy == 0 ? REACH_LEVEL : REACH_DOWN;
    }

    /** Whether this jump is within reach at all; none goes up more than one. */
    public static boolean within(Offset o, int dy) {
        return dy <= 1 && o.edge <= reach(dy);
    }

    /** Whether the jump is at the end of its reach, and so run at from a cell further back. */
    public static boolean needsRunUp(Offset o, int dy) {
        return o.edge > reach(dy) - 0.75;
    }

    /** Whether the jump is long enough to be run at and not walked; one that goes up is a little sooner. */
    public static boolean runs(int dx, int dz, int dy) {
        return Math.hypot(dx, dz) >= (dy > 0 ? 2.8 : 2.9);
    }

    /** How far down a jump is planned to land, whatever the drop limit: further than this is a fall, not a jump. */
    public static final int DEEPEST = 8;

    /**
     * Whether the jump needs a fourth cell of height over the floor it leaves and the cells it crosses: at its top
     * the head is just into that cell, which costs a jump at the end of its reach, or one that goes up, the little
     * it has to spare.
     */
    public static boolean needsHeadroom(Offset o, int dy) {
        return dy > 0 || needsRunUp(o, dy);
    }

    /**
     * How far past the middle of the floor it leaves the feet are when the jump is made, along the line of the jump:
     * a little before that line crosses the floor's edge.
     */
    public static double takeOff(int dx, int dz) {
        double length = Math.hypot(dx, dz);
        return 0.5 * length / Math.max(Math.abs(dx), Math.abs(dz)) - 0.1;
    }

    /** Ticks in the air of a jump that lands this much higher (negative: lower) than it left. */
    public static int airTicks(int dy) {
        double y = 0, v = 0.42;
        for (int t = 1; t < 200; t++) {
            y += v;
            v = (v - 0.08) * 0.98;
            if (v < 0 && y <= dy) return t;
        }
        return 200;
    }

    private static int[][] over(int dx, int dz) {
        List<int[]> cells = new ArrayList<>();
        int x0 = Math.min(0, dx) - 1, x1 = Math.max(0, dx) + 1, z0 = Math.min(0, dz) - 1, z1 = Math.max(0, dz) + 1;
        for (int cx = x0; cx <= x1; cx++) {
            for (int cz = z0; cz <= z1; cz++) {
                if (cx == 0 && cz == 0 || cx == dx && cz == dz) continue;
                // The first point of the line at which the body is over this cell, if there is one.
                for (int i = 0; i <= 200; i++) {
                    double t = i / 200.0, px = 0.5 + dx * t, pz = 0.5 + dz * t;
                    if (px > cx - BODY && px < cx + 1 + BODY && pz > cz - BODY && pz < cz + 1 + BODY) {
                        // Nearer which floor: by the middle of the stretch it is over the cell.
                        double mid = Math.max(0, Math.min(1, ((cx + 0.5 - 0.5) * dx + (cz + 0.5 - 0.5) * dz) / (double) (dx * dx + dz * dz)));
                        cells.add(new int[] { cx, cz, mid > 0.5 ? 1 : 0 });
                        break;
                    }
                }
            }
        }
        return cells.toArray(new int[0][]);
    }
}
