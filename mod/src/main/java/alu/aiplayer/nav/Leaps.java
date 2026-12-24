package alu.aiplayer.nav;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * The jumps a body on foot makes from one floor to another across cells without one: straight or at an angle, onto a
 * floor that is higher, level or lower. Which jumps can be made is worked out by running the game's own rules of
 * movement for a walk or a run at the edge and the jump from it; whether the cells are open and the floors are there
 * is the search's to check.
 */
public final class Leaps {

    private Leaps() {}

    /** Half the body's width, and what it may be off the line of the jump as it goes. */
    private static final double BESIDE = 0.45;
    /** How far the middle of a body may be from the middle of a block, on either axis, and still stand on it. */
    private static final double ON_BLOCK = 0.8;
    /** How far past the first place it can stand a jump has to come down to be planned. */
    public static final double SPARE = 0.12;
    /** With this much to spare a jump also holds when a ceiling cuts its top short by a tick. */
    private static final double ROOMY = 0.45;
    /** The furthest back along its line a jump is run at from, in blocks. */
    public static final int FURTHEST_BACK = 2;
    /** How far down a jump is planned to land, whatever the drop limit: further than this is a fall, not a jump. */
    public static final int DEEPEST = 8;

    /** One floor a jump can land on, counted from the floor it leaves. */
    public static final class Offset {

        public final int dx, dz;
        /** The way from middle to middle. */
        public final double length;
        /** How far along the line from a block's middle a body can be and still stand on that block. */
        final double onBlock;
        /**
         * The cells the body passes over between the two floors, each {dx, dz, half}: half is 0 while it is nearer
         * the floor it left, 1 when nearer the one it lands on.
         */
        public final int[][] over;

        Offset(int dx, int dz) {
            this.dx = dx;
            this.dz = dz;
            this.length = Math.hypot(dx, dz);
            this.onBlock = ON_BLOCK * length / Math.max(Math.abs(dx), Math.abs(dz));
            this.over = over(dx, dz);
        }
    }

    /** How one jump is made. */
    public static final class Jump {

        /** At a run, or at a walk. */
        public final boolean run;
        /** How many blocks back along the line it starts from. */
        public final int back;
        /** Ticks from the jump to the landing. */
        public final int airTicks;
        /** How far past the first place it can stand it comes down. */
        public final double spare;
        /** How far past the middle of the floor it leaves the body may be, along the line, before it jumps. */
        public final double last;

        Jump(boolean run, int back, int airTicks, double spare, double last) {
            this.last = last;
            this.run = run;
            this.back = back;
            this.airTicks = airTicks;
            this.spare = spare;
        }
    }

    /** Every floor that some jump reaches, nearest first. */
    public static final Offset[] OFFSETS = offsets();
    private static final Map<Long, Jump> JUMPS = new HashMap<>();
    private static final Jump NONE = new Jump(false, 0, 0, 0, 0);

    private static Offset[] offsets() {
        List<Offset> all = new ArrayList<>();
        for (int dx = -6; dx <= 6; dx++) {
            for (int dz = -6; dz <= 6; dz++) {
                if (Math.max(Math.abs(dx), Math.abs(dz)) < 2) continue;
                Offset o = new Offset(dx, dz);
                // Kept: what the longest jump planned, a run from furthest back to a floor far below, still reaches.
                if (best(o, -DEEPEST, true, FURTHEST_BACK, 1, o.onBlock) != null) all.add(o);
            }
        }
        all.sort((a, b) -> Double.compare(a.length, b.length));
        return all.toArray(new Offset[0]);
    }

    /** The floor at this offset if any jump reaches it, or null. */
    public static Offset offset(int dx, int dz) {
        for (Offset o : OFFSETS) if (o.dx == dx && o.dz == dz) return o;
        return null;
    }

