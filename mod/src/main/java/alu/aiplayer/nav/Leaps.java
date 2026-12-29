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

    /** Where a body starts a jump from, against where it means to: the jump has to work from all of these. */
    private static final double[] STARTS = { -0.1, 0, 0.1 };

    /** Half the body's width and a little, as beside a line that is walked: what has to be open beside the jump. */
    private static final double BESIDE = 0.35;
    /** How far the middle of a body may be from the middle of a block, on either axis, and still stand on it. */
    private static final double ON_BLOCK = 0.8;
    /** With this much to spare a jump also holds when a ceiling cuts its top short by a tick. */
    private static final double ROOMY = 0.45;
    /** The furthest back along its line a jump is run at from, in blocks. */
    public static final int FURTHEST_BACK = 2;
    /** How far down a jump is planned to land, whatever the drop limit: further than this is a fall, not a jump. */
    public static final int DEEPEST = 8;
    /** How high a jump rises above the floor it leaves before the body begins to fall. */
    public static final double JUMP_RISE = jumpRise();

    private static double jumpRise() {
        double y = 0, vy = 0.42;
        while (vy > 0) {
            y += vy;
            vy = (vy - 0.08) * 0.98;
        }
        return y;
    }

    /** One floor a jump can land on, counted from the floor it leaves. */
    public static final class Offset {

        public final int dx, dz;
        /** The way from middle to middle. */
        public final double length;
        /** How far along the line from a block's middle a body can be and still stand on that block. */
        final double onBlock;
        /**
         * The cells a body can be over in a jump along this line or coming at it from beside it, each {dx, dz}: the
         * one it leaves, the one it lands in, those between and those around them.
         */
        public final int[][] cells;
        final double ux, uz;
        /** The cells are a grid: its lowest dx and dz, and how many it is along dz. A cell's place is (dx - lowX) * deep + (dz - lowZ). */
        final int lowX, lowZ, wide, deep;

        Offset(int dx, int dz) {
            this.dx = dx;
            this.dz = dz;
            this.length = Math.hypot(dx, dz);
            this.ux = dx / length;
            this.uz = dz / length;
            this.onBlock = ON_BLOCK * length / Math.max(Math.abs(dx), Math.abs(dz));
            List<int[]> all = new ArrayList<>();
            for (int cx = Math.min(0, dx) - 1; cx <= Math.max(0, dx) + 1; cx++) {
                for (int cz = Math.min(0, dz) - 1; cz <= Math.max(0, dz) + 1; cz++) all.add(new int[] { cx, cz });
            }
            this.cells = all.toArray(new int[0][]);
            this.lowX = Math.min(0, dx) - 1;
            this.lowZ = Math.min(0, dz) - 1;
            this.wide = Math.max(0, dx) + 1 - lowX + 1;
            this.deep = Math.max(0, dz) + 1 - lowZ + 1;
        }
    }

    /**
     * How high the body is over each cell it comes over in a jump: its feet at their lowest and its head at its
     * highest there, over the bottom of the cell it leaves. What has to be open for the jump is these and no more.
     * A cell it never comes over has its lowest above its highest.
     */
    public static final class Sweep {

        public final double[] low, high;
        private final Offset o;

        Sweep(Offset o) {
            this.o = o;
            low = new double[o.cells.length];
            high = new double[o.cells.length];
            java.util.Arrays.fill(low, Double.MAX_VALUE);
            java.util.Arrays.fill(high, -Double.MAX_VALUE);
        }

        /** Whether the body comes over this cell at all. */
        public boolean over(int i) {
            return low[i] <= high[i];
        }

        /**
         * One tick's move, down or up first and then along and across, as the game makes it. Places are along the
         * line from the middle of the cell it leaves, and across it to the left.
         */
        void add(double x0, double c0, double y0, double x1, double c1, double y1) {
            at(x0, c0, Math.min(y0, y1), Math.max(y0, y1));
            at((x0 + x1) / 2, (c0 + c1) / 2, y1, y1);
            at(x1, c1, y1, y1);
        }

        private void at(double x, double c, double feetLow, double feetHigh) {
            // No further than the middle of the cell it lands in: from there on it walks, and what lies past that
            // (a step up, a wall it stops at) is the next step's to deal with, not in the way of the jump.
            x = Math.min(x, o.length);
            double px = 0.5 + o.ux * x - o.uz * c, pz = 0.5 + o.uz * x + o.ux * c;
            // Only the few cells around the place can be under the body: no need to ask all of them.
            int x0 = Math.max(o.lowX, (int) Math.floor(px - 1.5 - BESIDE)), x1 = Math.min(o.lowX + o.wide - 1, (int) Math.floor(px + BESIDE));
            int z0 = Math.max(o.lowZ, (int) Math.floor(pz - 1.5 - BESIDE)), z1 = Math.min(o.lowZ + o.deep - 1, (int) Math.floor(pz + BESIDE));
            for (int cx = x0; cx <= x1; cx++) {
                if (Math.abs(px - (cx + 0.5)) >= 0.5 + BESIDE) continue;
                for (int cz = z0; cz <= z1; cz++) {
                    if (Math.abs(pz - (cz + 0.5)) >= 0.5 + BESIDE) continue;
                    int i = (cx - o.lowX) * o.deep + (cz - o.lowZ);
                    low[i] = Math.min(low[i], feetLow);
                    high[i] = Math.max(high[i], feetHigh + BODY_HEIGHT);
                }
            }
        }
    }

    /** How tall a body is. */
    private static final double BODY_HEIGHT = 1.8;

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
        /** Whether it starts from level floor of whole blocks, which a body already running may come straight off. */
        public final boolean level;
        /** How high the body is over each cell it comes over, as {@link Offset#cells} lists them. */
        public final Sweep sweep;
        /**
         * Where the body is and how it moves when it has come down on the other floor with forward held all the way,
         * one {along, across, speed along, speed across} for each start the jump was worked out from, null for a
         * start left out. A jump made on from there starts with these.
         */
        final double[][] landed;
        /** Made on from the jump before it, at the speed that one came down with, without stopping. */
        public final boolean chained;
        /** Jumps the moment it is down from the jump before, where it otherwise runs on to where the floor ends. */
        public final boolean hop;

        Jump(boolean run, int back, int airTicks, double spare, double last, boolean level, Sweep sweep,
            double[][] landed, boolean chained, boolean hop) {
            this.sweep = sweep;
            this.landed = landed;
            this.chained = chained;
            this.hop = hop;
            this.last = last;
            this.level = level;
            this.run = run;
            this.back = back;
            this.airTicks = airTicks;
            this.spare = spare;
        }
    }

    /** Every floor that some jump reaches, nearest first. */
    public static final Offset[] OFFSETS = offsets();
    private static final Map<Long, Jump> JUMPS = new HashMap<>();
    private static final Jump NONE = new Jump(false, 0, 0, 0, 0, true, null, null, false, false);

    private static Offset[] offsets() {
        List<Offset> all = new ArrayList<>();
        for (int dx = -6; dx <= 6; dx++) {
            for (int dz = -6; dz <= 6; dz++) {
                if (Math.max(Math.abs(dx), Math.abs(dz)) < 2) continue;
                Offset o = new Offset(dx, dz);
                // Kept: what the longest jump planned, a run from furthest back to a floor far below, still reaches.
                if (best(o, -DEEPEST, true, 1, Ground.flat(o, FURTHEST_BACK), null) != null) all.add(o);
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
     * The floor a jump is run at over and left from, along the line of the jump: stretches of it, each from where to
     * where a body's middle can be and stand on it (0 is the middle of the cell the jump leaves) and how high it is
     * over the bottom of that cell. A whole block is one stretch; a stair is two, half a block apart.
     */
    public static final class Ground {

        final double[] from, to, height;
        /** How many blocks behind the cell it leaves there is floor to come over. */
        public final int behind;
        /** Level floor of whole blocks, {@code behind} of them behind the one it leaves: what most jumps start from. */
        final boolean flat;

        private Ground(double[] from, double[] to, double[] height, int behind, boolean flat) {
            this.from = from;
            this.to = to;
            this.height = height;
            this.behind = behind;
            this.flat = flat;
        }

        /** @param stretches each {from, to, height} */
        public static Ground of(int behind, double[]... stretches) {
            double[] f = new double[stretches.length], t = new double[stretches.length], h = new double[stretches.length];
            for (int i = 0; i < stretches.length; i++) {
                f[i] = stretches[i][0];
                t[i] = stretches[i][1];
                h[i] = stretches[i][2];
            }
            return new Ground(f, t, h, Math.max(0, Math.min(FURTHEST_BACK, behind)), false);
        }

        /** Level floor of whole blocks, this many of them behind the one the jump leaves. */
        public static Ground flat(Offset o, int behind) {
            int b = Math.max(0, Math.min(FURTHEST_BACK, behind));
            return new Ground(new double[] { -b - 0.5 }, new double[] { o.onBlock }, new double[] { 0 }, b, true);
        }

        /**
         * The highest floor under a body's middle here that is no more than {@code step} over this height: half a
         * block for a body on the ground, which steps up that much, nothing for one in the air. NaN: none.
         */
        double under(double x, double y, double step) {
            double best = Double.NaN;
            for (int i = 0; i < from.length; i++) {
                if (x < from[i] - 1.0e-9 || x > to[i] + 1.0e-9 || height[i] > y + step + 1.0e-9) continue;
                if (Double.isNaN(best) || height[i] > best) best = height[i];
            }
            return best;
        }

        /** Whether something here stands more than {@code step} over this height: the body runs into its side. */
        boolean wall(double x, double y, double step) {
            for (int i = 0; i < from.length; i++) {
                if (x >= from[i] - 1.0e-9 && x <= to[i] + 1.0e-9 && height[i] > y + step + 1.0e-9) return true;
            }
            return false;
        }

        /** How far along the line its floor goes. */
        public double end() {
            double end = -Double.MAX_VALUE;
            for (double t : to) end = Math.max(end, t);
            return end;
        }

        /** The places a jump may leave from: where a stretch ends, within the block it leaves. */
        double[] edges() {
            double[] e = new double[to.length];
            int n = 0;
            for (double t : to) {
                if (t < -0.5) continue;
                boolean seen = false;
                for (int i = 0; i < n; i++) if (Math.abs(e[i] - t) < 1.0e-6) seen = true;
                if (!seen) e[n++] = t;
            }
            double[] out = java.util.Arrays.copyOf(e, n);
            java.util.Arrays.sort(out);
            return out;
        }
    }

    /**
     * How the jump to a floor {@code rise} higher than the level floor it leaves (negative: lower) is made by a body
     * that can or cannot run and has this many whole blocks of floor behind it along the line; null when it cannot be
     * made. The gentlest way that works is taken: from where it stands before from further back, at a walk before at
     * a run.
     */
    public static synchronized Jump jump(Offset o, double rise, boolean canRun, int floorBehind, double pace) {
        int behind = Math.max(0, Math.min(FURTHEST_BACK, floorBehind));
        // How fast the body walks against the usual, to the nearest twentieth: a slowed body jumps less far.
        int twentieths = (int) Math.max(1, Math.min(60, Math.round(pace * 20)));
        long key = ((long) (o.dx + 8) << 40) | ((long) (o.dz + 8) << 32) | ((long) twentieths << 16) | ((long) (int) Math.round(rise * 16 + 512) << 4) | (canRun ? 4 : 0) | behind;
        Jump j = JUMPS.get(key);
        if (j == null) {
            j = best(o, rise, canRun, twentieths / 20.0, Ground.flat(o, behind), null);
            JUMPS.put(key, j == null ? NONE : j);
        }
        return j == NONE ? null : j;
    }

    /**
     * The same over the floor as it is: {@code rise} is how high the other floor is over the bottom of the cell the
     * jump leaves, as the heights of the ground are.
     */
    public static Jump jump(Offset o, double rise, boolean canRun, double pace, Ground ground) {
        if (ground.flat) return jump(o, rise, canRun, ground.behind, pace);
        double paced = Math.max(0.05, Math.min(3, Math.round(pace * 20) / 20.0));
        Uneven key = new Uneven(o, rise, canRun, paced, ground);
        synchronized (UNEVEN) {
            Jump known = UNEVEN.get(key);
            if (known != null) return known == NONE ? null : known;
        }
        Jump j = best(o, rise, canRun, paced, ground, null);
        synchronized (UNEVEN) {
            UNEVEN.put(key, j == null ? NONE : j);
        }
        return j;
    }

    /** How many jumps over uneven ground are remembered; the least lately asked for goes first. */
    private static final int UNEVEN_KEPT = 16384;

    /**
     * Jumps over ground that is not level floor, by exactly what they were worked out from. Terrain is made of
     * blocks, so the same few shapes of ground come up again and again: steps one block up or down, a slab, an edge.
     */
    private static final Map<Uneven, Jump> UNEVEN = new java.util.LinkedHashMap<Uneven, Jump>(1024, 0.75f, true) {

        @Override
        protected boolean removeEldestEntry(Map.Entry<Uneven, Jump> eldest) {
            return size() > UNEVEN_KEPT;
        }
    };

    /** Everything {@link #best} goes by. */
    private static final class Uneven {

        private final Offset o;
        private final double rise, pace;
        private final boolean canRun;
        private final Ground ground;
        private final int hash;

        Uneven(Offset o, double rise, boolean canRun, double pace, Ground ground) {
            this.o = o;
            this.rise = rise;
            this.canRun = canRun;
            this.pace = pace;
            this.ground = ground;
            int h = System.identityHashCode(o) * 31 + Double.hashCode(rise);
            h = h * 31 + Double.hashCode(pace) + (canRun ? 1 : 0);
            h = h * 31 + java.util.Arrays.hashCode(ground.from);
            h = h * 31 + java.util.Arrays.hashCode(ground.to);
            h = h * 31 + java.util.Arrays.hashCode(ground.height);
            this.hash = h * 31 + ground.behind;
        }

        @Override
        public int hashCode() {
            return hash;
        }

        @Override
        public boolean equals(Object other) {
            if (!(other instanceof Uneven)) return false;
            Uneven u = (Uneven) other;
            return o == u.o && canRun == u.canRun && Double.compare(rise, u.rise) == 0 && Double.compare(pace, u.pace) == 0
                && ground.behind == u.ground.behind
                && java.util.Arrays.equals(ground.from, u.ground.from)
                && java.util.Arrays.equals(ground.to, u.ground.to)
                && java.util.Arrays.equals(ground.height, u.ground.height);
        }
    }

    /**
     * By how much the best way of making this jump clears the first place it can stand on the other floor; negative
     * when every way falls short, which is when the jump is not planned.
     */
    public static double clears(Offset o, double rise, boolean canRun, double pace, Ground ground) {
        double[] most = { -Double.MAX_VALUE };
        best(o, rise, canRun, pace, ground, most);
        return most[0];
    }

    /** @param most when given, takes the most any way clears the other floor's edge by, also when none is enough */
    private static Jump best(Offset o, double rise, boolean canRun, double pace, Ground ground, double[] most) {
        double[] edges = ground.edges();
        // The gentlest way first: from where it stands before from further back, at a walk before at a run, and from
        // the furthest place it can leave the floor, which is the shortest way over.
        Jump works = null;
        for (int back = 0; back <= ground.behind; back++) {
            for (int run = back == 0 ? 0 : 1; run <= (canRun ? 1 : 0); run++) {
                for (int e = edges.length - 1; e >= 0; e--) {
                    double last = edges[e];
                    // The body starts within a little of where it means to: the jump has to work from all of that.
                    double least = Double.MAX_VALUE;
                    int ticks = 0;
                    double[][] landed = new double[STARTS.length][];
                    for (int i = 0; i < STARTS.length; i++) {
                        double off = STARTS[i];
                        // Where it starts is short of where it leaves the floor.
                        if (back == 0 && off > last) continue;
                        double[] r = fly(o, rise, off - back, 0, 0, 0, false, run == 1, pace, ground, last, null);
                        if (r[0] >= 0) landed[i] = new double[] { r[2], r[3], r[4], r[5] };
                        if (r[0] < least) {
                            least = r[0];
                            ticks = (int) r[1];
                        }
                    }
                    if (least == Double.MAX_VALUE) continue;
                    if (most != null) most[0] = Math.max(most[0], least);
                    if (least < 0) continue;
                    // Flown once more from each start, for where the body is over each cell on the way.
                    Sweep sweep = null;
                    if (most == null) {
                        sweep = new Sweep(o);
                        for (double off : STARTS) {
                            if (back == 0 && off > last) continue;
                            fly(o, rise, off - back, 0, 0, 0, false, run == 1, pace, ground, last, sweep);
                        }
                    }
                    Jump j = new Jump(run == 1, back, ticks, least, last, ground.flat, sweep, landed, false, false);
                    // One with room to spare, which also holds under a low ceiling, before one that just works.
                    if (least >= ROOMY && most == null) return j;
                    if (works == null) works = j;
                }
            }
        }
        return works;
    }

    /**
     * How a jump is made on from the jump before it by a body that comes down from that one with forward held and
     * does not stop: it turns toward the floor it jumps for and jumps the moment it is down, or runs on to where
     * the floor ends, whichever comes down further onto the other floor. It keeps the speed it came down with, in
     * the direction it had, which a body that stops and runs up again does not have. The two jumps need not lie on
     * one line. Null when neither way reaches, or the jump before was not at a run.
     *
     * @param before     the jump that brings the body here
     * @param beforeLine the line of that jump
     */
    public static Jump chain(Offset o, double rise, double pace, Ground ground, Jump before, Offset beforeLine) {
        if (before == null || !before.run || before.landed == null) return null;
        // Where it came down and how it moves, counted along and across this jump's line.
        double[][] starts = new double[before.landed.length][];
        for (int i = 0; i < starts.length; i++) {
            double[] l = before.landed[i];
            if (l == null) return null;
            double a = l[0] - beforeLine.length;
            double px = beforeLine.ux * a - beforeLine.uz * l[1], pz = beforeLine.uz * a + beforeLine.ux * l[1];
            double vx = beforeLine.ux * l[2] - beforeLine.uz * l[3], vz = beforeLine.uz * l[2] + beforeLine.ux * l[3];
            starts[i] = new double[] { px * o.ux + pz * o.uz, -px * o.uz + pz * o.ux, vx * o.ux + vz * o.uz, -vx * o.uz + vz * o.ux };
        }
        double[] edges = ground.edges();
        Jump best = null;
        // The hop first, then from each place the floor ends.
        for (int e = edges.length; e >= 0; e--) {
            boolean hop = e == edges.length;
            double last = hop ? -Double.MAX_VALUE : edges[e];
            double least = Double.MAX_VALUE, furthest = -Double.MAX_VALUE;
            int ticks = 0;
            double[][] landed = new double[starts.length][];
            for (int i = 0; i < starts.length; i++) {
                double[] st = starts[i];
                furthest = Math.max(furthest, st[0]);
                double[] r = fly(o, rise, st[0], st[1], st[2], st[3], hop, true, pace, ground, last, null);
                if (r[0] >= 0) landed[i] = new double[] { r[2], r[3], r[4], r[5] };
                if (r[0] < least) {
                    least = r[0];
                    ticks = (int) r[1];
                }
            }
            if (least < 0 || best != null && least <= best.spare) continue;
            Sweep sweep = new Sweep(o);
            for (double[] st : starts) fly(o, rise, st[0], st[1], st[2], st[3], hop, true, pace, ground, last, sweep);
            best = new Jump(true, 0, ticks, least, hop ? furthest : last, false, sweep, landed, true, hop);
        }
        return best;
    }

    /**
     * By how much a body that is at this place, on the floor and moving like this, comes down onto the other floor
     * if it goes straight on, turning toward that floor, and jumps where this jump leaves from; negative when it
     * does not. For a body that reaches a jump already moving: whether it has to stop and start as the jump was
     * worked out.
     *
     * @param along  where it is along the line, from the middle of the cell the jump leaves
     * @param across and across it, to the left
     * @param speed  how fast it goes along the line, and {@code drift} across it
     */
    public static double carries(Offset o, double rise, double pace, Ground ground, Jump jump, double along,
        double across, double speed, double drift) {
        if (!jump.hop && along > jump.last) return -1;
        return fly(o, rise, along, across, speed, drift, jump.hop, jump.run, pace, ground, jump.last, null)[0];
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

    /** What a body on the ground moves down each tick, which is what it starts a fall with. */
    private static final double GROUND_PULL = 0.0784;
    private static final double[] SHORT = { -1, 0, 0, 0, 0, 0 };

    /**
     * One jump by the game's rules: from {@code from} along the line (0 is the middle of the cell it leaves) and
     * {@code side} across it, moving at {@code speed} along and {@code drift} across. That is still, on the line and
     * behind the middle for a jump of its own, and where and how the body is for one it comes to already moving
     * ({@code hop}: jumping at once). Each tick it pushes toward the middle of the floor it jumps for, over the
     * ground as it is (down a step it falls, up half a block it steps), and it jumps on the last tick it stands on
     * the floor before its next step would take its middle past {@code last}. Gives {how far past the first place
     * it can stand on the other floor it comes down (negative: short of it, beside it, into the side of it, or never
     * on the ground to jump), ticks in the air, then where it is and how it moves at the end of the tick it comes
     * down in: along, across, speed along, speed across}.
     */
    private static double[] fly(Offset o, double rise, double from, double side, double speed, double drift,
        boolean hop, boolean run, double pace, Ground ground, double last, Sweep sweep) {
        double first = o.length - o.onBlock;
        double x = from, c = side, v = speed, w = drift, push = (run ? RUN_PUSH : WALK_PUSH) * pace, air = run ? RUN_AIR : WALK_AIR;
        double y = ground.under(x, Double.MAX_VALUE / 4, 0), vy = 0;
        if (Double.isNaN(y) || Math.abs(c) > ON_BLOCK) return SHORT;
        boolean standing = true, justLeft = false;
        for (int t = 0; !hop; t++) {
            if (t >= 400) return SHORT;
            // The way to the middle of the floor it jumps for, which is the way it pushes.
            double far = Math.hypot(o.length - x, c), hx = (o.length - x) / far, hc = -c / far;
            if (standing) {
                double nx = x + v + hx * push;
                if (nx > last) break;
                if (ground.wall(nx, y, 0.5)) return SHORT;
                v += hx * push;
                w += hc * push;
                x = nx;
                c += w;
                v *= GROUND_KEEPS;
                w *= GROUND_KEEPS;
                // Off the side of the floor it runs on.
                if (Math.abs(c) > ON_BLOCK) return SHORT;
                double h = ground.under(x, y, 0.5);
                if (!Double.isNaN(h) && h >= y - 1.0e-6) {
                    y = h;
                } else {
                    // Off the edge of what it stood on, toward the jump: only a step down of half a block is gone
                    // on over. The game still has it on the ground for the tick that follows.
                    if (Double.isNaN(h) || h < y - 0.5 - 1.0e-6) return SHORT;
                    standing = false;
                    justLeft = true;
                    vy = -GROUND_PULL;
                }
            } else {
                // The game moves a body down before it moves it along: it lands on what is under it as the tick
                // begins. A body in the air steps up nothing.
                double h = ground.under(x, y, 0);
                if (!Double.isNaN(h) && y + vy <= h) {
                    y = h;
                    standing = true;
                } else {
                    y += vy;
                    vy = (vy - 0.08) * 0.98;
                    if (y < -3) return SHORT;
                }
                double add = justLeft ? push : air;
                if (ground.wall(x + v + hx * add, y, 0)) return SHORT;
                v += hx * add;
                w += hc * add;
                x += v;
                c += w;
                double keeps = justLeft ? GROUND_KEEPS : AIR_KEEPS;
                v *= keeps;
                w *= keeps;
                justLeft = false;
            }
        }
        // From the middle of the cell it leaves to where it jumps, on the floor; then up, and along.
        if (sweep != null) sweep.add(Math.min(0, x), c, y, x, c, y);
        double far = Math.hypot(o.length - x, c), hx = (o.length - x) / far, hc = -c / far;
        double fromX = x, fromC = c, fromY = y, kick = push + (run ? RUN_JUMP : 0);
        v += hx * kick;
        w += hc * kick;
        x += v;
        c += w;
        v *= GROUND_KEEPS;
        w *= GROUND_KEEPS;
        vy = (0.42 - 0.08) * 0.98;
        y += 0.42;
        if (sweep != null) sweep.add(fromX, fromC, fromY, x, c, y);
        for (int t = 1; t < 400; t++) {
            boolean over = Math.abs(c) <= ON_BLOCK;
            // Over the other floor before being as high as it: into its side.
            if (y < rise && x > first && over) return new double[] { -1, t, 0, 0, 0, 0 };
            far = Math.hypot(o.length - x, c);
            hx = far < 1.0e-6 ? 1 : (o.length - x) / far;
            hc = far < 1.0e-6 ? 0 : -c / far;
            // It comes to stand on the other floor only if it is over that floor already, and still above it, when
            // the tick that brings it down begins.
            if (vy < 0 && y + vy <= rise && (over || y < rise - 3)) {
                boolean down = y >= rise && over && x >= first;
                if (sweep != null && down) {
                    // Down onto the other floor. A body that is not going on lets go of forward so as to come down
                    // by the middle of that floor: it may be down anywhere from the first place it can stand to the
                    // middle.
                    sweep.add(x, c, y, x, c, rise);
                    sweep.add(x, c, rise, o.length, 0, rise);
                    sweep.add(first, 0, rise, o.length, 0, rise);
                }
                // In the tick it comes down it still moves, as in the air.
                return new double[] { down ? x - first : -1, t + 1, x + v + hx * air, c + w + hc * air, (v + hx * air) * AIR_KEEPS, (w + hc * air) * AIR_KEEPS };
            }
            // Down again on the floor it left, short of the gap: no jump across.
            double h = ground.under(x, y, 0);
            if (vy < 0 && !Double.isNaN(h) && y + vy <= h) return new double[] { -1, t, 0, 0, 0, 0 };
            fromX = x;
            fromC = c;
            fromY = y;
            v += hx * air;
            w += hc * air;
            x += v;
            c += w;
            v *= AIR_KEEPS;
            w *= AIR_KEEPS;
            y += vy;
            vy = (vy - 0.08) * 0.98;
            if (sweep != null) sweep.add(fromX, fromC, fromY, x, c, y);
        }
        return new double[] { -1, 400, 0, 0, 0, 0 };
    }

    /**
     * Whether the jump needs a fourth cell of height over the floor it leaves and the cells it crosses: at its top
     * the head is just into that cell, which costs a jump with little to spare, or one that goes up, what it has.
     */
    public static boolean needsHeadroom(Jump j, double rise) {
        return rise > 0 || j.spare < ROOMY;
    }

}
