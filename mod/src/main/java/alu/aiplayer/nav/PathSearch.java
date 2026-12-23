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
     * running for the wider ones. Only where missing the jump is a fall the walk may take, or into water.
     */
    public static final byte LEAP = 11;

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
    /** The widest gap jumped: a running jump clears three cells with room to spare, four only with a long run. */
    private static final int WIDEST_LEAP = 3;
    /** Lining up, and what a miss would cost, on top of the way across. */
    private static final double LEAP_COST = 12.0;
    private static final double HEURISTIC_WEIGHT = 1.3;
    /** How far a bot that can be hurt will let itself fall. */
    public static final int SAFE_DROP = 3;
    /** How far one that cannot be hurt will: off a roof, not down a ravine. */
    public static final int FEARLESS_DROP = 40;
    private static final int[][] DIRS = { { 1, 0 }, { -1, 0 }, { 0, 1 }, { 0, -1 } };
    private static final int[][] FLY_DIRS = { { 1, 0, 0 }, { -1, 0, 0 }, { 0, 0, 1 }, { 0, 0, -1 }, { 0, 1, 0 }, { 0, -1, 0 } };

    private static final class Node {

        final int x, y, z;
        double g, f, h;
        Node parent;
        byte move;
        boolean closed;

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
    private final java.util.Set<Long> noLeapFrom;
    /** The deepest fall a missed jump across a gap may be. */
    private final int leapFall;
    private int refusedLeaps;
    private int[] riskyLeap;
    private final Map<Long, Node> nodes = new HashMap<>();
    private final PriorityQueue<Entry> open = new PriorityQueue<>();
    private final Node start;
    private Node best;
    private int expanded;
    private Status status = Status.RUNNING;
    private List<Step> path = Collections.emptyList();
    private double progress;

    public PathSearch(NavWorld nav, int sx, int sy, int sz, Goal goal, boolean canPillar, int maxNodes,
        int maxDrop) {
        this(nav, sx, sy, sz, goal, canPillar, maxNodes, maxDrop, false);
    }

    public PathSearch(NavWorld nav, int sx, int sy, int sz, Goal goal, boolean canPillar, int maxNodes,
        int maxDrop, boolean swim) {
        this(nav, sx, sy, sz, goal, canPillar, maxNodes, maxDrop, swim, false);
    }

    /**
     * @param fly the bot may fly as in creative mode, so the way may go through the air
     */
    public PathSearch(NavWorld nav, int sx, int sy, int sz, Goal goal, boolean canPillar, int maxNodes,
        int maxDrop, boolean swim, boolean fly) {
        this(nav, sx, sy, sz, goal, canPillar, maxNodes, maxDrop, swim, fly, Collections.<Long>emptySet());
    }

    /**
     * @param noLeapFrom cells a jump across a gap is not to start from: ones this walk has already missed from
     */
    public PathSearch(NavWorld nav, int sx, int sy, int sz, Goal goal, boolean canPillar, int maxNodes,
        int maxDrop, boolean swim, boolean fly, java.util.Set<Long> noLeapFrom) {
        this(nav, sx, sy, sz, goal, canPillar, maxNodes, maxDrop, swim, fly, noLeapFrom, maxDrop);
    }

    /**
     * @param leapFall the deepest fall a missed jump across a gap may be: the drop limit for a walk, more for a
     *                 search that only finds out what a deeper one would open
     */
    public PathSearch(NavWorld nav, int sx, int sy, int sz, Goal goal, boolean canPillar, int maxNodes,
        int maxDrop, boolean swim, boolean fly, java.util.Set<Long> noLeapFrom, int leapFall) {
        this.swim = swim;
        this.fly = fly;
        this.noLeapFrom = noLeapFrom;
        this.leapFall = leapFall;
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

    public Status status() {
        return status;
    }

    public List<Step> path() {
        return path;
    }

    public int expanded() {
        return expanded;
    }

    /** How many jumps across a gap the search left out only because missing them would be too deep a fall. */
    public int refusedLeaps() {
        return refusedLeaps;
    }

    /**
     * Of the path's jumps across a gap, the one whose miss is the deepest fall beyond the drop limit, as
     * {x, y, z of the cell it starts from, cells of gap, blocks of fall}; null when the path has none.
     */
    public int[] riskyLeap() {
        return riskyLeap;
    }

    /** How much nearer the goal the path's end is than its start, by the goal's own estimate. */
    public double progress() {
        return progress;
    }

    /** Works for about the given time, then returns the status so far. */
    public Status step(long budgetNanos) {
        if (status != Status.RUNNING) return status;
        long deadline = System.nanoTime() + budgetNanos;
        int sinceCheck = 0;
        while (true) {
            Entry e = open.poll();
            Node n = e == null ? null : e.node;
            if (n == null) {
                // Everything reachable has been seen. Heading for the closest point only helps if part of the
                // world was unloaded and may open up on the way.
                if (best != start && nav.sawUnloaded) return finish(best, Status.PARTIAL);
                return finish(null, Status.NONE);
            }
            if (n.closed || e.f > n.f) continue;
            n.closed = true;
            // A cell where the bot only hangs on a ladder, or hovers, is no place to stop.
            if (goal.reached(n.x, n.y, n.z) && stand(n.x, n.y, n.z) != HANGING && !inAir(n)) return finish(n, Status.FOUND);
            if (n.h < best.h) best = n;
            if (++expanded >= maxNodes) {
                return best != start && best.h < start.h - 0.5 ? finish(best, Status.PARTIAL)
                    : finish(null, Status.NONE);
            }
            expand(n);
            if (++sinceCheck >= 16) {
                sinceCheck = 0;
                if (System.nanoTime() > deadline) return Status.RUNNING;
            }
        }
    }

    private Status finish(Node end, Status result) {
        status = result;
        if (end != null) {
            // A way that only gets closer does not end in the air: it ends at the last place to stand.
            while (end.parent != null && inAir(end)) end = end.parent;
            progress = start.h - end.h;
            List<Step> steps = new ArrayList<>();
            for (Node n = end; n != null && n.parent != null; n = n.parent) {
                steps.add(new Step(n.x, n.y, n.z, n.move));
                if (n.move == LEAP) noteRisk(n.parent, n);
            }
            Collections.reverse(steps);
            path = steps;
        }
        open.clear();
        nodes.clear();
        return status;
    }

    // ---- world model ----------------------------------------------------------------------------------------

    /** Feet in a ladder cell with nothing under them: holding on, not standing. */
    private static final int HANGING = 4;

    /**
     * 0 cannot stand, 1 on a full block (or at the foot of a ladder), 2 on a half block, 3 in water (surface only
     * unless swimming was requested), 4 hanging on a ladder.
     */
    private int stand(int x, int y, int z) {
        byte feet = nav.cls(x, y, z);
        byte head = nav.cls(x, y + 1, z);
        if (feet == NavWorld.SLAB) {
            return passable(head) && nav.passable(x, y + 2, z) && !nav.nearHazard(x, y, z) ? 2 : 0;
        }
        if (feet == NavWorld.WATER) {
            return (head == NavWorld.OPEN || (swim && head == NavWorld.WATER)) && !nav.nearHazard(x, y, z) ? 3 : 0;
        }
        if (feet == NavWorld.CLIMB) {
            if (!passable(head) || nav.nearHazard(x, y, z)) return 0;
            return nav.cls(x, y - 1, z) == NavWorld.SOLID ? 1 : HANGING;
        }
        if (feet != NavWorld.OPEN || !passable(head)) return 0;
        if (nav.cls(x, y - 1, z) != NavWorld.SOLID) return 0;
        return nav.nearHazard(x, y, z) ? 0 : 1;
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
        return y >= 1 && y < FLY_CEILING
            && nav.cls(x, y, z) == NavWorld.OPEN
            && nav.cls(x, y + 1, z) == NavWorld.OPEN
            && nav.cls(x, y + 2, z) == NavWorld.OPEN
            && !nav.nearHazard(x, y, z);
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
     * Jumps from a floor across cells without one. A jump rises 1.25, so the way has to be open three cells high,
     * over the floor it leaves and the one it lands on too. The widest is run at from the cell behind, which has to
     * be a floor as well.
     */
    private void leapFrom(Node n) {
        int x = n.x, y = n.y, z = n.z;
        if (!openAbove(x, y, z)) return;
        for (int[] d : DIRS) {
            int worst = 0;
            for (int gap = 1; gap <= WIDEST_LEAP; gap++) {
                int gx = x + d[0] * gap, gz = z + d[1] * gap;
                int fall = fallInGap(gx, y, gz);
                if (fall < 0) break;
                worst = Math.max(worst, fall);
                int lx = gx + d[0], lz = gz + d[1];
                if (stand(lx, y, lz) != 1 || !openAbove(lx, y, lz)) continue;
                if (gap == WIDEST_LEAP && stand(x - d[0], y, z - d[1]) == 0) break;
                if (worst > leapFall) refusedLeaps++;
                else relax(n, lx, y, lz, LEAP, WALK * (gap + 1) + JUMP + LEAP_COST);
                break;
            }
        }
    }

    private boolean openAbove(int x, int y, int z) {
        return nav.cls(x, y, z) == NavWorld.OPEN && nav.cls(x, y + 1, z) == NavWorld.OPEN && nav.cls(x, y + 2, z) == NavWorld.OPEN;
    }

    /**
     * For a cell to jump over (open three high, nothing to stand on): how far a body that misses the jump falls in
     * it before it stands, 0 when it falls into water. -1 when it is no such cell, or the fall is past any a walk
     * takes, or lava or fire is on the way down.
     */
    private int fallInGap(int x, int y, int z) {
        if (!openAbove(x, y, z) || stand(x, y, z) != 0 || nav.nearHazard(x, y, z)) return -1;
        for (int k = 1; k <= FEARLESS_DROP; k++) {
            byte below = nav.cls(x, y - k, z);
            if (nav.nearHazard(x, y - k, z)) return -1;
            if (below == NavWorld.WATER) return 0;
            if (below != NavWorld.OPEN && below != NavWorld.CLIMB) return -1;
            if (stand(x, y - k, z) != 0) return k;
        }
        return -1;
    }

    /** Keeps the path's jump whose miss is the deepest fall past the drop limit. */
    private void noteRisk(Node from, Node to) {
        int dx = Integer.signum(to.x - from.x), dz = Integer.signum(to.z - from.z);
        int gap = Math.abs(to.x - from.x) + Math.abs(to.z - from.z) - 1;
        int worst = 0;
        for (int i = 1; i <= gap; i++) worst = Math.max(worst, fallInGap(from.x + dx * i, from.y, from.z + dz * i));
        if (worst > maxDrop && (riskyLeap == null || worst > riskyLeap[4])) riskyLeap = new int[] { from.x, from.y, from.z, gap, worst };
    }

    private static boolean openOrWater(byte c) {
        return c == NavWorld.OPEN || c == NavWorld.WATER;
    }

    private static boolean passable(byte c) {
        return c == NavWorld.OPEN || c == NavWorld.WATER || c == NavWorld.CLIMB;
    }

    /** Cost to have a cell open: 0 if it is, the digging time if it may be broken, -1 if it cannot be. */
    private int openCost(int x, int y, int z) {
        byte c = nav.cls(x, y, z);
        if (c == NavWorld.OPEN || c == NavWorld.WATER || c == NavWorld.CLIMB) return 0;
        if (c == NavWorld.HAZARD || c == NavWorld.UNLOADED) return -1;
        if (c == NavWorld.DOOR) return DOOR_COST;
        return nav.breakCost(x, y, z);
    }

    private void expand(Node n) {
        int x = n.x, y = n.y, z = n.z;
        if (fly) {
            flyOn(n);
            // In the air there is nothing to walk on, dig or build from.
            if (inAir(n)) return;
        }
        int here = n == start ? Math.max(1, stand(x, y, z)) : stand(x, y, z);
        if (here == 0) here = 1; // reached by breaking into a cell whose floor is solid
        boolean inWater = here == 3;

        for (int[] d : DIRS) {
            int nx = x + d[0], nz = z + d[1];

            // Same level.
            int s = stand(nx, y, nz);
            if (s != 0) {
                relax(n, nx, y, nz, TRAVERSE, WALK * (s == 3 || inWater ? WATER_FACTOR : 1.0));
            } else if (nav.cls(nx, y - 1, nz) == NavWorld.SOLID && !nav.nearHazard(nx, y, nz)) {
                int c1 = openCost(nx, y, nz), c2 = openCost(nx, y + 1, nz);
                if (c1 >= 0 && c2 >= 0 && c1 + c2 > 0) relax(n, nx, y, nz, TRAVERSE, WALK + c1 + c2);
            }

            // Up one. From a full block onto a half block a level higher is a 1.5 rise, too much for one jump.
            int headroom = openCost(x, y + 2, z);
            if (headroom >= 0) {
                int up = stand(nx, y + 1, nz);
                if (up == 1 || (up == 2 && here == 2)) {
                    relax(n, nx, y + 1, nz, ASCEND, WALK + JUMP + headroom);
                } else if (up == 0 && nav.cls(nx, y, nz) == NavWorld.SOLID && !nav.nearHazard(nx, y + 1, nz)) {
                    int c1 = openCost(nx, y + 1, nz), c2 = openCost(nx, y + 2, nz);
                    if (c1 >= 0 && c2 >= 0 && c1 + c2 > 0) {
                        relax(n, nx, y + 1, nz, ASCEND, WALK + JUMP + headroom + c1 + c2);
                    }
                }
            }

            // Off the edge and down: onto the ground, or onto a ladder below, which catches the bot.
            if (s == 0 && nav.cls(nx, y - 1, nz) != NavWorld.SOLID) {
                int c1 = openCost(nx, y, nz), c2 = openCost(nx, y + 1, nz);
                if (c1 >= 0 && c2 >= 0) {
                    for (int k = 1; k <= maxDrop; k++) {
                        byte below = nav.cls(nx, y - k, nz);
                        if (below == NavWorld.CLIMB) {
                            if (stand(nx, y - k, nz) != 0) {
                                relax(n, nx, y - k, nz, DESCEND, WALK + FALL_PER_BLOCK * k + c1 + c2);
                            }
                            break;
                        }
                        if (!openOrWater(below)) break;
                        int land = stand(nx, y - k, nz);
                        if (land != 0) {
                            relax(n, nx, y - k, nz, DESCEND, WALK + FALL_PER_BLOCK * k + c1 + c2);
                            break;
                        }
                    }
                }
            }
        }

        if ((here == 1 || here == 2) && !inWater && !noLeapFrom.contains(NavWorld.key(x, y, z))) leapFrom(n);

        // Underwater pickups need real water-column edges, not a tunnel under the lake bed.
        if (swim && nav.cls(x, y, z) == NavWorld.WATER) {
            if (nav.cls(x, y + 1, z) == NavWorld.WATER && stand(x, y + 1, z) == 3) {
                relax(n, x, y + 1, z, SWIM, WALK * WATER_FACTOR);
            }
            if (nav.cls(x, y - 1, z) == NavWorld.WATER && stand(x, y - 1, z) == 3) {
                relax(n, x, y - 1, z, SWIM, WALK * WATER_FACTOR);
            }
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
            for (int k = 1; k <= maxDrop; k++) {
                byte below = nav.cls(x, y - k, z);
                if (below == NavWorld.CLIMB) {
                    if (stand(x, y - k, z) != 0) relax(n, x, y - k, z, CLIMB_DOWN, LADDER_DOWN_COST * k);
                    break;
                }
                if (!openOrWater(below)) break;
                if (stand(x, y - k, z) != 0) {
                    relax(n, x, y - k, z, CLIMB_DOWN, LADDER_DOWN_COST + FALL_PER_BLOCK * k);
                    break;
                }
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

    private void relax(Node from, int x, int y, int z, byte move, double cost) {
        long k = NavWorld.key(x, y, z);
        Node n = nodes.get(k);
        double g = from.g + cost;
        if (n == null) {
            n = new Node(x, y, z);
            n.h = goal.heuristic(x, y, z);
            nodes.put(k, n);
        } else if (n.closed || g >= n.g) {
            return;
        }
        n.g = g;
        n.f = g + n.h * HEURISTIC_WEIGHT;
        n.parent = from;
        n.move = move;
        open.add(new Entry(n));
    }
}
