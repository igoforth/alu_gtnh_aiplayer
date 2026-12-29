package alu.aiplayer.nav;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.PriorityQueue;

/**
 * A* over feet cells, resumable so one search can be spread over several ticks.
 * <p>
 * Moves: walk to a neighbour on the same level, step or jump up one, walk off an edge and drop up to three, build a
 * one-block pillar under the feet, dig straight down one, climb up or down a ladder (and step off it onto a floor
 * beside it, or from a floor onto it), and, for a bot the game lets fly as in creative mode, fly in a straight line
 * through open cells in any of the six directions. Any of them but flying may first break blocks that are in the way when the
 * {@link NavWorld} allows it. Each step records only where it goes and how; the follower works out at the
 * time what has to be cleared, since the world may have changed.
 */
public final class PathSearch {

    public enum Status {
        RUNNING,
        /** A path to the goal. */
        FOUND,
        /** The goal was not reached within the node limit; the path leads as close as the search got. */
        PARTIAL,
        /** No way to get closer. */
        NONE
    }

    public static final byte TRAVERSE = 1;
    public static final byte ASCEND = 2;
    public static final byte DESCEND = 3;
    public static final byte PILLAR = 4;
    public static final byte DIG_DOWN = 5;
    /** Ride an elevator block to another one above or below. */
    public static final byte ELEVATOR = 6;
    /** Climb one cell up a ladder, pushing toward the wall it hangs on. */
    public static final byte CLIMB_UP = 7;
    /** Let go and slide down a ladder, to the next cell of it or to the ground under it. */
    public static final byte CLIMB_DOWN = 8;
    /** In a liquid column: hold jump to rise, release it to sink. */
    public static final byte SWIM = 9;
    /**
     * In the flight of creative mode, straight to an open cell beside, above or below this one, up to
     * {@link #FLY_RUNS the longest run} away with every cell between open too. From the ground it takes off first;
     * a flight that is followed by another kind of step, or by none, lands in its cell.
     */
    public static final byte FLY = 10;
    /**
     * Jump across a gap of one to three cells that have no floor, straight ahead to a floor at the same height:
     * running for the wider ones. However deep the gap.
     */
    public static final byte LEAP = 11;
    /** A jump across a gap made on from the jump before it, without stopping. */
    public static final byte LEAP_ON = 12;

    /** Whether a move is a jump across a gap. */
    public static boolean leaps(byte move) {
        return move == LEAP || move == LEAP_ON;
    }

    public static final class Step {

        public final int x, y, z;
        public final byte move;

        Step(int x, int y, int z, byte move) {
            this.x = x;
            this.y = y;
            this.z = z;
            this.move = move;
        }
    }

    private static final double WALK = Goal.WALK;
    private static final double JUMP = 4.0;
    private static final double FALL_PER_BLOCK = 2.0;
    private static final double WATER_FACTOR = 2.5;
    private static final double DEEP_WATER_FACTOR = 4.0;
    private static final double PIPE_STEP_COST = 10.0;
    private static final double PILLAR_COST = 22.0;
    private static final int DOOR_COST = 12;
    private static final double ELEVATOR_COST = 14.0;
    /** Ticks per block: a player pushing into a ladder rises about 0.12 a tick, and slides down at 0.15. */
    private static final double LADDER_UP_COST = 8.5;
    private static final double LADDER_DOWN_COST = 7.0;
    /** Ticks per block flown: a flying player reaches about 0.54 blocks a tick, and gives some of it up at turns. */
    private static final double FLY_COST = 2.5;
    /** Leaving the ground and coming to rest on it again, counted once, at take-off. */
    private static final double TAKE_OFF_COST = 14.0;
    /**
     * How far one step of flight goes: each of these many cells along a straight open run. Open sky is crossed in
     * few nodes, and every length up to the longest can be put together from them.
     */
    private static final int[] FLY_RUNS = { 1, 2, 4, 8, 16 };
    /** Flight is planned below this height only. */
    private static final int FLY_CEILING = 250;
    /** Getting in line with the gap and still, on top of the way across. */
    private static final double LEAP_COST = 6.0;
    private static final double HEURISTIC_WEIGHT = 1.3;
    /** How far a bot that can be hurt will let itself fall. */
    public static final int SAFE_DROP = 3;
    /** How far one that cannot be hurt will: off a roof, not down a ravine. */
    public static final int FEARLESS_DROP = 40;
    private static final int[][] DIRS = { { 1, 0 }, { -1, 0 }, { 0, 1 }, { 0, -1 } };
    private static final int[][] FLY_DIRS = { { 1, 0, 0 }, { -1, 0, 0 }, { 0, 0, 1 }, { 0, 0, -1 }, { 0, 1, 0 }, { 0, -1, 0 } };

    private static final class Node {

        final int x, y, z;
        double g, f, h, walked;
        Node parent;
        byte move;
        boolean closed;
        /** When the way here ends in a jump across a gap: how that jump is made, and along which line. */
        Leaps.Jump leap;
        Leaps.Offset leapLine;

        Node(int x, int y, int z) {
            this.x = x;
            this.y = y;
            this.z = z;
        }
    }

    /** A queue entry is a snapshot: when a node gets a better cost it is queued again and the old entry goes stale. */
    private static final class Entry implements Comparable<Entry> {

        final Node node;
        final double f;

        Entry(Node node) {
            this.node = node;
            this.f = node.f;
        }

        @Override
        public int compareTo(Entry o) {
            return Double.compare(f, o.f);
        }
    }

    private final NavWorld nav;
    private final Goal goal;
    private final boolean canPillar;
    private final int maxNodes;
    private final int maxDrop;
    private final boolean swim;
    private final boolean fly;
    /** Whether the body can run now: the long jumps are made at a run only. */
    private boolean canRun = true;
    /** How fast the body walks against the usual. */
    private double pace = 1;
    /** Longest path length in blocks allowed, or -1 when unbounded. */
    private int maxWalk = -1;
    private boolean hitMaxWalk;
    private String closest;
    private boolean everything;

    /** Tells the search whether the body can run (it cannot when hungry or blinded) and how fast it walks. */
    public PathSearch body(boolean canRun, double pace) {
        this.canRun = canRun;
        this.pace = pace;
        return this;
    }

    /** Refuses routes longer than this many blocks along the path. */
    public PathSearch maxWalk(int blocks) {
        this.maxWalk = blocks;
        return this;
    }
    private final Map<Long, Node> nodes = new HashMap<>();
    private final PriorityQueue<Entry> open = new PriorityQueue<>();
    private final Node start;
    private Node best;
    private int expanded;
    private Status status = Status.RUNNING;
    private List<Step> path = Collections.emptyList();
    private double progress;

    /**
     * @param fly the bot may fly as in creative mode, so the way may go through the air
     */
    public PathSearch(NavWorld nav, int sx, int sy, int sz, Goal goal, boolean canPillar, int maxNodes,
        int maxDrop, boolean swim, boolean fly) {
        this.swim = swim;
        this.fly = fly;
        this.maxDrop = maxDrop;
        this.nav = nav;
        this.goal = goal;
        this.canPillar = canPillar;
        this.maxNodes = maxNodes;
        start = new Node(sx, sy, sz);
        start.h = goal.heuristic(sx, sy, sz);
        start.f = start.h * HEURISTIC_WEIGHT;
        nodes.put(NavWorld.key(sx, sy, sz), start);
        open.add(new Entry(start));
        best = start;
    }

