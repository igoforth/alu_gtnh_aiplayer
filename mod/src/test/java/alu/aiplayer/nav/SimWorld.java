package alu.aiplayer.nav;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.Set;

import net.minecraft.util.AxisAlignedBB;

/**
 * Terrain kept in memory, for running the route search without the game: cells are open unless set, whole blocks
 * are plain ground, and a broken block costs the same everywhere. It counts what the search asks of it.
 */
final class SimWorld extends NavWorld {

    private final Map<Long, Byte> cells = new HashMap<>();
    private final Map<Long, List<AxisAlignedBB>> customBoxes = new HashMap<>();
    private final Set<Long> narrow = new HashSet<>();
    private final Set<Long> slippery = new HashSet<>();
    private final Set<String> plateDoors = new HashSet<>();
    /** Ticks to break a whole block, or -1 when nothing may be broken. */
    int breakTicks = -1;
    long classifyCalls, boxCalls, groundCalls, groundNanos;

    SimWorld setNarrow(int x, int y, int z) {
        cells.put(key(x, y, z), OBSTACLE);
        narrow.add(key(x, y, z));
        return this;
    }

    SimWorld setBox(int x, int y, int z, byte cls, AxisAlignedBB box) {
        set(x, y, z, cls);
        List<AxisAlignedBB> list = new ArrayList<>(1);
        list.add(box);
        customBoxes.put(key(x, y, z), list);
        return this;
    }

    /**
     * Centered pipe or cable (core plus arms for ForgeDirection mask: 1=DOWN, 2=UP, 4=NORTH, 8=SOUTH, 16=WEST, 32=EAST),
     * matching GregTech MetaPipeEntity's physical collision boxes.
     */
    SimWorld setPipe(int x, int y, int z, double thickness, int connections) {
        double space = (1.0 - thickness) * 0.5;
        List<AxisAlignedBB> boxes = new ArrayList<>();
        boxes.add(AxisAlignedBB.getBoundingBox(x + space, y + space, z + space, x + 1 - space, y + 1 - space, z + 1 - space));
        if ((connections & 1) != 0) boxes.add(AxisAlignedBB.getBoundingBox(x + space, y, z + space, x + 1 - space, y + space, z + 1 - space));
        if ((connections & 2) != 0) boxes.add(AxisAlignedBB.getBoundingBox(x + space, y + 1 - space, z + space, x + 1 - space, y + 1, z + 1 - space));
        if ((connections & 4) != 0) boxes.add(AxisAlignedBB.getBoundingBox(x + space, y + space, z, x + 1 - space, y + 1 - space, z + space));
        if ((connections & 8) != 0) boxes.add(AxisAlignedBB.getBoundingBox(x + space, y + space, z + 1 - space, x + 1 - space, y + 1 - space, z + 1));
        if ((connections & 16) != 0) boxes.add(AxisAlignedBB.getBoundingBox(x, y + space, z + space, x + space, y + 1 - space, z + 1 - space));
        if ((connections & 32) != 0) boxes.add(AxisAlignedBB.getBoundingBox(x + 1 - space, y + space, z + space, x + 1, y + 1 - space, z + 1 - space));
        set(x, y, z, OBSTACLE);
        customBoxes.put(key(x, y, z), boxes);
        return this;
    }

    SimWorld setSlippery(int x, int y, int z) {
        cells.put(key(x, y, z), SOLID);
        slippery.add(key(x, y, z));
        return this;
    }

    SimWorld setPlateIronDoor(int plateX, int y, int plateZ, int doorX, int doorZ) {
        cells.put(key(doorX, y, doorZ), OBSTACLE);
        cells.put(key(doorX, y + 1, doorZ), OBSTACLE);
        plateDoors.add(plateX + "," + y + "," + plateZ + "->" + doorX + "," + doorZ);
        return this;
    }

    SimWorld set(int x, int y, int z, byte c) {
        if (c == OPEN) cells.remove(key(x, y, z));
        else cells.put(key(x, y, z), c);
        return this;
    }

    /** Whole blocks in a box, both corners included. */
    SimWorld fill(int x1, int y1, int z1, int x2, int y2, int z2, byte c) {
        for (int x = Math.min(x1, x2); x <= Math.max(x1, x2); x++) {
            for (int y = Math.min(y1, y2); y <= Math.max(y1, y2); y++) {
                for (int z = Math.min(z1, z2); z <= Math.max(z1, z2); z++) set(x, y, z, c);
            }
        }
        return this;
    }

    /** A column of whole blocks from the bottom of the world up to and including y. */
    SimWorld column(int x, int z, int y) {
        for (int at = Math.max(0, y - 6); at <= y; at++) set(x, at, z, SOLID);
        return this;
    }

