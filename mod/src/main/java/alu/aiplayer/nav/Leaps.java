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

    /** One floor a jump can land on, counted from the floor it leaves. */
    public static final class Offset {

        public final int dx, dz;
        /** The way from middle to middle. */
        public final double length;
        /** How far along the line from a block's middle a body can be and still stand on that block. */
        final double onBlock;
        /**
         * Every cell the body's width comes over on the way, the one it leaves and the one it lands in among them,
         * each {dx, dz}, and from where to where along the line (0 is the middle of the cell it leaves) it is over it.
         */
        public final int[][] swept;
        final double[][] span;

        Offset(int dx, int dz) {
            this.dx = dx;
            this.dz = dz;
            this.length = Math.hypot(dx, dz);
            this.onBlock = ON_BLOCK * length / Math.max(Math.abs(dx), Math.abs(dz));
            List<int[]> cells = new ArrayList<>();
            List<double[]> spans = new ArrayList<>();
            double ux = dx / length, uz = dz / length;
            for (int cx = Math.min(0, dx) - 1; cx <= Math.max(0, dx) + 1; cx++) {
                for (int cz = Math.min(0, dz) - 1; cz <= Math.max(0, dz) + 1; cz++) {
                    double[] t = { -0.01, length + 0.01 };
                    if (!within(t, 0.5, ux, cx - BESIDE, cx + 1 + BESIDE) || !within(t, 0.5, uz, cz - BESIDE, cz + 1 + BESIDE)) continue;
                    cells.add(new int[] { cx, cz });
                    spans.add(t);
                }
            }
            this.swept = cells.toArray(new int[0][]);
            this.span = spans.toArray(new double[0][]);
        }
    }

    /** Narrows t to where start + u * t lies strictly between low and high; false when it never does. */
    static boolean within(double[] t, double start, double u, double low, double high) {
        if (Math.abs(u) < 1.0e-9) return start > low && start < high;
        double a = (low - start) / u, b = (high - start) / u;
        t[0] = Math.max(t[0], Math.min(a, b));
        t[1] = Math.min(t[1], Math.max(a, b));
        return t[0] < t[1];
    }

    /**
     * How high the body is over each cell it comes over in a jump: its feet at their lowest and its head at its
     * highest there, over the bottom of the cell it leaves. What has to be open for the jump is these and no more.
     */
    public static final class Sweep {

        public final double[] low, high;
        private final Offset o;

        Sweep(Offset o) {
            this.o = o;
            low = new double[o.swept.length];
            high = new double[o.swept.length];
            java.util.Arrays.fill(low, Double.MAX_VALUE);
            java.util.Arrays.fill(high, -Double.MAX_VALUE);
        }

        /** One tick's move, down or up first and then along, as the game makes it. */
        void add(double x0, double y0, double x1, double y1) {
            for (int i = 0; i < low.length; i++) {
                double a = o.span[i][0], b = o.span[i][1];
                if (x0 > a && x0 < b) note(i, Math.min(y0, y1), Math.max(y0, y1));
                if (Math.max(x0, x1) > a && Math.min(x0, x1) < b) note(i, y1, y1);
            }
        }

        private void note(int i, double feetLow, double feetHigh) {
            low[i] = Math.min(low[i], feetLow);
            high[i] = Math.max(high[i], feetHigh + BODY_HEIGHT);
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
        /** How high the body is over each cell it comes over, as {@link Offset#swept} lists them. */
        public final Sweep sweep;
        /**
         * Where along its line the body is, and how fast it goes, when it has come down on the other floor with
         * forward held all the way: one for each start the jump was worked out from, NaN for a start left out. A
         * jump made on from there starts with these.
         */
        final double[] landAt, landSpeed;
        /** Made on from the jump before it, at the speed that one came down with, without stopping. */
        public final boolean chained;
        /** Jumps the moment it is down from the jump before, where it otherwise runs on to where the floor ends. */
        public final boolean hop;

        Jump(boolean run, int back, int airTicks, double spare, double last, boolean level, Sweep sweep,
            double[] landAt, double[] landSpeed, boolean chained, boolean hop) {
            this.sweep = sweep;
            this.landAt = landAt;
            this.landSpeed = landSpeed;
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
    private static final Jump NONE = new Jump(false, 0, 0, 0, 0, true, null, null, null, false, false);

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
        return best(o, rise, canRun, Math.max(0.05, Math.min(3, Math.round(pace * 20) / 20.0)), ground, null);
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
                    double[] landAt = { Double.NaN, Double.NaN, Double.NaN }, landSpeed = landAt.clone();
                    for (int i = 0; i < STARTS.length; i++) {
                        double off = STARTS[i];
                        // Where it starts is short of where it leaves the floor.
                        if (back == 0 && off > last) continue;
                        double[] r = fly(o, rise, off - back, 0, false, run == 1, pace, ground, last, null);
                        landAt[i] = r[2];
                        landSpeed[i] = r[3];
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
                            fly(o, rise, off - back, 0, false, run == 1, pace, ground, last, sweep);
                        }
                    }
                    Jump j = new Jump(run == 1, back, ticks, least, last, ground.flat, sweep, landAt, landSpeed, false, false);
                    // One with room to spare, which also holds under a low ceiling, before one that just works.
                    if (least >= ROOMY && most == null) return j;
                    if (works == null) works = j;
                }
            }
        }
        return works;
    }

    /**
     * How a jump is made on from the jump before it, along the same line, by a body that comes down from that one
     * with forward held and does not stop: it jumps the moment it is down, or runs on to where the floor ends,
     * whichever comes down further onto the other floor. It keeps the speed it came down with, which a body that
     * stops and runs up again does not have. Null when neither way reaches, or the jump before was not at a run.
     *
     * @param before       the jump that brings the body here
     * @param beforeLength how long that jump's line is, middle to middle
     */
    public static Jump chain(Offset o, double rise, double pace, Ground ground, Jump before, double beforeLength) {
        if (before == null || !before.run || before.landAt == null) return null;
        double[] edges = ground.edges();
        Jump best = null;
        // The hop first, then from each place the floor ends.
        for (int e = edges.length; e >= 0; e--) {
            boolean hop = e == edges.length;
            double last = hop ? -Double.MAX_VALUE : edges[e];
            double least = Double.MAX_VALUE, furthest = -Double.MAX_VALUE;
            int ticks = 0;
            double[] landAt = { Double.NaN, Double.NaN, Double.NaN }, landSpeed = landAt.clone();
            for (int i = 0; i < STARTS.length; i++) {
                if (Double.isNaN(before.landAt[i])) continue;
                double from = before.landAt[i] - beforeLength;
                furthest = Math.max(furthest, from);
                double[] r = fly(o, rise, from, before.landSpeed[i], hop, true, pace, ground, last, null);
                landAt[i] = r[2];
                landSpeed[i] = r[3];
                if (r[0] < least) {
                    least = r[0];
                    ticks = (int) r[1];
                }
            }
            if (least == Double.MAX_VALUE || least < 0 || best != null && least <= best.spare) continue;
            Sweep sweep = new Sweep(o);
            for (int i = 0; i < STARTS.length; i++) {
                if (Double.isNaN(before.landAt[i])) continue;
                fly(o, rise, before.landAt[i] - beforeLength, before.landSpeed[i], hop, true, pace, ground, last, sweep);
            }
            best = new Jump(true, 0, ticks, least, hop ? furthest : last, false, sweep, landAt, landSpeed, true, hop);
        }
        return best;
    }

    /**
     * By how much a body that is at this place along the line, on the floor and going this fast, comes down onto the
     * other floor if it goes straight on and jumps where this jump leaves from; negative when it does not. For a
     * body that reaches a jump already moving: whether it has to stop and start as the jump was worked out.
     */
    public static double carries(Offset o, double rise, double pace, Ground ground, Jump jump, double along,
        double speed) {
        if (along > jump.last) return -1;
        return fly(o, rise, along, Math.max(0, speed), false, jump.run, pace, ground, jump.last, null)[0];
    }

    /** The slowest the body comes down from this jump, along its line: what a jump made on from it counts on. */
    public static double slowestLanding(Jump j) {
        double slowest = Double.MAX_VALUE;
        if (j.landSpeed != null) for (double v : j.landSpeed) if (!Double.isNaN(v)) slowest = Math.min(slowest, v);
        return slowest;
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

    /**
     * One jump by the game's rules: from {@code from} along the line (0 is the middle of the cell it leaves) at
     * {@code speed}, which is still and behind the middle for a jump of its own and where and how fast the jump
     * before came down for one made on from it ({@code hop}: jumping at once), forward along
     * the line over the ground as it is (down a step it falls, up half a block it steps), jumping on the last tick
     * it stands on the floor before its next step would take its middle past {@code last}. Gives {how far past the
     * first place it can stand on the other floor it comes down (negative: short of it, into the side of it, or
     * never on the ground to jump), ticks in the air}.
     */
    private static double[] fly(Offset o, double rise, double from, double speed, boolean hop, boolean run,
        double pace, Ground ground, double last, Sweep sweep) {
        double first = o.length - o.onBlock;
        double x = from, v = speed, push = (run ? RUN_PUSH : WALK_PUSH) * pace, air = run ? RUN_AIR : WALK_AIR;
        double y = ground.under(x, Double.MAX_VALUE / 4, 0), vy = 0;
        if (Double.isNaN(y)) return new double[] { -1, 0, Double.NaN, Double.NaN };
        boolean standing = true, justLeft = false;
        for (int t = 0; !hop; t++) {
            if (t >= 400) return new double[] { -1, 0, Double.NaN, Double.NaN };
            if (standing) {
                if (x + v + push > last) break;
                double nx = x + v + push;
                if (ground.wall(nx, y, 0.5)) return new double[] { -1, 0, Double.NaN, Double.NaN };
                v += push;
                x = nx;
                v *= GROUND_KEEPS;
                double h = ground.under(x, y, 0.5);
                if (!Double.isNaN(h) && h >= y - 1.0e-6) {
                    y = h;
                } else {
                    // Off the edge of what it stood on, toward the jump: only a step down of half a block is gone
                    // on over. The game still has it on the ground for the tick that follows.
                    if (Double.isNaN(h) || h < y - 0.5 - 1.0e-6) return new double[] { -1, 0, Double.NaN, Double.NaN };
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
                    if (y < -3) return new double[] { -1, 0, Double.NaN, Double.NaN };
                }
                double add = justLeft ? push : air;
                if (ground.wall(x + v + add, y, 0)) return new double[] { -1, 0, Double.NaN, Double.NaN };
                v += add;
                x += v;
                v *= justLeft ? GROUND_KEEPS : AIR_KEEPS;
                justLeft = false;
            }
        }
        // From the middle of the cell it leaves to where it jumps, on the floor; then up, and along.
        if (sweep != null) sweep.add(Math.min(0, x), y, x, y);
        double fromX = x, fromY = y;
        v += push + (run ? RUN_JUMP : 0);
        x += v;
        v *= GROUND_KEEPS;
        vy = (0.42 - 0.08) * 0.98;
        y += 0.42;
        if (sweep != null) sweep.add(fromX, fromY, x, y);
        for (int t = 1; t < 400; t++) {
            // Over the other floor before being as high as it: into its side.
            if (y < rise && x > first) return new double[] { -1, t, Double.NaN, Double.NaN };
            // It comes to stand on the other floor only if it is over that floor already, and still above it, when
            // the tick that brings it down begins.
            if (vy < 0 && y + vy <= rise) {
                if (sweep != null && y >= rise) {
                    // Down onto the other floor. The body lets go of forward so as to come down by the middle of
                    // that floor, so it may be down anywhere from the first place it can stand to the middle.
                    sweep.add(x, y, x, rise);
                    sweep.add(first, rise, o.length, rise);
                }
                // In the tick it comes down it still moves along, as in the air.
                return new double[] { y >= rise ? x - first : -1, t + 1, x + v + air, (v + air) * AIR_KEEPS };
            }
            // Down again on the floor it left, short of the gap: no jump across.
            double h = ground.under(x, y, 0);
            if (vy < 0 && !Double.isNaN(h) && y + vy <= h) return new double[] { -1, t, Double.NaN, Double.NaN };
            fromX = x;
            fromY = y;
            v += air;
            x += v;
            v *= AIR_KEEPS;
            y += vy;
            vy = (vy - 0.08) * 0.98;
            if (sweep != null) sweep.add(fromX, fromY, x, y);
        }
        return new double[] { -1, 400, Double.NaN, Double.NaN };
    }

    /**
     * Whether the jump needs a fourth cell of height over the floor it leaves and the cells it crosses: at its top
     * the head is just into that cell, which costs a jump with little to spare, or one that goes up, what it has.
     */
    public static boolean needsHeadroom(Jump j, double rise) {
        return rise > 0 || j.spare < ROOMY;
    }

}