    /**
     * How the jump to a floor {@code rise} higher (negative: lower; told apart to a sixteenth of a block) is made by a body that can or
     * cannot run and has this many blocks of floor behind it along the line; null when it cannot be made. The
     * gentlest way that works is taken: from where it stands before from further back, at a walk before at a run.
     */
    public static Jump jump(Offset o, double rise, boolean canRun, int floorBehind, double pace) {
        return jump(o, rise, canRun, floorBehind, pace, o.onBlock);
    }

    /**
     * The same from a floor whose top does not reach the edge of its block on the side of the jump (the upper step of
     * a stair): {@code reach} is how far past the block's middle, along the line, a body still stands on that top. It
     * jumps from there, with less of a run and further to go.
     */
    public static synchronized Jump jump(Offset o, double rise, boolean canRun, int floorBehind, double pace,
        double reach) {
        // To the twentieth of a block below, so that the body is still on the floor where the jump is worked out from.
        int twentiethsOut = reach >= o.onBlock - 1.0e-9 ? 31 : (int) Math.max(0, Math.floor(reach * 20 + 1.0e-9));
        double last = twentiethsOut == 31 ? o.onBlock : twentiethsOut / 20.0;
        int behind = Math.max(0, Math.min(FURTHEST_BACK, floorBehind));
        // How fast the body walks against the usual, to the nearest twentieth: a slowed body jumps less far.
        int twentieths = (int) Math.max(1, Math.min(60, Math.round(pace * 20)));
        long key = ((long) (o.dx + 8) << 40) | ((long) (o.dz + 8) << 32) | ((long) twentiethsOut << 22) | ((long) twentieths << 16) | ((long) (int) Math.round(rise * 16 + 512) << 4) | (canRun ? 4 : 0) | behind;
        Jump j = JUMPS.get(key);
        if (j == null) {
            j = best(o, rise, canRun, behind, twentieths / 20.0, last);
            JUMPS.put(key, j == null ? NONE : j);
        }
        return j == NONE ? null : j;
    }

    private static Jump best(Offset o, double rise, boolean canRun, int behind, double pace, double last) {
        // First a way with room to spare, which also holds under a low ceiling; failing that, one that just works.
        for (double spare : new double[] { ROOMY, SPARE }) {
            for (int back = 0; back <= behind; back++) {
                for (int run = back == 0 ? 0 : 1; run <= (canRun ? 1 : 0); run++) {
                    // The body starts within a little of where it means to: the jump has to work from all of that.
                    double least = Double.MAX_VALUE;
                    int ticks = 0;
                    for (double off = -0.1; off <= 0.11; off += 0.1) {
                        // Where it starts is on the floor it leaves.
                        if (back == 0 && off > last) continue;
                        double[] r = fly(o, rise, back + off, run == 1, pace, last);
                        least = Math.min(least, r[0]);
                        ticks = (int) r[1];
                    }
                    if (least == Double.MAX_VALUE) continue;
                    if (least >= spare) return new Jump(run == 1, back, ticks, least, last);
                }
            }
        }
        return null;
    }

    /**
     * By how much the best way of making this jump clears the first place it can stand on the other floor; negative
     * when every way falls short. A jump is planned from {@link #SPARE} up.
     */
    public static double clears(Offset o, double rise, boolean canRun, int floorBehind, double pace, double reach) {
        double last = Math.min(o.onBlock, Math.max(0, reach));
        double most = -Double.MAX_VALUE;
        for (int back = 0; back <= Math.max(0, Math.min(FURTHEST_BACK, floorBehind)); back++) {
            for (int run = back == 0 ? 0 : 1; run <= (canRun ? 1 : 0); run++) {
                double least = Double.MAX_VALUE;
                for (double off = -0.1; off <= 0.11; off += 0.1) {
                    if (back == 0 && off > last) continue;
                    double[] r = fly(o, rise, back + off, run == 1, pace, last);
                    // Into the side of the other floor, or never down on it: by the simulation's own -1.
                    least = Math.min(least, r[0]);
                }
                if (least != Double.MAX_VALUE) most = Math.max(most, least);
            }
        }
        return most;
    }