    @Override
    protected byte classifyCell(int x, int y, int z) {
        classifyCalls++;
        Byte c = cells.get(key(x, y, z));
        return c == null ? OPEN : c;
    }

    @Override
    protected List<AxisAlignedBB> cellBoxes(int x, int y, int z) {
        boxCalls++;
        List<AxisAlignedBB> out = new ArrayList<>();
        List<AxisAlignedBB> custom = customBoxes.get(key(x, y, z));
        if (custom != null) {
            out.addAll(custom);
            return out;
        }
        Byte c = cells.get(key(x, y, z));
        if (c == null) return out;
        if (c == SOLID) out.add(AxisAlignedBB.getBoundingBox(x, y, z, x + 1, y + 1, z + 1));
        else if (c == SLAB) out.add(AxisAlignedBB.getBoundingBox(x, y, z, x + 1, y + 0.5, z + 1));
        else if (narrow.contains(key(x, y, z))) out.add(AxisAlignedBB.getBoundingBox(x + 0.375, y, z, x + 0.625, y + 1, z + 1));
        return out;
    }

    @Override
    protected boolean plainGround(int x, int y, int z) {
        return !slippery.contains(key(x, y, z));
    }

    @Override
    public boolean plateOpensIronDoor(int fromX, int y, int fromZ, int doorX, int doorZ) {
        return plateDoors.contains(fromX + "," + y + "," + fromZ + "->" + doorX + "," + doorZ);
    }

    @Override
    protected int computeBreakCost(int x, int y, int z) {
        if (breakTicks < 0) return -1;
        byte c = cls(x, y, z);
        if (c != SOLID && c != SLAB) return -1;
        if (cls(x, y + 1, z) == WATER || nearHazard(x, y, z)) return -1;
        return breakTicks + 6;
    }

    @Override
    public Leaps.Ground ground(int x, int y, int z, Leaps.Offset o) {
        groundCalls++;
        long t = System.nanoTime();
        try {
            return super.ground(x, y, z, o);
        } finally {
            groundNanos += System.nanoTime() - t;
        }
    }

    @Override
    public int elevatorTarget(int x, int y, int z, boolean up) {
        return -1;
    }

    @Override
    public boolean onElevator(int x, int y, int z) {
        return false;
    }

    @Override
    public String blockId(int x, int y, int z) {
        return "sim:block";
    }

    // ── Terrains ──

    /** One search to run: where from, where to, and what the body may do. */
    static final class Scenario {

        final String name;
        final SimWorld world;
        final int[] from;
        final Goal goal;
        boolean pillar;
        int maxNodes = 16000;
        /** Whether a way is there to be found (a walled-in goal has none). */
        boolean reachable = true;

        Scenario(String name, SimWorld world, int[] from, Goal goal) {
            this.name = name;
            this.world = world;
            this.from = from;
            this.goal = goal;
        }

        PathSearch search() {
            return new PathSearch(world, from[0], from[1], from[2], goal, pillar, maxNodes, PathSearch.SAFE_DROP, true, false)
                .body(true, 1);
        }
    }

    private static final int GROUND = 64;

    private static SimWorld floor(int x1, int z1, int x2, int z2) {
        return new SimWorld().fill(x1, GROUND - 1, z1, x2, GROUND - 1, z2, SOLID);
    }

    /** Level ground, 120 blocks to walk. */
    static Scenario flat() {
        SimWorld w = floor(-8, -8, 136, 8);
        return new Scenario("flat ground, 120 blocks", w, new int[] { 0, GROUND, 0 }, Goal.near(120, GROUND, 0, 0));
    }

    /** Walls three high with one gap each, alternating sides: the way winds back and forth. */
    static Scenario maze() {
        SimWorld w = floor(-2, -2, 82, 42);
        w.fill(-2, GROUND, -2, 82, GROUND + 2, -2, SOLID).fill(-2, GROUND, 42, 82, GROUND + 2, 42, SOLID);
        w.fill(-2, GROUND, -2, -2, GROUND + 2, 42, SOLID).fill(82, GROUND, -2, 82, GROUND + 2, 42, SOLID);
        for (int i = 1; i <= 19; i++) {
            int x = i * 4;
            w.fill(x, GROUND, -1, x, GROUND + 2, 41, SOLID);
            int gap = i % 2 == 0 ? 0 : 40;
            w.fill(x, GROUND, gap, x, GROUND + 2, gap, OPEN);
        }
        return new Scenario("maze, 20 walls", w, new int[] { 0, GROUND, 20 }, Goal.near(80, GROUND, 20, 0));
    }