    public List<Step> path() {
        return path;
    }

    /** How many cells the search has gone on from so far. */
    public int expanded() {
        return expanded;
    }

    /** How much nearer the goal the path's end is than its start, by the goal's own estimate. */
    public double progress() {
        return progress;
    }

    /**
     * For a search that found no way: where a way gets nearest the goal, and the nearest floor past that point that
     * is nearer the goal still and that no way reaches, with how far off and how much higher it is. Facts about the
     * place the way ends, for whoever reads the failure to see what would have to be crossed.
     */
    public String closest() {
        return closest;
    }

    /** Whether the search ended with every cell a way reaches looked at, and not at its limit of cells. */
    public boolean sawEverything() {
        return everything;
    }

    /**
     * Whether a lower cell right beside (bx, by, bz) has an open drop shaft from the body's level down to y, rather
     * than being a hollow pocket sealed underneath the floor the body stands on.
     */
    private boolean openDropShaft(int bx, int by, int bz, int x, int y, int z) {
        for (int cy = y; cy <= by + 1; cy++) {
            if (!passable(nav.cls(x, cy, z))) return false;
        }
        int dx = x - bx, dz = z - bz;
        if (Math.abs(dx) == 1 && Math.abs(dz) == 1) {
            boolean viaX = passable(nav.cls(bx + dx, by, bz)) && passable(nav.cls(bx + dx, by + 1, bz));
            boolean viaZ = passable(nav.cls(bx, by, bz + dz)) && passable(nav.cls(bx, by + 1, bz + dz));
            if (!viaX && !viaZ) return false;
        }
        return true;
    }