    /** The speed a tick of holding forward adds on the ground, and in the air, at a walk and at a run. */
    private static final double WALK_PUSH = 0.98 * 0.1, RUN_PUSH = 0.98 * 0.13, WALK_AIR = 0.98 * 0.02, RUN_AIR = 0.98 * 0.026;
    /** What the ground and the air leave of a body's speed each tick. */
    static final double GROUND_KEEPS = 0.546, AIR_KEEPS = 0.91;
    /** What a jump made at a run adds forward. */
    private static final double RUN_JUMP = 0.2;

    /** How far a tick of holding forward on the ground takes a body that moves at this speed between ticks. */
    public static double nextStep(double speed, boolean run, double pace) {
        return speed + (run ? RUN_PUSH : WALK_PUSH) * pace;
    }

    /**
     * The cells under the line a body walks back along to run at the jump, from the middle of the floor it leaves
     * to {@code back} blocks behind it, each {dx, dz}: all of them have to be floor.
     */
    public static int[][] behind(Offset o, int back) {
        List<int[]> cells = new ArrayList<>();
        for (double t = 0.25; t <= back + 1.0e-9; t += 0.25) {
            int cx = (int) Math.floor(0.5 - o.dx / o.length * t), cz = (int) Math.floor(0.5 - o.dz / o.length * t);
            if (cx == 0 && cz == 0) continue;
            boolean seen = false;
            for (int[] c : cells) if (c[0] == cx && c[1] == cz) seen = true;
            if (!seen) cells.add(new int[] { cx, cz });
        }
        return cells.toArray(new int[0][]);
    }

    /**
     * One jump by the game's rules: from still, {@code back} behind the middle of the floor it leaves, forward along
     * the line, jumping on the last tick the body still stands on that floor. Gives {how far past the first place it
     * can stand on the other floor it comes down (negative: short of it, or into the side of it), ticks in the air}.
     */
    private static double[] fly(Offset o, double rise, double back, boolean run, double pace, double last) {
        double first = o.length - o.onBlock;
        double x = -back, v = 0, push = (run ? RUN_PUSH : WALK_PUSH) * pace, air = run ? RUN_AIR : WALK_AIR;
        for (int t = 0; t < 400; t++) {
            if (x + v + push > last) break;
            v += push;
            x += v;
            v *= GROUND_KEEPS;
        }
        v += push + (run ? RUN_JUMP : 0);
        x += v;
        v *= GROUND_KEEPS;
        double y = 0.42, vy = (0.42 - 0.08) * 0.98;
        for (int t = 1; t < 400; t++) {
            // Over the other floor before being as high as it: into its side.
            if (y < rise && x > first) return new double[] { -1, t };
            // The game moves a body down before it moves it along: it comes to stand on the other floor only if it is
            // over that floor already, and still above it, when the tick that brings it down begins.
            if (vy < 0 && y + vy <= rise) return new double[] { y >= rise ? x - first : -1, t + 1 };
            v += air;
            x += v;
            v *= AIR_KEEPS;
            y += vy;
            vy = (vy - 0.08) * 0.98;
        }
        return new double[] { -1, 400 };
    }

    /**
     * Whether the jump needs a fourth cell of height over the floor it leaves and the cells it crosses: at its top
     * the head is just into that cell, which costs a jump with little to spare, or one that goes up, what it has.
     */
    public static boolean needsHeadroom(Jump j, double rise) {
        return rise > 0 || j.spare < ROOMY;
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
                    if (px > cx - BESIDE && px < cx + 1 + BESIDE && pz > cz - BESIDE && pz < cz + 1 + BESIDE) {
                        // Nearer which floor: by where the cell's middle falls along the line.
                        double mid = (cx * dx + cz * dz) / (double) (dx * dx + dz * dz);
                        cells.add(new int[] { cx, cz, mid > 0.5 ? 1 : 0 });
                        break;
                    }
                }
            }
        }
        return cells.toArray(new int[0][]);
    }
}