    /** Ground that goes up a block at a time, with every third step two blocks high: stairs with jumps up. */
    static Scenario hill() {
        SimWorld w = new SimWorld();
        for (int x = -4; x <= 70; x++) {
            int top = GROUND - 1 + Math.max(0, x / 2);
            for (int z = -6; z <= 6; z++) w.column(x, z, top);
        }
        return new Scenario("hillside, 35 up", w, new int[] { 0, GROUND, 0 }, Goal.near(68, GROUND + 34, 0, 1));
    }

    /** Short platforms over a void, two cells apart and a little to the side, some a block higher: every gap is a jump. */
    static Scenario parkour() {
        SimWorld w = floor(-4, -3, 0, 3);
        Random r = new Random(7);
        int x = 0, z = 0, y = GROUND - 1;
        for (int i = 0; i < 24; i++) {
            boolean up = i % 5 == 4;
            x += up ? 2 : 3;
            z += r.nextInt(3) - 1;
            if (up) y++;
            w.fill(x, y, z, x + 2, y, z, SOLID);
            x += 2;
        }
        w.fill(x + 3, y, z - 2, x + 7, y, z + 2, SOLID);
        return new Scenario("parkour, 25 jumps", w, new int[] { -2, GROUND, 0 }, Goal.near(x + 5, y + 1, z, 1));
    }

    /** Uneven ground with holes and steps, as a dig site or a forest floor is: many small choices. */
    static Scenario rough() {
        SimWorld w = new SimWorld();
        Random r = new Random(11);
        for (int x = -6; x <= 90; x++) {
            for (int z = -24; z <= 24; z++) {
                int top = GROUND - 1 + r.nextInt(3) - (r.nextInt(9) == 0 ? 4 : 0);
                w.column(x, z, top);
                if (r.nextInt(14) == 0) w.fill(x, top + 1, z, x, top + 3, z, SOLID);
            }
        }
        w.column(0, 0, GROUND - 1).column(84, 0, GROUND - 1);
        w.fill(0, GROUND, 0, 0, GROUND + 2, 0, OPEN).fill(84, GROUND, 0, 84, GROUND + 2, 0, OPEN);
        return new Scenario("rough ground, 84 blocks", w, new int[] { 0, GROUND, 0 }, Goal.near(84, GROUND, 0, 1));
    }

    /** A goal inside a closed box on open ground: the search looks at everything it can reach and gives up. */
    static Scenario walledIn() {
        SimWorld w = floor(-40, -40, 80, 40);
        w.fill(38, GROUND, -2, 42, GROUND + 3, 2, SOLID).fill(39, GROUND, -1, 41, GROUND + 2, 1, OPEN);
        Scenario s = new Scenario("goal walled in, no way", w, new int[] { 0, GROUND, 0 }, Goal.near(40, GROUND, 0, 0));
        s.reachable = false;
        return s;
    }

    /** The same walled-in goal with digging and stacking allowed: the way goes through the wall. */
    static Scenario digIn() {
        Scenario s = walledIn();
        s.world.breakTicks = 30;
        Scenario d = new Scenario("goal walled in, digging allowed", s.world, s.from, s.goal);
        d.pillar = true;
        d.maxNodes = 48000;
        return d;
    }

    /** Pillars over a void with no way across: every one of the search's cells tries its jumps and none lands. */
    static Scenario island() {
        SimWorld w = floor(-10, -10, 10, 10);
        Random r = new Random(3);
        for (int i = 0; i < 60; i++) w.fill(r.nextInt(19) - 9, GROUND, r.nextInt(19) - 9, r.nextInt(19) - 9, GROUND, r.nextInt(19) - 9, SOLID);
        w.fill(0, GROUND, 0, 0, GROUND + 2, 0, OPEN);
        w.fill(40, GROUND - 1, -3, 46, GROUND - 1, 3, SOLID);
        Scenario s = new Scenario("island with ledges, goal across a void", w, new int[] { 0, GROUND, 0 }, Goal.near(43, GROUND, 0, 1));
        s.reachable = false;
        return s;
    }

    /** What a search came to, as one number: its way cell by cell, how it ended and how many cells it went through. */
    static int print(PathSearch s, PathSearch.Status st) {
        int print = st.ordinal() * 31 + s.expanded();
        for (PathSearch.Step step : s.path()) print = print * 31 + ((step.x * 73 + step.y) * 73 + step.z) * 73 + step.move;
        return print;
    }

    static List<Scenario> all() {
        List<Scenario> out = new ArrayList<>();
        out.add(flat());
        out.add(maze());
        out.add(hill());
        out.add(parkour());
        out.add(rough());
        out.add(walledIn());
        out.add(digIn());
        out.add(island());
        return out;
    }
}