    private String describeClosest() {
        Node b = best;
        while (b.parent != null && inAir(b)) b = b.parent;
        StringBuilder sb = new StringBuilder();
        sb.append(b == start ? "no way leads on from where the bot stands" : "the nearest a way gets is (" + b.x + "," + b.y + "," + b.z + ")");
        int[] past = null;
        double pastGap = 0;
        int[] narrow = null;
        double narrowGap = 0;
        for (int dx = -6; dx <= 6; dx++) {
            for (int dz = -6; dz <= 6; dz++) {
                for (int dy = -Leaps.DEEPEST; dy <= 3; dy++) {
                    int x = b.x + dx, y = b.y + dy, z = b.z + dz;
                    if (dx == 0 && dz == 0 || y < 1 || y > 254) continue;
                    // A floor right beside and two or more up is a climb, which no jump or step makes.
                    if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1 && dy >= 2) continue;
                    // A pocket sealed under the floor next to b is not open space to drop into.
                    if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1 && dy < 0 && !openDropShaft(b.x, b.y, b.z, x, y, z)) continue;
                    Node seen = nodes.get(NavWorld.key(x, y, z));
                    if (seen != null && seen.closed) continue;
                    if (goal.heuristic(x, y, z) >= b.h) continue;
                    double gap = Math.hypot(Math.max(0, Math.abs(dx) - 1), Math.max(0, Math.abs(dz) - 1));
                    int st = stand(x, y, z);
                    if (canStop(st) || st == HANGING) {
                        if (past == null || gap < pastGap || gap == pastGap && Math.abs(dy) < Math.abs(past[1] - b.y)) {
                            past = new int[] { x, y, z };
                            pastGap = gap;
                        }
                    } else if (nav.cls(x, y, z) == NavWorld.OPEN && passable(nav.cls(x, y + 1, z)) && nav.narrowTop(x, y - 1, z)) {
                        if (narrow == null || gap < narrowGap || gap == narrowGap && Math.abs(dy) < Math.abs(narrow[1] - b.y)) {
                            narrow = new int[] { x, y, z };
                            narrowGap = gap;
                        }
                    }
                }
            }
        }
        String jump = notMadeText(past, b.h);
        if (hitMaxWalk) {
            sb.append("; routes longer than maxWalk=").append(maxWalk).append(" blocks were refused");
        } else if (past == null) {
            sb.append("; no floor nearer the goal lies within 6 blocks of that");
        } else {
            int up = past[1] - b.y;
            sb.append("; the nearest floor past that and nearer the goal is (")
                .append(past[0]).append(",").append(past[1]).append(",").append(past[2]).append("), ")
                .append(Math.round(pastGap * 10) / 10.0).append(" blocks of open space away and ")
                .append(up == 0 ? "level with it" : Math.abs(up) + (up > 0 ? " higher" : " lower"));
            if (nav.cls(past[0], past[1], past[2]) == NavWorld.CLIMB) sb.append(" (a ladder or vine, which a jump does not land on)");
            else if (-up > maxDrop) sb.append(" (a drop of ").append(-up).append(", and maxDrop is ").append(maxDrop).append(")");
        }
        if (!hitMaxWalk && narrow != null && (past == null || narrowGap <= pastGap)) {
            sb.append("; narrow top ").append(nav.blockId(narrow[0], narrow[1] - 1, narrow[2]))
                .append(" under (").append(narrow[0]).append(",").append(narrow[1]).append(",").append(narrow[2])
                .append(") lies ").append(Math.round(narrowGap * 10) / 10.0)
                .append(" blocks away, which go_to does not walk or jump onto");
        }
        if (jump != null) sb.append("; ").append(jump);
        return sb.toString();
    }

    /** Works for about the given time, then returns the status so far. */
    public Status step(long budgetNanos) {
        if (status != Status.RUNNING) return status;
        long deadline = System.nanoTime() + budgetNanos;
        while (true) {
            Entry e = open.poll();
            Node n = e == null ? null : e.node;
            if (n == null) {
                // Everything reachable has been seen. Heading for the closest point only helps if part of the
                // world was unloaded and may open up on the way.
                everything = true;
                if (best != start && nav.sawUnloaded && !hitMaxWalk) return finish(best, Status.PARTIAL);
                return finish(null, Status.NONE);
            }
            if (n.closed || e.f > n.f) continue;
            n.closed = true;
            // A cell where the bot only hangs on a ladder, balances on a pipe, hovers, or still has its head under water is no place to stop.
            int footing = stand(n.x, n.y, n.z);
            if (goal.reached(n.x, n.y, n.z) && canStop(footing) && !inAir(n)) return finish(n, Status.FOUND);
            if (n.h < best.h && (n == start || canStop(footing))) best = n;
            if (++expanded >= maxNodes) {
                return best != start && best.h < start.h - 0.5 ? finish(best, Status.PARTIAL)
                    : finish(null, Status.NONE);
            }
            expand(n);
            // After every cell: one on uneven ground can cost a hundred times one on a floor, and reading the clock
            // costs less than a hundredth of the cheapest.
            if (System.nanoTime() > deadline) return Status.RUNNING;
        }
    }

    private Status finish(Node end, Status result) {
        status = result;
        if (end != null) {
            // A way that only gets closer does not end in the air or balanced on a narrow pipe: it ends at the last place to stand.
            while (end.parent != null && (inAir(end) || pipeFooting(stand(end.x, end.y, end.z)))) end = end.parent;
            progress = start.h - end.h;
            List<Step> steps = new ArrayList<>();
            for (Node n = end; n != null && n.parent != null; n = n.parent) steps.add(new Step(n.x, n.y, n.z, n.move));
            Collections.reverse(steps);
            path = steps;
        }
        // What the search saw is gone after this: say where it ended while it is still known.
        if (result == Status.NONE) closest = describeClosest();
        open.clear();
        nodes.clear();
        return status;
    }

    // ---- world model ----------------------------------------------------------------------------------------

    /** Feet in a ladder cell with nothing under them: holding on, not standing. */
    private static final int HANGING = 4;
    /** Feet resting on a centered sub-block obstacle in (x, y, z) (0.26 < centerTop < 0.85, e.g. Tiny/Small/Normal pipe or cable). */
    private static final int PIPE_LOW = 5;
    /** Feet resting on a centered sub-block obstacle in (x, y - 1, z) (0.85 <= centerTop <= 1.01, e.g. Large/Huge pipe or chest). */
    private static final int PIPE_HIGH = 6;

    private static boolean pipeFooting(int footing) {
        return footing == PIPE_LOW || footing == PIPE_HIGH;
    }

    private static boolean canStop(int footing) {
        return footing == 1 || footing == 2 || footing == 3;
    }

    /**
     * 0 cannot stand, 1 on a full block (or at the foot of a ladder), 2 on a half block, 3 in water (surface only
     * unless swimming was requested), 4 hanging on a ladder, 5 on a low/mid centered pipe/obstacle in (x, y, z),
     * 6 on a high centered pipe/obstacle in (x, y - 1, z).
     */
    private int stand(int x, int y, int z) {
        byte feet = nav.cls(x, y, z);
        byte head = nav.cls(x, y + 1, z);
        boolean headOpen = swim ? passable(head) : (head == NavWorld.OPEN || head == NavWorld.CLIMB);
        if (feet == NavWorld.SLAB) {
            boolean topClear = nav.headClear(x, y + 2, z, y + 0.5 + 1.82, swim);
            return headOpen && topClear && !nav.nearHazard(x, y, z) ? 2 : 0;
        }
        if (feet == NavWorld.WATER) {
            return (head == NavWorld.OPEN || (swim && head == NavWorld.WATER)) && !nav.nearHazard(x, y, z) ? 3 : 0;
        }
        if (feet == NavWorld.CLIMB) {
            if (!headOpen || nav.nearHazard(x, y, z)) return 0;
            return nav.cls(x, y - 1, z) == NavWorld.SOLID ? 1 : HANGING;
        }
        if (feet == NavWorld.OBSTACLE) {
            NavWorld.StepSupport low = nav.lowStep(x, y, z);
            if (low != null) {
                double clearTop = y + low.entryTop + 1.82;
                boolean h1 = headOpen || nav.clearColumnLane(x, z, y + low.entryTop + 0.02, clearTop, swim) != null;
                boolean h2 = nav.headClear(x, y + 2, z, clearTop, swim);
                if (h1 && h2 && !nav.nearHazard(x, y, z)) return PIPE_LOW;
            }
        }
        if (nav.nearHazard(x, y, z)) return 0;
        byte below = nav.cls(x, y - 1, z);
        if (below == NavWorld.SOLID) {
            if (feet == NavWorld.OPEN && headOpen) return 1;
            double floorY = y + nav.floorHeight(x, y, z);
            if (feet == NavWorld.OPEN && nav.headClear(x, y + 1, z, floorY + 1.82, swim)) return 1;
            if ((feet == NavWorld.OPEN || feet == NavWorld.OBSTACLE)
                && nav.clearColumnLane(x, z, floorY + 0.02, floorY + 1.82, swim) != null) return 1;
            return 0;
        }
        NavWorld.StepSupport high = nav.highStep(x, y - 1, z);
        if (high != null) {
            double topY = (y - 1) + high.entryTop;
            if (feet == NavWorld.OPEN && (headOpen || nav.headClear(x, y + 1, z, topY + 1.82, swim))) return PIPE_HIGH;
            if ((feet == NavWorld.OPEN || feet == NavWorld.OBSTACLE)
                && nav.clearColumnLane(x, z, topY + 0.02, topY + 1.82, swim) != null) return PIPE_HIGH;
        }
        return 0;
    }

    /** Whether a cell has the head under water (entered only to escape when the body already starts submerged). */
    private boolean submerged(int x, int y, int z) {
        byte feet = nav.cls(x, y, z);
        return (feet == NavWorld.WATER || feet == NavWorld.OPEN || feet == NavWorld.SLAB || feet == NavWorld.CLIMB)
            && nav.cls(x, y + 1, z) == NavWorld.WATER
            && !nav.nearHazard(x, y, z);
    }

    /** Whether the bot is in flight at this node with nothing to stand on: flown to, or where a flying bot starts. */
    private boolean inAir(Node n) {
        return fly && (n.move == FLY || n == start) && stand(n.x, n.y, n.z) == 0;
    }

    /**
     * A cell to fly through: open for the body and one more above it, since a hovering body does not keep to an exact
     * height.
     */
    private boolean flyable(int x, int y, int z) {
        return y >= 1 && y < FLY_CEILING && openAbove(x, y, z) && !nav.nearHazard(x, y, z);
    }

    private void flyOn(Node n) {
        double first = n.move == FLY || inAir(n) ? 0 : TAKE_OFF_COST;
        int longest = FLY_RUNS[FLY_RUNS.length - 1];
        for (int[] d : FLY_DIRS) {
            int run = 0;
            for (int k = 1; k <= longest; k++) {
                int x = n.x + d[0] * k, y = n.y + d[1] * k, z = n.z + d[2] * k;
                if (!flyable(x, y, z)) break;
                if (k == FLY_RUNS[run]) {
                    relax(n, x, y, z, FLY, first + FLY_COST * k);
                    run++;
                }
            }
        }
    }

    /**
     * Jumps from a floor across cells without one, straight or at an angle, onto a floor that is higher, level, or
     * as far down as the drop limit lets a planned drop go. Which jumps can be made is {@link Leaps}' to say, from
     * how high the other floor is, whether the body can run, and how much floor lies behind it to run on. A jump
     * rises 1.25, so the way has to be open three cells high over the floor it leaves and over the cells it crosses,
     * four where the jump has nothing to spare, and over the floor it lands on from that floor up.
     */
    private void leapFrom(Node n) {
        int x = n.x, y = n.y, z = n.z;
        boolean onSlab = nav.cls(x, y, z) == NavWorld.SLAB;
        // On a slab the feet are half a block up: the cell it stands in is the slab's, and the body is a cell higher.
        int by = onSlab ? y + 1 : y;
        if (nav.cls(x, by, z) != NavWorld.OPEN || nav.cls(x, by + 1, z) != NavWorld.OPEN) return;
        // Only from where the floor ends: elsewhere walking is the way.
        boolean atEdge = false;
        for (int[] d : DIRS) if (gapToLeap(x + d[0], y, z + d[1])) atEdge = true;
        if (!atEdge) return;
        if (!nav.plainFloor(x, y, z)) {
            if (nav.nonPlainSupport(x, y, z)) {
                for (Leaps.Offset o : Leaps.OFFSETS) {
                    int lx = x + o.dx, lz = z + o.dz;
                    int dy = landing(lx, by, lz, by - y);
                    if (dy != NO_LANDING && !walkableAlongLine(x, y, z, lx, by + dy, lz)) {
                        notMade(n, lx, by + dy, lz, FROM_NOT_PLAIN, null, o, 0, null);
                    }
                }
            }
            return;
        }
        double fromHeight = nav.floorHeight(x, y, z);
        for (Leaps.Offset o : Leaps.OFFSETS) {
            int lx = x + o.dx, lz = z + o.dz;
            int dy = landing(lx, by, lz, by - y);
            if (dy == NO_LANDING) continue;
            int landY = by + dy;
            // A floor a way has already come to as cheaply as the shortest jump here would is not asked about: the
            // jump could not better it, and working one out is the dearest thing the search does.
            Node known = nodes.get(NavWorld.key(lx, landY, lz));
            if (known != null && (known.closed || n.g + WALK * (o.length + 1) + JUMP + LEAP_COST + FALL_PER_BLOCK * Math.max(0, y - landY) >= known.g)) continue;
            // Where a plain walk along the line already leads up or down to that floor, there is no gap to jump.
            if (walkableAlongLine(x, y, z, lx, landY, lz)) continue;
            if (!nav.plainFloor(lx, landY, lz)) {
                notMade(n, lx, landY, lz, NOT_PLAIN, null, o, 0, null);
                continue;
            }
            double ux = o.dx / o.length, uz = o.dz / o.length;
            // Heights from the bottom of the cell the jump leaves, as the ground's are.
            double rise = landY + nav.floorHeightFrom(lx, landY, lz, ux, uz) - y;
            double drop = fromHeight - rise;
            if (leapTooDeep(drop)) {
                if (Leaps.jump(o, rise, canRun, Leaps.FURTHEST_BACK, pace) != null) {
                    notMade(n, lx, landY, lz, TOO_DEEP, null, o, drop, null);
                }
                continue;
            }
            Leaps.Ground ground = nav.ground(x, y, z, o);
            // Come here by a jump, the body goes straight on into the next with the speed it came down with, turning
            // toward the next floor when that lies another way: no stop between them, and along one line further
            // than a jump from standing or from a short run.
            Leaps.Jump jump = null;
            if (canRun && n.leap != null && n.leapLine.dx * o.dx + n.leapLine.dz * o.dz > 0) {
                jump = Leaps.chain(o, rise, pace, ground, n.leap, n.leapLine);
            }
            if (jump == null) jump = Leaps.jump(o, rise, canRun, pace, ground);
            if (jump == null) {
                notMade(n, lx, landY, lz, SHORT, null, o, rise, ground);
                continue;
            }
            // A jump with room to spare also holds when a ceiling cuts its top short: three cells of height do.
            boolean high = Leaps.needsHeadroom(jump, rise - fromHeight);
            inTheWay = null;
            if (!crosses(o, jump, x, y, by, z, landY, high)) {
                if (inTheWay != null) notMade(n, lx, landY, lz, IN_THE_WAY, inTheWay, o, rise, ground);
                continue;
            }
            Node there = relax(n, lx, landY, lz, jump.chained ? LEAP_ON : LEAP, WALK * (o.length + 1 + jump.back * 2) + JUMP + LEAP_COST + FALL_PER_BLOCK * Math.max(0, y - landY));
            if (there != null) {
                there.leap = jump;
                there.leapLine = o;
            }
        }
    }

    /**
     * Whether a downward jump of {@code drop} blocks exceeds the route's drop limit or, from the top of the jump
     * ({@link Leaps#JUMP_RISE} above take-off), falls far enough to exceed {@code max(SAFE_DROP, maxDrop)} and hurt
     * a bot that did not ask for a damaging fall.
     */
    private boolean leapTooDeep(double drop) {
        if (drop <= 1.0e-6) return false;
        return drop > maxDrop + 1.0e-6 || drop + Leaps.JUMP_RISE > Math.max(SAFE_DROP, maxDrop) + 1.0e-6;
    }

    /**
     * Whether the body can already walk monotonically along the line from {@code (sx, sy, sz)} to {@code (tx, ty, tz)}
     * on open dry plain floor without digging, so that jumping would leap down a hillside or across unbroken ground.
     */
    private boolean walkableAlongLine(int sx, int sy, int sz, int tx, int ty, int tz) {
        int start = dryPlainStand(sx, sy, sz), end = dryPlainStand(tx, ty, tz);
        if (start == 0 || end == 0) return false;
        double startSurface = sy + (start == 2 ? 0.5 : 0.0);
        double endSurface = ty + (end == 2 ? 0.5 : 0.0);
        boolean goingUp = endSurface > startSurface + 1.0e-6;
        int minY = Math.min(sy, ty), maxY = Math.max(sy, ty);
        if (maxY - minY > 16) return false;
        int mask = 1 << (sy - minY);
        int dx = tx - sx, dz = tz - sz;
        int adx = Math.abs(dx), adz = Math.abs(dz);
        int stepX = Integer.signum(dx), stepZ = Integer.signum(dz);
        int cx = sx, cz = sz;
        if (adx == 0) {
            for (int i = 0; i < adz && mask != 0; i++) {
                mask = stepDryLine(mask, cx, cz, cx, cz + stepZ, minY, maxY, goingUp);
                cz += stepZ;
            }
        } else if (adz == 0) {
            for (int i = 0; i < adx && mask != 0; i++) {
                mask = stepDryLine(mask, cx, cz, cx + stepX, cz, minY, maxY, goingUp);
                cx += stepX;
            }
        } else {
            int nextX = adz, nextZ = adx;
            while ((cx != tx || cz != tz) && mask != 0) {
                if (nextX < nextZ) {
                    mask = stepDryLine(mask, cx, cz, cx + stepX, cz, minY, maxY, goingUp);
                    cx += stepX;
                    nextX += 2 * adz;
                } else if (nextZ < nextX) {
                    mask = stepDryLine(mask, cx, cz, cx, cz + stepZ, minY, maxY, goingUp);
                    cz += stepZ;
                    nextZ += 2 * adx;
                } else {
                    int viaX = stepDryLine(mask, cx, cz, cx + stepX, cz, minY, maxY, goingUp);
                    if (viaX != 0) viaX = stepDryLine(viaX, cx + stepX, cz, cx + stepX, cz + stepZ, minY, maxY, goingUp);
                    int viaZ = stepDryLine(mask, cx, cz, cx, cz + stepZ, minY, maxY, goingUp);
                    if (viaZ != 0) viaZ = stepDryLine(viaZ, cx, cz + stepZ, cx + stepX, cz + stepZ, minY, maxY, goingUp);
                    mask = viaX | viaZ;
                    cx += stepX;
                    cz += stepZ;
                    nextX += 2 * adz;
                    nextZ += 2 * adx;
                }
            }
        }
        return (mask & (1 << (ty - minY))) != 0;
    }

    private int stepDryLine(int mask, int cx, int cz, int nx, int nz, int minY, int maxY, boolean goingUp) {
        int out = 0;
        for (int b = 0, bits = mask; bits != 0; b++, bits >>>= 1) {
            if ((bits & 1) == 0) continue;
            int cy = minY + b;
            int here = dryPlainStand(cx, cy, cz);
            if (here == 0) continue;
            int same = dryPlainStand(nx, cy, nz);
            if (same != 0) {
                if (goingUp) {
                    if (!(here == 2 && same == 1) && (same != 2 || here == 2 || nav.cls(cx, cy + 2, cz) == NavWorld.OPEN)) {
                        out |= 1 << b;
                    }
                } else {
                    double drop = (here == 2 && same == 1) ? 0.5 : 0.0;
                    if (!(here == 1 && same == 2) && drop <= maxDrop + 1.0e-6
                        && (here != 2 || same == 2 || nav.cls(nx, cy + 2, nz) == NavWorld.OPEN)) {
                        out |= 1 << b;
                    }
                }
            }
            if (goingUp) {
                if (cy + 1 <= maxY && nav.cls(cx, cy + 2, cz) == NavWorld.OPEN) {
                    int up = dryPlainStand(nx, cy + 1, nz);
                    if (up == 1 || (up == 2 && here == 2)) out |= 1 << (b + 1);
                }
            } else if (same == 0 && nav.cls(nx, cy - 1, nz) != NavWorld.SOLID
                && nav.cls(nx, cy, nz) == NavWorld.OPEN
                && nav.cls(nx, cy + 1, nz) == NavWorld.OPEN
                && (here != 2 || nav.cls(nx, cy + 2, nz) == NavWorld.OPEN)) {
                double curSurface = cy + (here == 2 ? 0.5 : 0.0);
                int deepest = Math.min(cy - minY, maxDrop);
                for (int k = 1; k <= deepest; k++) {
                    int ny = cy - k;
                    byte feet = nav.cls(nx, ny, nz);
                    if (feet != NavWorld.OPEN && feet != NavWorld.SLAB) break;
                    int down = dryPlainStand(nx, ny, nz);
                    if (down != 0) {
                        if (curSurface - (ny + (down == 2 ? 0.5 : 0.0)) <= maxDrop + 1.0e-6) out |= 1 << (ny - minY);
                        break;
                    }
                    if (feet == NavWorld.SLAB) break;
                }
            }
        }
        return out;
    }

    /** 1 on an open dry plain solid block, 2 on an open dry plain lower slab, 0 otherwise. */
    private int dryPlainStand(int x, int y, int z) {
        byte feet = nav.cls(x, y, z);
        if (feet == NavWorld.SLAB) {
            return nav.cls(x, y + 1, z) == NavWorld.OPEN && nav.cls(x, y + 2, z) == NavWorld.OPEN
                && !nav.nearHazard(x, y, z)
                && nav.plainGround(x, y, z) ? 2 : 0;
        }
        return feet == NavWorld.OPEN && nav.cls(x, y + 1, z) == NavWorld.OPEN
            && nav.cls(x, y - 1, z) == NavWorld.SOLID
            && !nav.nearHazard(x, y, z)
            && nav.plainGround(x, y - 1, z) ? 1 : 0;
    }

    private static final int SHORT = 1, IN_THE_WAY = 2, NOT_PLAIN = 3, FROM_NOT_PLAIN = 4, TOO_DEEP = 5;
    /** The cell that stopped the last look across a gap, when a block in the way did. */
    private int[] inTheWay;
    /** A jump to a floor that was looked at and is not made: where from, where to, and what rules it out. */
    private static final class Refused {

        int[] from, to, cell;
        int why;
        double h, rise;
        Leaps.Ground ground;
        Leaps.Offset offset;
    }

    /** How many floors the refused jumps to them are kept for. */
    private static final int REFUSED_KEPT = 256;
    /** By the floor it was for, the shortest refused jump to it; for a failure to say. */
    private final Map<Long, Refused> refused = new HashMap<>();
    /** Of those, the one whose floor is nearest the goal. */
    private Refused nearestRefused;

    private void notMade(Node from, int x, int y, int z, int why, int[] cell, Leaps.Offset o, double rise,
        Leaps.Ground ground) {
        long key = NavWorld.key(x, y, z);
        // A floor a way reaches all the same is not what stops the walk. Offsets come nearest first: the first
        // refusal for a floor is the shortest jump to it.
        if (nodes.get(key) != null || refused.containsKey(key)) return;
        double h = goal.heuristic(x, y, z);
        if (refused.size() >= REFUSED_KEPT && (nearestRefused == null || h >= nearestRefused.h)) return;
        Refused r = new Refused();
        r.h = h;
        r.from = new int[] { from.x, from.y, from.z };
        r.to = new int[] { x, y, z };
        r.why = why;
        r.cell = cell;
        r.offset = o;
        r.rise = rise;
        r.ground = ground;
        if (refused.size() < REFUSED_KEPT) refused.put(key, r);
        if (nearestRefused == null || h < nearestRefused.h) nearestRefused = r;
    }

    /**
     * The jump that was looked at and is not made, as a clause: the one to this floor when there is one, else the
     * one whose floor is nearest the goal, if nearer than h; null when there is none or a way reaches its floor.
     */
    private String notMadeText(int[] floor, double h) {
        Refused r = floor == null ? null : refused.get(NavWorld.key(floor[0], floor[1], floor[2]));
        if (r == null) r = nearestRefused;
        if (r == null || r.h >= h || nodes.get(NavWorld.key(r.to[0], r.to[1], r.to[2])) != null) return null;
        StringBuilder sb = new StringBuilder("the jump from (").append(r.from[0]).append(",").append(r.from[1])
            .append(",").append(r.from[2]).append(") to (").append(r.to[0]).append(",").append(r.to[1])
            .append(",").append(r.to[2]).append(") is not made: ");
        if (r.why == FROM_NOT_PLAIN) {
            int fy = nav.cls(r.from[0], r.from[1], r.from[2]) == NavWorld.SLAB ? r.from[1] : r.from[1] - 1;
            return sb.append("it would take off from ").append(nav.blockId(r.from[0], fy, r.from[2]))
                .append(", and jumps are made only from plain ground (not ice, soul sand or slime)").toString();
        }
        if (r.why == NOT_PLAIN) {
            int fy = nav.cls(r.to[0], r.to[1], r.to[2]) == NavWorld.SLAB ? r.to[1] : r.to[1] - 1;
            return sb.append("it would land on ").append(nav.blockId(r.to[0], fy, r.to[2]))
                .append(", and jumps land only on plain ground with room over it (not ice, soul sand or slime)").toString();
        }
        if (r.why == IN_THE_WAY) {
            return sb.append(nav.blockId(r.cell[0], r.cell[1], r.cell[2])).append(" at (")
                .append(r.cell[0]).append(",").append(r.cell[1]).append(",").append(r.cell[2])
                .append(") is in the way of the body").toString();
        }
        if (r.why == TOO_DEEP) {
            if (r.rise > maxDrop + 1.0e-6) {
                return sb.append(String.format(java.util.Locale.ROOT, "it drops %.1f blocks, and maxDrop is %d", r.rise, maxDrop)).toString();
            }
            return sb.append(String.format(java.util.Locale.ROOT, "it falls %.2f blocks from the top of the jump, past maxDrop=%d", r.rise + Leaps.JUMP_RISE, Math.max(SAFE_DROP, maxDrop))).toString();
        }
        double clears = Leaps.clears(r.offset, r.rise, canRun, pace, r.ground);
        sb.append(clears <= -0.99 ? "it does not reach" : String.format(java.util.Locale.ROOT, "it comes down %.2f blocks short", Math.max(0, -clears)));
        if (!canRun) sb.append("; the body cannot run now");
        else if (r.ground.behind < Leaps.FURTHEST_BACK) sb.append("; there is floor to run up on for ").append(r.ground.behind).append(r.ground.behind == 1 ? " block" : " blocks").append(" behind the take-off");
        return sb.toString();
    }

    private static final int NO_LANDING = Integer.MIN_VALUE;

    /**
     * How many cells higher (negative: lower) than y the cell is in which a jump toward this column comes to stand,
     * on a floor or a slab, with the way down to it open; NO_LANDING when there is none within a jump up and the
     * drop limit.
     */
    private int landing(int x, int y, int z, int extra) {
        byte up = nav.cls(x, y + 1, z);
        int sup = stand(x, y + 1, z);
        if (canStop(sup) && (up == NavWorld.OPEN || up == NavWorld.SLAB)) return 1;
        int limit = Math.min(maxDrop, Leaps.DEEPEST) + extra;
        for (int k = 0; k <= limit; k++) {
            byte feet = nav.cls(x, y - k, z);
            if (feet != NavWorld.OPEN && feet != NavWorld.SLAB) return NO_LANDING;
            int sk = stand(x, y - k, z);
            if (canStop(sk)) return nav.nearHazard(x, y - k, z) ? NO_LANDING : -k;
            if (feet == NavWorld.SLAB) return NO_LANDING;
        }
        return NO_LANDING;
    }

    /**
     * Whether the body can pass over the cells between the two floors, and at least one of them has no floor (with
     * a floor all the way it is a walk). The way is open from the floor it leaves up, and near a floor it comes down
     * to, from that floor up.
     */
    private boolean crosses(Leaps.Offset o, Leaps.Jump jump, int x, int y, int by, int z, int landY, boolean high) {
        boolean gap = false;
        Leaps.Sweep sweep = jump.sweep;
        for (int i = 0; i < o.cells.length; i++) {
            if (!sweep.over(i)) continue;
            int cx = x + o.cells[i][0], cz = z + o.cells[i][1];
            boolean leaves = o.cells[i][0] == 0 && o.cells[i][1] == 0, lands = o.cells[i][0] == o.dx && o.cells[i][1] == o.dz;
            double lowY = y + sweep.low[i], highY = y + sweep.high[i];
            if (!high) highY = Math.min(highY, by + 3.0 - 1.0e-4);
            // Where the body is over this cell: from its feet at their lowest there to its head at its highest.
            int lowest = (int) Math.floor(lowY + 1.0e-6), highest = (int) Math.floor(highY - 1.0e-6);
            if (!high) highest = Math.min(highest, by + 2);
            // The floors it leaves and lands on are under it, not in its way.
            if (leaves) {
                lowest = Math.max(lowest, by);
                lowY = Math.max(lowY, by);
            } else if (lands) {
                int landBody = nav.cls(cx, landY, cz) == NavWorld.SLAB ? landY + 1 : landY;
                lowest = Math.max(lowest, landBody);
                lowY = Math.max(lowY, landBody);
            } else {
                for (int hy = Math.min(y, lowest); hy <= y; hy++) {
                    if (nav.nearHazard(cx, hy, cz)) return false;
                }
                int midStand = stand(cx, y, cz);
                if (midStand == 0 || pipeFooting(midStand)) gap = true;
            }
            for (int cy = lowest; cy <= highest; cy++) {
                if (!nav.jumpSliceClear(cx, cy, cz, lowY, highY)) {
                    inTheWay = new int[] { cx, cy, cz };
                    return false;
                }
            }
        }
        return gap;
    }

    private boolean openAbove(int x, int y, int z) {
        return nav.cls(x, y, z) == NavWorld.OPEN && nav.cls(x, y + 1, z) == NavWorld.OPEN && nav.cls(x, y + 2, z) == NavWorld.OPEN;
    }

    /**
     * A cell to jump over: open for a body (or holding a low floor pipe/obstacle the jump arc may clear), with no
     * plain floor to walk across, and no lava or fire in it or right by it.
     */
    private boolean gapToLeap(int x, int y, int z) {
        if (nav.nearHazard(x, y, z) || nav.cls(x, y + 1, z) != NavWorld.OPEN) return false;
        byte feet = nav.cls(x, y, z);
        if (feet == NavWorld.OPEN) {
            int s = stand(x, y, z);
            return s == 0 || pipeFooting(s);
        }
        return feet == NavWorld.OBSTACLE || feet == NavWorld.SLAB;
    }

    private static boolean passable(byte c) {
        return c == NavWorld.OPEN || c == NavWorld.WATER || c == NavWorld.CLIMB;
    }

    /** Cost to have a cell open: 0 if it is, the digging time if it may be broken, -1 if it cannot be. */
    private int openCost(int x, int y, int z) {
        byte c = nav.cls(x, y, z);
        if (passable(c)) return 0;
        if (c == NavWorld.HAZARD || c == NavWorld.UNLOADED) return -1;
        if (c == NavWorld.DOOR) return DOOR_COST;
        return nav.breakCost(x, y, z);
    }

    /** Cost to have a cell open above {@code minClearY}: 0 if clear, digging time if breakable, -1 if blocked. */
    private int openCostAbove(int x, int y, int z, double minClearY) {
        if (nav.headClear(x, y, z, minClearY, swim)) return 0;
        return openCost(x, y, z);
    }

    private double surfaceOffset(int x, int y, int z, int footing) {
        if (footing == 2) return 0.5;
        if (footing == PIPE_LOW) {
            NavWorld.StepSupport s = nav.lowStep(x, y, z);
            return s != null ? s.centerTop : 0.5;
        }
        if (footing == PIPE_HIGH) {
            NavWorld.StepSupport s = nav.highStep(x, y - 1, z);
            return s != null ? s.centerTop - 1.0 : 0.0;
        }
        if (footing == 3 || nav.cls(x, y, z) == NavWorld.CLIMB) return 0.0;
        return nav.floorHeight(x, y, z);
    }

    private double entryOffset(int x, int y, int z, int footing) {
        if (footing == 2) return 0.5;
        if (footing == PIPE_LOW) {
            NavWorld.StepSupport s = nav.lowStep(x, y, z);
            return s != null ? s.entryTop : 0.5;
        }
        if (footing == PIPE_HIGH) {
            NavWorld.StepSupport s = nav.highStep(x, y - 1, z);
            return s != null ? s.entryTop - 1.0 : 0.0;
        }
        return surfaceOffset(x, y, z, footing);
    }

    private boolean unflooredPipe(int x, int y, int z, int footing) {
        if (!pipeFooting(footing)) return false;
        int supportY = footing == PIPE_LOW ? y : y - 1;
        return !nav.backedByFloor(x, supportY, z, maxDrop);
    }

    /** Whether stepping onto an unfloored 1-block pipe at (px, py, pz) along (dx, dz) has real floor straight ahead. */
    private boolean realFloorAhead(int px, int py, int pz, int dx, int dz) {
        int bx = px + dx, bz = pz + dz;
        for (int dy = 1; dy >= -Math.max(1, maxDrop); dy--) {
            if (py + dy < 1 || py + dy > 254) continue;
            int st = stand(bx, py + dy, bz);
            if (st == 1 || st == 2) return true;
        }
        return false;
    }

    private boolean horizontalLaneClear(int fx, int fy, int fz, int fFoot, boolean fromCleared, int tx, int ty, int tz,
        int tFoot) {
        byte f0 = nav.cls(fx, fy, fz), f1 = nav.cls(fx, fy + 1, fz);
        byte t0 = nav.cls(tx, ty, tz), t1 = nav.cls(tx, ty + 1, tz);
        boolean fHasWall = !fromCleared && ((f0 == NavWorld.OBSTACLE && fFoot != PIPE_LOW) || f1 == NavWorld.OBSTACLE);
        boolean tHasWall = (t0 == NavWorld.OBSTACLE && tFoot != PIPE_LOW) || t1 == NavWorld.OBSTACLE;
        if (!fHasWall && !tHasWall) return true;
        double fLow = fy + surfaceOffset(fx, fy, fz, fFoot);
        double tLow = ty + entryOffset(tx, ty, tz, tFoot);
        double baseY = Math.max(fLow, tLow);
        if (fromCleared) return nav.clearColumnLane(tx, tz, baseY + 0.02, baseY + 1.80, swim) != null;
        return nav.cardinalLaneClear(fx, fz, tx, tz, baseY + 0.02, baseY + 1.80, swim);
    }

    /** How far down feet that let go in this cell find ground, or a ladder that catches them; 0 if not within the limit. */
    private int fall(int x, int y, int z, double fromHeight, boolean allowUnflooredPipe, int dx, int dz) {
        int limit = Math.max(1, maxDrop);
        for (int k = 1; k <= limit; k++) {
            int ty = y - k;
            byte below = nav.cls(x, ty, z);
            int s = stand(x, ty, z);
            if (s != 0 && (!unflooredPipe(x, ty, z, s) || (allowUnflooredPipe && realFloorAhead(x, ty, z, dx, dz)))) {
                boolean onCellItself = s == 2 || s == PIPE_LOW;
                if (onCellItself || passable(below)) {
                    double drop = k + fromHeight - surfaceOffset(x, ty, z, s);
                    double maxAllowed = maxDrop == 0 ? 0.5 : maxDrop;
                    if (s == 3 || below == NavWorld.CLIMB || drop <= maxAllowed + 1.0e-6) return k;
                    return 0;
                }
            }
            if (!passable(below) || below == NavWorld.CLIMB) return 0;
        }
        return 0;
    }

    private void expand(Node n) {
        int x = n.x, y = n.y, z = n.z;
        if (fly) {
            flyOn(n);
            // In the air there is nothing to walk on, dig or build from.
            if (inAir(n)) return;
        }
        int rawHere = stand(x, y, z);
        boolean fromCleared = n != start && rawHere == 0;
        int here = n == start ? Math.max(1, rawHere) : (rawHere == 0 ? 1 : rawHere); // 0 -> reached by breaking/opening into solid floor
        boolean underWater = !swim && submerged(x, y, z);
        boolean inWater = here == 3 || underWater;
        double hereOff = surfaceOffset(x, y, z, here);
        double hereY = y + hereOff;
        boolean hereElevatedInCell = here == 2 || here == PIPE_LOW;
        boolean hereUnflooredPipe = unflooredPipe(x, y, z, here);
        boolean mayEnterUnflooredPipe = n == start || here == 1 || here == 2;

        for (int[] d : DIRS) {
            // An unfloored pipe suspended over a >maxDrop drop is crossed straight onto real floor only.
            if (hereUnflooredPipe && n.parent != null && (d[0] != x - n.parent.x || d[1] != z - n.parent.z)) continue;
            int nx = x + d[0], nz = z + d[1];

            // Same level.
            int s = stand(nx, y, nz);
            boolean pipeStepAllowed = !hereUnflooredPipe || (s == 1 || s == 2);
            if (s != 0 && !pipeStepAllowed) s = 0;
            if (s != 0 && unflooredPipe(nx, y, nz, s) && (!mayEnterUnflooredPipe || !realFloorAhead(nx, y, nz, d[0], d[1]))) s = 0;
            if (s != 0 && !horizontalLaneClear(x, y, z, here, fromCleared, nx, y, nz, s)) s = 0;

            boolean toElevatedInCell = s == 2 || s == PIPE_LOW;
            double toEntryY = s != 0 ? y + entryOffset(nx, y, nz, s) : y;
            double sameRise = toEntryY - hereY;
            int slabHeadroom = 0;
            if (s != 0) {
                if (toElevatedInCell && sameRise > 0.02) {
                    int h1 = sameRise > 0.501 ? openCostAbove(x, y + 1, z, y + 2.0) : 0;
                    int h2 = openCostAbove(x, y + 2, z, toEntryY + 1.82);
                    slabHeadroom = h1 < 0 || h2 < 0 ? -1 : h1 + h2;
                } else if (hereElevatedInCell && hereY - (y + surfaceOffset(nx, y, nz, s)) > 0.02) {
                    slabHeadroom = openCostAbove(nx, y + 2, nz, hereY + 1.82);
                }
            }
            if (s != 0 && slabHeadroom >= 0) {
                double waterCost = s == 3 ? (nav.cls(nx, y - 1, nz) == NavWorld.WATER ? DEEP_WATER_FACTOR : WATER_FACTOR)
                    : (inWater ? WATER_FACTOR : 1.0);
                double hopCost = sameRise > 0.501 ? JUMP : 0.0;
                double pipeCost = pipeFooting(s) ? PIPE_STEP_COST : 0.0;
                relax(n, nx, y, nz, TRAVERSE, WALK * waterCost + slabHeadroom + hopCost + pipeCost);
            } else if (!hereUnflooredPipe && underWater && submerged(nx, y, nz)) {
                relax(n, nx, y, nz, TRAVERSE, WALK * DEEP_WATER_FACTOR);
            } else if (!hereUnflooredPipe && nav.plateOpensIronDoor(x, y, z, nx, nz) && nav.cls(nx, y - 1, nz) == NavWorld.SOLID && !nav.nearHazard(nx, y, nz)) {
                relax(n, nx, y, nz, TRAVERSE, WALK + DOOR_COST);
            } else if (!hereUnflooredPipe && nav.cls(nx, y - 1, nz) == NavWorld.SOLID && !nav.nearHazard(nx, y, nz)) {
                int c1 = openCost(nx, y, nz), c2 = openCost(nx, y + 1, nz);
                int c3 = hereElevatedInCell ? openCostAbove(nx, y + 2, nz, hereY + 1.82) : 0;
                if (c1 >= 0 && c2 >= 0 && c3 >= 0 && c1 + c2 + c3 > 0) {
                    relax(n, nx, y, nz, TRAVERSE, WALK + c1 + c2 + c3);
                }
            }

            // Up one. From a full block onto a half block a level higher is a 1.5 rise, too much for one jump.
            int up = stand(nx, y + 1, nz);
            if (up != 0 && hereUnflooredPipe && up != 1 && up != 2) up = 0;
            if (up != 0 && unflooredPipe(nx, y + 1, nz, up) && (!mayEnterUnflooredPipe || !realFloorAhead(nx, y + 1, nz, d[0], d[1]))) up = 0;
            if (up != 0 && !horizontalLaneClear(x, y, z, here, fromCleared, nx, y + 1, nz, up)) up = 0;
            if (up != 0) {
                double upEntryY = (y + 1) + entryOffset(nx, y + 1, nz, up);
                double rise = upEntryY - hereY;
                if (rise <= 1.01) {
                    boolean needsJump = rise > 0.501;
                    int h1 = needsJump ? openCostAbove(x, y + 1, z, y + 2.0) : 0;
                    int h2 = openCostAbove(x, y + 2, z, upEntryY + 1.82);
                    int h3 = upEntryY + 1.82 > y + 3.0 ? openCostAbove(x, y + 3, z, upEntryY + 1.82) : 0;
                    if (h1 >= 0 && h2 >= 0 && h3 >= 0) {
                        double jumpCost = needsJump ? JUMP : 0.0;
                        double pipeCost = pipeFooting(up) ? PIPE_STEP_COST : 0.0;
                        relax(n, nx, y + 1, nz, ASCEND, WALK + jumpCost + pipeCost + h1 + h2 + h3);
                    }
                }
            } else if (!hereUnflooredPipe && nav.cls(nx, y, nz) == NavWorld.SOLID && !nav.nearHazard(nx, y + 1, nz)) {
                int headroom = openCost(x, y + 2, z);
                int h1 = openCostAbove(x, y + 1, z, y + 2.0);
                if (headroom >= 0 && h1 >= 0) {
                    int c1 = openCost(nx, y + 1, nz), c2 = openCost(nx, y + 2, nz);
                    if (c1 >= 0 && c2 >= 0 && c1 + c2 > 0) {
                        relax(n, nx, y + 1, nz, ASCEND, WALK + JUMP + headroom + h1 + c1 + c2);
                    }
                }
            }

            // Off the edge and down: onto the ground, a recessed pipe, or onto a ladder below, which catches the bot.
            if (s == 0 && nav.cls(nx, y - 1, nz) != NavWorld.SOLID) {
                int c1 = openCost(nx, y, nz), c2 = openCostAbove(nx, y + 1, nz, hereY + 1.82);
                int c3 = hereElevatedInCell ? openCostAbove(nx, y + 2, nz, hereY + 1.82) : 0;
                int k = c1 >= 0 && c2 >= 0 && c3 >= 0
                    ? fall(nx, y, nz, hereOff, !hereUnflooredPipe && mayEnterUnflooredPipe, d[0], d[1])
                    : 0;
                if (k > 0) {
                    int downStand = stand(nx, y - k, nz);
                    if (!hereUnflooredPipe || downStand == 1 || downStand == 2) {
                        if (horizontalLaneClear(x, y, z, here, fromCleared, nx, y - k, nz, downStand)) {
                            double pipeCost = pipeFooting(downStand) ? PIPE_STEP_COST : 0.0;
                            relax(n, nx, y - k, nz, DESCEND, WALK + FALL_PER_BLOCK * k + pipeCost + c1 + c2 + c3);
                        }
                    }
                }
            }
        }

        if ((here == 1 || here == 2) && !inWater) leapFrom(n);

        // Underwater pickups need real water-column edges, not a tunnel under the lake bed; a submerged non-swimming
        // body also rises to air.
        if (swim && nav.cls(x, y, z) == NavWorld.WATER) {
            for (int to = y + 1; to >= y - 1; to -= 2) {
                if (stand(x, to, z) == 3) relax(n, x, to, z, SWIM, WALK * WATER_FACTOR);
            }
        } else if (underWater && (stand(x, y + 1, z) != 0 || submerged(x, y + 1, z))) {
            relax(n, x, y + 1, z, SWIM, WALK * WATER_FACTOR);
        }

        // Up a ladder: from the foot of it or from a cell of it, into the cell of it above. A ladder that starts at
        // head height is reached with a jump.
        if (stand(x, y + 1, z) == HANGING) {
            byte feet = nav.cls(x, y, z);
            if (feet == NavWorld.CLIMB) relax(n, x, y + 1, z, CLIMB_UP, LADDER_UP_COST);
            else if (here == 1 && feet == NavWorld.OPEN) relax(n, x, y + 1, z, CLIMB_UP, LADDER_UP_COST + JUMP);
        }
        // Down a ladder: let go and slide, to the next cell of it or to the ground under it.
        if (here == HANGING) {
            int k = fall(x, y, z, 0.0, false, 0, 0);
            boolean ladder = k > 0 && nav.cls(x, y - k, z) == NavWorld.CLIMB;
            if (k > 0) {
                relax(n, x, y - k, z, CLIMB_DOWN, ladder ? LADDER_DOWN_COST * k : LADDER_DOWN_COST + FALL_PER_BLOCK * k);
            }
        }

        if (here == 1) {
            for (int dir = 0; dir < 2; dir++) {
                int to = nav.elevatorTarget(x, y, z, dir == 0);
                if (to >= 0) relax(n, x, to, z, ELEVATOR, ELEVATOR_COST);
            }
        }
        // Not at the foot of a ladder: a block cannot go where the ladder is, nor the floor be dug from under it.
        // Not on an elevator either: measured on the test server, a bot jumping on one to put a block under itself
        // never got the block to go down there, and a block on top of an elevator would stop it working anyway.
        if (here == 1 && nav.cls(x, y, z) != NavWorld.CLIMB && !nav.onElevator(x, y, z)) {
            // Pillar up: jump and put a block under the feet.
            if (canPillar && nav.cls(x, y + 1, z) != NavWorld.CLIMB) {
                int headroom = openCost(x, y + 2, z);
                if (headroom >= 0 && !nav.nearHazard(x, y + 1, z)) {
                    relax(n, x, y + 1, z, PILLAR, PILLAR_COST + headroom);
                }
            }
            // Dig down one, only onto solid ground.
            int floor = nav.breakCost(x, y - 1, z);
            if (maxDrop >= 1 && floor >= 0 && nav.cls(x, y - 2, z) == NavWorld.SOLID && !nav.nearHazard(x, y - 1, z)) {
                relax(n, x, y - 1, z, DIG_DOWN, floor + 4.0);
            }
        }
    }

    private double[][] crowd;
    private double crowdRadiusSq;
    private double crowdFactor = 1;

    /**
     * Makes a step that ends within {@code radius} blocks of one of the points cost {@code factor} times what it
     * would: the way then keeps clear of them where another way is not much longer.
     */
    public PathSearch avoid(double[][] points, double radius, double factor) {
        crowd = points == null || points.length == 0 ? null : points;
        crowdRadiusSq = radius * radius;
        crowdFactor = factor;
        return this;
    }

    private double crowding(int x, int y, int z) {
        if (crowd == null) return 1;
        for (double[] at : crowd) {
            double dx = x + 0.5 - at[0], dy = y - at[1], dz = z + 0.5 - at[2];
            if (dx * dx + dy * dy + dz * dz <= crowdRadiusSq) return crowdFactor;
        }
        return 1;
    }

    /** Returns the node when this way to it is the best so far, null when it is not. */
    private Node relax(Node from, int x, int y, int z, byte move, double cost) {
        double walked = from.walked + Math.hypot(x - from.x, z - from.z) + Math.abs(y - from.y);
        if (maxWalk > 0 && walked > maxWalk + 1.0e-6) {
            hitMaxWalk = true;
            return null;
        }
        long k = NavWorld.key(x, y, z);
        Node n = nodes.get(k);
        double g = from.g + cost * crowding(x, y, z);
        if (n == null) {
            n = new Node(x, y, z);
            n.h = goal.heuristic(x, y, z);
            nodes.put(k, n);
        } else if (n.closed || g >= n.g) {
            return null;
        }
        n.g = g;
        n.walked = walked;
        n.f = g + n.h * HEURISTIC_WEIGHT;
        n.parent = from;
        n.move = move;
        n.leap = null;
        n.leapLine = null;
        open.add(new Entry(n));
        return n;
    }
}
