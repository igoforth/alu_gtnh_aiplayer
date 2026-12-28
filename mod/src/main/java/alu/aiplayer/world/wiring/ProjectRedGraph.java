package alu.aiplayer.world.wiring;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

/**
 * Pure graph representation and walker for redstone and ProjectRed circuits: ProjectRed face and framed wires,
 * ProjectRed logic and bundled gates, vanilla redstone dust, comparators, repeaters and torches, ExtraUtilities timers,
 * and 1-block strong-powered solid relay blocks. Kept free of Minecraft types so every topology rule is unit-tested
 * directly.
 */
final class ProjectRedGraph {

    private ProjectRedGraph() {}

    static final String[] SIDES = { "down", "up", "north", "south", "west", "east" };
    static final int[][] STEP = { { 0, -1, 0 }, { 0, 1, 0 }, { 0, 0, -1 }, { 0, 0, 1 }, { -1, 0, 0 }, { 1, 0, 0 } };

    /** Slot indices inside one block cell: 0..5 primary face part, 6 center framed wire, 7 full block, 8..13 second crossing gate axis. */
    static final int CENTER = 6;
    static final int FULL_BLOCK = 7;
    static final int CROSS_AXIS_OFFSET = 8;
    private static final int LISTED = 24;

    enum Kind {
        FACE_WIRE,
        CENTER_WIRE,
        FACE_GATE,
        FULL_BLOCK
    }

    /** One wire, logic gate or full-block redstone component in a block cell. */
    static final class Node {

        final Kind kind;
        final int x, y, z, slot;
        final String medium, name;
        final int colour;
        final int signal;
        final boolean bare;
        final boolean device;
        final String detail;

        /** Face wires & face gates: absolute world direction (0..5) for each face rotation r = 0..3. */
        final int[] dir;
        /** Face wires & face gates: 4-bit masks indexed by r = 0..3. */
        final int cornerMask, straightMask, insideMask, openMask, cornerEdgeOpenMask;
        final boolean centerConnected;
        /** Face gates: 4-bit masks indexed by r = 0..3 indicating input, output and bidirectional bus sides. */
        final int gateInMask, gateOutMask, gateBusMask;

        /** Center framed wires & full-block redstone components: 6-bit masks indexed by world side s = 0..5. */
        final int outMask, inMask, centerOpenMask;
        /** Full-block redstone dust: 6-bit masks indexed by horizontal world side (2..5) for y+1 and y-1 diagonal steps. */
        final int stepUpMask, stepDownMask;
        /** Full-block strong-power emission mask (sides 0..5 where this component strongly powers a solid normal cube). */
        final int strongOutMask;
        /** Full-block power-read mask from an adjacent solid normal cube (sides 0..5, e.g. torch mount or diode rear). */
        final int solidReadMask;

        final Object handle;

        private Node(Kind kind, int x, int y, int z, int slot, String medium, String name, int colour, int signal,
            boolean bare, boolean device, String detail, int[] dir, int cornerMask, int straightMask, int insideMask,
            int openMask, int cornerEdgeOpenMask, boolean centerConnected, int gateInMask, int gateOutMask,
            int gateBusMask, int outMask, int inMask, int centerOpenMask, int stepUpMask, int stepDownMask,
            int strongOutMask, int solidReadMask, Object handle) {
            this.kind = kind;
            this.x = x;
            this.y = y;
            this.z = z;
            this.slot = slot;
            this.medium = medium;
            this.name = name;
            this.colour = colour;
            this.signal = signal;
            this.bare = bare;
            this.device = device;
            this.detail = detail;
            this.dir = dir;
            this.cornerMask = cornerMask;
            this.straightMask = straightMask;
            this.insideMask = insideMask;
            this.openMask = openMask;
            this.cornerEdgeOpenMask = cornerEdgeOpenMask;
            this.centerConnected = centerConnected;
            this.gateInMask = gateInMask;
            this.gateOutMask = gateOutMask;
            this.gateBusMask = gateBusMask;
            this.outMask = outMask;
            this.inMask = inMask;
            this.centerOpenMask = centerOpenMask;
            this.stepUpMask = stepUpMask;
            this.stepDownMask = stepDownMask;
            this.strongOutMask = strongOutMask;
            this.solidReadMask = solidReadMask;
            this.handle = handle;
        }

        static Node face(int x, int y, int z, int side, String medium, String name, int colour, int signal,
            boolean bare, int[] dir, int cornerMask, int straightMask, int insideMask, int openMask,
            int cornerEdgeOpenMask, boolean centerConnected, Object handle) {
            return new Node(
                Kind.FACE_WIRE, x, y, z, side, medium, name, colour, signal, bare, false, null, dir, cornerMask,
                straightMask, insideMask, openMask, cornerEdgeOpenMask, centerConnected, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                handle);
        }

        static Node gate(int x, int y, int z, int slot, String medium, String name, int signal, String detail,
            int[] dir, int cornerMask, int straightMask, int insideMask, int openMask, int cornerEdgeOpenMask,
            int gateInMask, int gateOutMask, int gateBusMask, Object handle) {
            return new Node(
                Kind.FACE_GATE, x, y, z, slot, medium, name, -1, signal, false, true, detail, dir, cornerMask,
                straightMask, insideMask, openMask, cornerEdgeOpenMask, false, gateInMask, gateOutMask, gateBusMask, 0,
                0, 0, 0, 0, 0, 0, handle);
        }

        static Node center(int x, int y, int z, String medium, String name, int colour, int signal, int outMask,
            int inMask, int centerOpenMask, Object handle) {
            return new Node(
                Kind.CENTER_WIRE, x, y, z, CENTER, medium, name, colour, signal, false, false, null, null, 0, 0, 0, 0,
                0, false, 0, 0, 0, outMask, inMask, centerOpenMask, 0, 0, 0, 0, handle);
        }

        static Node fullBlock(int x, int y, int z, String medium, String name, int signal, boolean device,
            String detail, int connectSideMask, int inSideMask, int outSideMask, int stepUpMask, int stepDownMask,
            int strongOutMask, int solidReadMask, Object handle) {
            return new Node(
                Kind.FULL_BLOCK, x, y, z, FULL_BLOCK, medium, name, -1, signal, false, device, detail, null, 0, 0, 0,
                0, 0, false, 0, 0, 0, outSideMask, inSideMask, connectSideMask, stepUpMask, stepDownMask, strongOutMask,
                solidReadMask, handle);
        }

        int mountSide() {
            if (slot < 6) return slot;
            if (slot >= CROSS_AXIS_OFFSET && slot < CROSS_AXIS_OFFSET + 6) return slot - CROSS_AXIS_OFFSET;
            return -1;
        }

        boolean isFacePart() {
            return kind == Kind.FACE_WIRE || kind == Kind.FACE_GATE;
        }

        boolean isGate() {
            return kind == Kind.FACE_GATE;
        }

        boolean connectsCorner(int r) {
            return (cornerMask & (1 << r)) != 0;
        }

        boolean connectsStraight(int r) {
            return (straightMask & (1 << r)) != 0;
        }

        boolean connectsInside(int r) {
            return (insideMask & (1 << r)) != 0;
        }

        boolean faceOpen(int r) {
            return (openMask & (1 << r)) != 0;
        }

        boolean cornerEdgeOpen(int r) {
            return (cornerEdgeOpenMask & (1 << r)) != 0;
        }

        int gateActiveMask() {
            return gateInMask | gateOutMask | gateBusMask;
        }

        boolean gateActive(int r) {
            return (gateActiveMask() & (1 << r)) != 0;
        }

        boolean gateOutputs(int r) {
            return ((gateOutMask | gateBusMask) & (1 << r)) != 0;
        }

        boolean gateInputs(int r) {
            return ((gateInMask | gateBusMask) & (1 << r)) != 0;
        }

        boolean connectsOut(int s) {
            return (outMask & (1 << s)) != 0;
        }

        boolean connectsIn(int s) {
            return (inMask & (1 << s)) != 0;
        }

        boolean centerOpen(int s) {
            return (centerOpenMask & (1 << s)) != 0;
        }

        /** For FULL_BLOCK: whether world side {@code s} (0..5) participates in redstone circuit joins. */
        boolean connectsBlockSide(int s) {
            return (centerOpenMask & (1 << s)) != 0;
        }

        boolean stepsUp(int d) {
            return (stepUpMask & (1 << d)) != 0;
        }

        boolean stepsDown(int d) {
            return (stepDownMask & (1 << d)) != 0;
        }

        boolean strongPowers(int s) {
            return (strongOutMask & (1 << s)) != 0;
        }

        boolean readsSolid(int s) {
            return (solidReadMask & (1 << s)) != 0;
        }

        int rotForDir(int targetDir) {
            if (dir == null) return -1;
            for (int r = 0; r < 4; r++) if (dir[r] == targetDir) return r;
            return -1;
        }
    }

    /** A non-circuit device or block face connected to a circuit piece. */
    static final class Endpoint {

        final int x, y, z;
        final String name;
        final String face;
        final String onFace;
        final String note;

        Endpoint(int x, int y, int z, String name, String face, String onFace, String note) {
            this.x = x;
            this.y = y;
            this.z = z;
            this.name = name;
            this.face = face;
            this.onFace = onFace;
            this.note = note;
        }
    }

    interface WorldView {

        boolean loaded(int x, int y, int z);

        List<Node> wiresAt(int x, int y, int z);

        Endpoint internalEnd(Node from, int r, int targetSlot);

        Endpoint centerEnd(Node from);

        Endpoint straightEnd(Node from, int rOrSide, int dir, int nx, int ny, int nz);

        Endpoint cornerEnd(Node from, int r, int dir, int cx, int cy, int cz);

        Endpoint undersideEnd(Node from, int mx, int my, int mz, int mface);

        /** Whether {@code (x, y, z)} is an opaque normal cube that transmits strong redstone power to its neighbors. */
        default boolean normalCube(int x, int y, int z) {
            return false;
        }

        /** Non-walked external endpoints read or driven by a full-block piece (e.g. a comparator's rear container). */
        default List<Endpoint> fullBlockEnds(Node from) {
            return Collections.emptyList();
        }
    }

    static long blockKey(int x, int y, int z) {
        return ((long) (x + 30_000_000) << 34) | ((long) (y & 0xFF) << 26) | (z + 30_000_000L);
    }

    static long nodeKey(int x, int y, int z, int slot) {
        return (blockKey(x, y, z) << 4) | (slot & 0xF);
    }

    private static JsonObject at(int x, int y, int z) {
        JsonObject o = new JsonObject();
        o.addProperty("x", x);
        o.addProperty("y", y);
        o.addProperty("z", z);
        return o;
    }

    private static final class Listed {

        final JsonArray shown = new JsonArray();
        int more;

        void add(JsonObject o) {
            if (shown.size() < LISTED) shown.add(o);
            else more++;
        }

        void into(JsonObject o, String name) {
            if (shown.size() == 0) return;
            o.add(name, shown);
            if (more > 0) o.addProperty(name + "NotListed", more);
        }
    }

    /** Per-piece description for {@code world.block}'s {@code wiring} field; null when the cell holds none. */
    static JsonArray describeBlock(WorldView world, int x, int y, int z) {
        List<Node> nodes = world.wiresAt(x, y, z);
        if (nodes.isEmpty()) return null;
        Map<Long, List<Node>> cache = new HashMap<>();
        cache.put(blockKey(x, y, z), nodes);
        JsonArray out = new JsonArray();
        for (Node n : nodes) {
            JsonObject o = new JsonObject();
            o.addProperty("kind", n.medium);
            int mount = n.mountSide();
            o.addProperty("name", mount >= 0 ? n.name + " (" + SIDES[mount] + ")" : n.name);
            Set<String> joinedSet = new LinkedHashSet<>();
            Map<String, String> notesMap = new LinkedHashMap<>();
            if (n.isFacePart()) {
                for (int r = 0; r < 4; r++) {
                    int d = n.dir[r];
                    String sideName = SIDES[d];
                    boolean inside = n.connectsInside(r);
                    boolean straight = n.connectsStraight(r);
                    boolean corner = n.connectsCorner(r);
                    boolean extraGateJoin = false;
                    if (n.isGate() && n.gateActive(r) && n.faceOpen(r) && !inside && !straight && !corner) {
                        int nx = x + STEP[d][0], ny = y + STEP[d][1], nz = z + STEP[d][2];
                        if (ny >= 0 && ny <= 255 && world.loaded(nx, ny, nz)) {
                            for (Node other : cachedWires(world, cache, nx, ny, nz)) {
                                if (!other.medium.equals(n.medium)) continue;
                                if (other.isGate() && other.mountSide() == mount) {
                                    int br = other.rotForDir(d ^ 1);
                                    if (br >= 0 && other.faceOpen(br) && gatesCouple(n, r, other, br)) extraGateJoin = true;
                                } else if (other.kind == Kind.FULL_BLOCK && other.connectsBlockSide(d ^ 1)) {
                                    extraGateJoin = true;
                                }
                            }
                            if (!extraGateJoin && world.straightEnd(n, r, d, nx, ny, nz) != null) extraGateJoin = true;
                        }
                    } else if (n.kind == Kind.FACE_WIRE && n.faceOpen(r) && !inside && !straight && !corner) {
                        int nx = x + STEP[d][0], ny = y + STEP[d][1], nz = z + STEP[d][2];
                        if (ny >= 0 && ny <= 255 && world.loaded(nx, ny, nz)) {
                            for (Node other : cachedWires(world, cache, nx, ny, nz)) {
                                if (other.kind == Kind.FULL_BLOCK && other.medium.equals(n.medium)
                                    && other.connectsBlockSide(d ^ 1)) {
                                    extraGateJoin = true;
                                }
                            }
                        }
                    }
                    if (inside || straight || corner || extraGateJoin) {
                        joinedSet.add(sideName);
                        if (inside && !straight && !corner) notesMap.put(sideName, "to " + sideName + " face here");
                        else if (corner && !straight) notesMap.put(sideName, "around corner");
                    }
                }
                if (n.centerConnected) joinedSet.add("center");
                if (n.bare && mount >= 0) {
                    int mx = x + STEP[mount][0], my = y + STEP[mount][1], mz = z + STEP[mount][2];
                    if (my >= 0 && my <= 255 && world.loaded(mx, my, mz)) {
                        boolean fullUnder = false;
                        for (Node other : cachedWires(world, cache, mx, my, mz)) {
                            if (other.kind == Kind.FULL_BLOCK && other.medium.equals(n.medium)
                                && other.connectsBlockSide(mount ^ 1)) {
                                fullUnder = true;
                                break;
                            }
                        }
                        Endpoint under = fullUnder ? null : world.undersideEnd(n, mx, my, mz, mount ^ 1);
                        if (fullUnder || under != null) {
                            String mountSide = SIDES[mount];
                            joinedSet.add(mountSide);
                            if (under != null && under.note != null) notesMap.put(mountSide, under.note);
                        }
                    }
                }
            } else if (n.kind == Kind.CENTER_WIRE) {
                for (int s = 0; s < 6; s++) {
                    String sideName = SIDES[s];
                    boolean outJoin = n.connectsOut(s);
                    boolean inJoin = n.connectsIn(s);
                    if (outJoin || inJoin) {
                        joinedSet.add(sideName);
                        if (inJoin && !outJoin) notesMap.put(sideName, "to " + sideName + " face here");
                    }
                }
            } else if (n.kind == Kind.FULL_BLOCK) {
                for (int s = 0; s < 6; s++) {
                    if (!n.connectsBlockSide(s)) continue;
                    int nx = x + STEP[s][0], ny = y + STEP[s][1], nz = z + STEP[s][2];
                    if (ny < 0 || ny > 255 || !world.loaded(nx, ny, nz)) continue;
                    boolean hasNeighbor = !cachedWires(world, cache, nx, ny, nz).isEmpty()
                        || world.straightEnd(n, s, s, nx, ny, nz) != null;
                    if (!hasNeighbor && s >= 2 && (n.stepsUp(s) || n.stepsDown(s))) hasNeighbor = true;
                    if (hasNeighbor) joinedSet.add(SIDES[s]);
                }
                for (Endpoint ep : world.fullBlockEnds(n)) {
                    if (ep != null && ep.face != null) joinedSet.add(ep.face);
                }
            }
            JsonArray joined = new JsonArray();
            for (String s : joinedSet) joined.add(new JsonPrimitive(s));
            o.add("joined", joined);
            if (!notesMap.isEmpty()) {
                JsonObject notes = new JsonObject();
                for (Map.Entry<String, String> e : notesMap.entrySet()) notes.addProperty(e.getKey(), e.getValue());
                o.add("notes", notes);
            }
            if (n.detail != null && !n.detail.isEmpty()) o.addProperty("detail", n.detail);
            out.add(o);
        }
        return out;
    }

    /** Follows all matching networks starting at {@code (sx, sy, sz)}; null when none start there. */
    static JsonObject trace(WorldView world, int sx, int sy, int sz, String kind, int limit) {
        JsonArray networks = new JsonArray();
        Set<String> notTraced = new LinkedHashSet<>();
        traceInto(world, sx, sy, sz, kind == null ? "" : kind.trim().toLowerCase(Locale.ROOT), limit, networks, notTraced);
        if (networks.size() == 0 && notTraced.isEmpty()) return null;
        JsonObject out = at(sx, sy, sz);
        out.addProperty("piece", true);
        out.add("networks", networks);
        if (!notTraced.isEmpty()) {
            JsonArray others = new JsonArray();
            for (String m : notTraced) others.add(new JsonPrimitive(m));
            out.add("notTraced", others);
        }
        return out;
    }

    /** Appends networks starting at {@code (sx, sy, sz)} and returns the total walked piece count. */
    static int traceInto(WorldView world, int sx, int sy, int sz, String want, int limit, JsonArray networks,
        Set<String> notTraced) {
        Map<Long, List<Node>> cache = new HashMap<>();
        List<Node> startNodes = cachedWires(world, cache, sx, sy, sz);
        if (startNodes.isEmpty()) return 0;

        Set<String> coveredStarts = new HashSet<>();
        int used = 0;

        for (Node s : startNodes) {
            String sk = s.medium + ":" + nodeKey(s.x, s.y, s.z, s.slot);
            if (coveredStarts.contains(sk)) continue;
            if (!want.isEmpty()
                && !s.medium.toLowerCase(Locale.ROOT).contains(want)
                && !s.name.toLowerCase(Locale.ROOT).contains(want)) {
                notTraced.add(s.medium);
                continue;
            }
            Walk walk = new Walk(world, cache, s.medium, Math.max(1, limit - used));
            networks.add(walk.from(s));
            for (Long wk : walk.walked.keySet()) coveredStarts.add(s.medium + ":" + wk);
            used += walk.walked.size();
        }
        return used;
    }

    static List<Node> cachedWires(WorldView world, Map<Long, List<Node>> cache, int x, int y, int z) {
        long k = blockKey(x, y, z);
        List<Node> list = cache.get(k);
        if (list == null) {
            list = world.wiresAt(x, y, z);
            cache.put(k, list);
        }
        return list;
    }

    static boolean gatesCouple(Node a, int ra, Node b, int rb) {
        if (!a.gateActive(ra) || !b.gateActive(rb)) return false;
        return (a.gateOutputs(ra) && b.gateInputs(rb)) || (b.gateOutputs(rb) && a.gateInputs(ra));
    }

    private static String gateGapWhy(Node a, int ra, boolean aOpen, Node b, int rb, boolean bOpen) {
        if (!aOpen || !bOpen) return "blocked by a cover or strip in the block";
        if ((a.isGate() && !a.gateActive(ra)) || (b.isGate() && (rb < 0 || !b.gateActive(rb)))) {
            return "that side of the gate is not an input or output";
        }
        if (a.isGate() && b.isGate() && rb >= 0) {
            if (a.gateOutputs(ra) && b.gateOutputs(rb) && !a.gateInputs(ra) && !b.gateInputs(rb)) {
                return "both gates output on that side; neither takes input there";
            }
            if (a.gateInputs(ra) && b.gateInputs(rb) && !a.gateOutputs(ra) && !b.gateOutputs(rb)) {
                return "both gates expect input on that side; neither outputs there";
            }
        }
        if (a.colour >= 0 && b.colour >= 0 && a.colour != b.colour) return "they are different colours";
        return null;
    }

    private static final class Gap {

        final Node a, b;
        final String side;
        final int oneSided;
        final String why;

        Gap(Node a, Node b, String side, int oneSided, String why) {
            this.a = a;
            this.b = b;
            this.side = side;
            this.oneSided = oneSided;
            this.why = why;
        }
    }

    private static final class Walk {

        final WorldView world;
        final Map<Long, List<Node>> cache;
        final String medium;
        final int limit;
        final Map<Long, Node> walked = new LinkedHashMap<>();
        final Map<String, Integer> names = new LinkedHashMap<>();
        final Set<Long> listedCells = new HashSet<>();
        final Set<String> seenEnds = new HashSet<>();
        final Listed devices = new Listed(), ends = new Listed(), notJoined = new Listed(), deadEnds = new Listed(),
            beyond = new Listed(), unloaded = new Listed();
        final List<Gap> gaps = new ArrayList<>();
        int branches;
        int minSignal = Integer.MAX_VALUE, maxSignal = -1;

        Walk(WorldView world, Map<Long, List<Node>> cache, String medium, int limit) {
            this.world = world;
            this.cache = cache;
            this.medium = medium;
            this.limit = limit;
        }

        /** All face parts (0..5 and crossing-gate second axis 8..13) on {@code mountSide} in {@code this.medium}. */
        List<Node> facePartsAt(int x, int y, int z, int mountSide) {
            List<Node> all = cachedWires(world, cache, x, y, z);
            if (all.isEmpty()) return Collections.emptyList();
            List<Node> found = null;
            for (Node n : all) {
                if (n.isFacePart() && n.mountSide() == mountSide && n.medium.equals(medium)) {
                    if (found == null) found = new ArrayList<>(2);
                    found.add(n);
                }
            }
            return found != null ? found : Collections.emptyList();
        }

        /** Picks the matching face wire or gate axis on {@code mountSide} looking toward {@code towardDir}. */
        Node faceTargetAt(int x, int y, int z, int mountSide, int towardDir) {
            List<Node> candidates = facePartsAt(x, y, z, mountSide);
            if (candidates.isEmpty()) return null;
            if (candidates.size() == 1) return candidates.get(0);
            for (Node c : candidates) {
                int r = c.rotForDir(towardDir);
                if (r >= 0 && (!c.isGate() || c.gateActive(r))) return c;
            }
            return candidates.get(0);
        }

        Node centerAt(int x, int y, int z) {
            for (Node n : cachedWires(world, cache, x, y, z)) {
                if (n.kind == Kind.CENTER_WIRE && n.medium.equals(medium)) return n;
            }
            return null;
        }

        Node fullBlockAt(int x, int y, int z) {
            for (Node n : cachedWires(world, cache, x, y, z)) {
                if (n.kind == Kind.FULL_BLOCK && n.medium.equals(medium)) return n;
            }
            return null;
        }

        void addEnd(Endpoint e) {
            if (e == null) return;
            String key = e.x + "," + e.y + "," + e.z + ":" + (e.onFace != null ? "@" + e.onFace : e.face) + ":" + e.name;
            if (!seenEnds.add(key)) return;
            JsonObject o = at(e.x, e.y, e.z);
            o.addProperty("name", e.name);
            if (e.onFace != null) o.addProperty("onFace", e.onFace);
            else if (e.face != null) o.addProperty("face", e.face);
            if (e.note != null && !e.note.isEmpty()) o.addProperty("note", e.note);
            ends.add(o);
        }

        private static String colourOrBlockWhy(Node a, boolean aOpen, Node b, boolean bOpen) {
            if (a.colour >= 0 && b.colour >= 0 && a.colour != b.colour) return "they are different colours";
            if (!aOpen || !bOpen) return "blocked by a cover or strip in the block";
            return null;
        }

        /**
         * Bridges across an opaque normal cube {@code (bx, by, bz)} when one side strongly powers the cube (e.g. a
         * diode front, torch underneath, gate output or dust) and another redstone piece reads from the cube (e.g. an
         * attached redstone torch inverter, diode rear input, or dust when non-dust-powered).
         */
        private boolean walkStrongRelayCube(ArrayDeque<Node> queue, Node cur, int toCubeDir, int bx, int by, int bz,
            boolean curDrivesCube, boolean curDrivenDust) {
            if (!world.normalCube(bx, by, bz) || !cachedWires(world, cache, bx, by, bz).isEmpty()) return false;
            boolean whole = true;
            boolean any = false;
            if (curDrivesCube) {
                // Current piece strongly powers (bx,by,bz): find any piece around (bx,by,bz) that reads from it.
                for (int s = 0; s < 6; s++) {
                    int tx = bx + STEP[s][0], ty = by + STEP[s][1], tz = bz + STEP[s][2];
                    if (ty < 0 || ty > 255 || (tx == cur.x && ty == cur.y && tz == cur.z)) continue;
                    if (!world.loaded(tx, ty, tz)) continue;
                    int back = s ^ 1;
                    for (Node next : cachedWires(world, cache, tx, ty, tz)) {
                        if (!next.medium.equals(medium)) continue;
                        if (readsFromPoweredCube(next, back, !curDrivenDust)) {
                            any = true;
                            whole &= enqueue(queue, next);
                        }
                    }
                }
            } else {
                // Current piece reads from (bx,by,bz) (e.g. Redstone Torch attached to cube): find strong drivers of (bx,by,bz).
                boolean curIsDust = cur.kind == Kind.FULL_BLOCK && !cur.device;
                for (int s = 0; s < 6; s++) {
                    int tx = bx + STEP[s][0], ty = by + STEP[s][1], tz = bz + STEP[s][2];
                    if (ty < 0 || ty > 255 || (tx == cur.x && ty == cur.y && tz == cur.z)) continue;
                    if (!world.loaded(tx, ty, tz)) continue;
                    int towardCube = s ^ 1;
                    for (Node prev : cachedWires(world, cache, tx, ty, tz)) {
                        if (!prev.medium.equals(medium)) continue;
                        boolean prevIsDust = prev.kind == Kind.FULL_BLOCK && !prev.device;
                        if (curIsDust && prevIsDust) continue; // weak-powered block does not power dust
                        if (stronglyPowersCube(prev, towardCube)) {
                            any = true;
                            whole &= enqueue(queue, prev);
                        }
                    }
                }
            }
            return !any || whole;
        }

        private static boolean stronglyPowersCube(Node n, int dirToCube) {
            if (n.kind == Kind.FULL_BLOCK) return n.strongPowers(dirToCube);
            if (n.kind == Kind.FACE_GATE) {
                int r = n.rotForDir(dirToCube);
                return r >= 0 && n.faceOpen(r) && n.gateOutputs(r);
            }
            if (n.kind == Kind.FACE_WIRE) {
                return n.bare && n.mountSide() == dirToCube;
            }
            return false;
        }

        private static boolean readsFromPoweredCube(Node n, int dirToCube, boolean strongSource) {
            if (n.kind == Kind.FULL_BLOCK) {
                if (n.readsSolid(dirToCube)) return true;
                // Dust reads a strongly powered block (from diode/torch/gate), not a dust-weak-powered block.
                if (!n.device && strongSource && n.connectsBlockSide(dirToCube)) return true;
                return false;
            }
            if (n.kind == Kind.FACE_GATE) {
                int r = n.rotForDir(dirToCube);
                return r >= 0 && n.faceOpen(r) && n.gateInputs(r);
            }
            if (n.kind == Kind.FACE_WIRE) {
                if (n.bare && n.mountSide() == dirToCube && strongSource) return true;
                int r = n.rotForDir(dirToCube);
                return strongSource && r >= 0 && n.faceOpen(r);
            }
            return false;
        }

        JsonObject from(Node start) {
            ArrayDeque<Node> queue = new ArrayDeque<>();
            queue.add(start);
            walked.put(nodeKey(start.x, start.y, start.z, start.slot), start);
            int[] min = { start.x, start.y, start.z }, max = { start.x, start.y, start.z };
            boolean whole = true;

            while (!queue.isEmpty()) {
                Node cur = queue.poll();
                names.merge(cur.name, 1, Integer::sum);
                if (cur.device) {
                    JsonObject d = at(cur.x, cur.y, cur.z);
                    int mount = cur.mountSide();
                    d.addProperty("name", mount >= 0 ? cur.name + " (" + SIDES[mount] + ")" : cur.name);
                    if (cur.detail != null && !cur.detail.isEmpty()) d.addProperty("note", cur.detail);
                    devices.add(d);
                }
                if (cur.signal >= 0) {
                    minSignal = Math.min(minSignal, cur.signal);
                    maxSignal = Math.max(maxSignal, cur.signal);
                }
                min[0] = Math.min(min[0], cur.x);
                min[1] = Math.min(min[1], cur.y);
                min[2] = Math.min(min[2], cur.z);
                max[0] = Math.max(max[0], cur.x);
                max[1] = Math.max(max[1], cur.y);
                max[2] = Math.max(max[2], cur.z);

                int toPieces = 0, toOthers = 0, notSeen = 0;

                if (cur.isFacePart()) {
                    int side = cur.mountSide();
                    // 1. Same-cell face-to-face joins (inside corners)
                    for (int r = 0; r < 4; r++) {
                        int d = cur.dir[r];
                        Node insidePart = faceTargetAt(cur.x, cur.y, cur.z, d, side);
                        int backR = insidePart != null ? insidePart.rotForDir(side) : -1;
                        boolean aJoins = cur.connectsInside(r);
                        boolean bJoins = insidePart != null && backR >= 0 && insidePart.connectsInside(backR);
                        boolean directGateJoin = insidePart != null && backR >= 0 && cur.isGate() && insidePart.isGate()
                            && cur.faceOpen(r) && insidePart.faceOpen(backR) && gatesCouple(cur, r, insidePart, backR);
                        if (insidePart != null && ((aJoins && bJoins) || directGateJoin)) {
                            toPieces++;
                            whole &= enqueue(queue, insidePart);
                        } else if (insidePart != null) {
                            int one = aJoins ? 1 : bJoins ? 2 : 0;
                            String why = (cur.isGate() || insidePart.isGate())
                                ? gateGapWhy(
                                    cur, r, cur.faceOpen(r), insidePart, backR,
                                    backR < 0 || insidePart.faceOpen(backR))
                                : colourOrBlockWhy(
                                    cur, cur.faceOpen(r), insidePart, backR < 0 || insidePart.faceOpen(backR));
                            gaps.add(new Gap(cur, insidePart, SIDES[d], one, why));
                        } else if (aJoins) {
                            Endpoint ep = world.internalEnd(cur, r, d);
                            if (ep != null) {
                                toOthers++;
                                addEnd(ep);
                            }
                        }
                    }

                    // 2. Same-cell face-to-center join (wires only; ProjectRed gates never connect to center wires)
                    if (!cur.isGate()) {
                        Node centerWire = centerAt(cur.x, cur.y, cur.z);
                        boolean aCenter = cur.centerConnected;
                        boolean bCenter = centerWire != null && centerWire.connectsIn(side);
                        if (centerWire != null && aCenter && bCenter) {
                            toPieces++;
                            whole &= enqueue(queue, centerWire);
                        } else if (centerWire != null) {
                            int one = aCenter ? 1 : bCenter ? 2 : 0;
                            String why = colourOrBlockWhy(cur, true, centerWire, centerWire.centerOpen(side));
                            gaps.add(new Gap(cur, centerWire, "center", one, why));
                        } else if (aCenter) {
                            Endpoint ep = world.centerEnd(cur);
                            if (ep != null) {
                                toOthers++;
                                addEnd(ep);
                            }
                        }
                    }

                    // 3. Straight cardinal neighbors on the same mounting plane (and full-block redstone pieces)
                    for (int r = 0; r < 4; r++) {
                        int d = cur.dir[r];
                        int nx = cur.x + STEP[d][0], ny = cur.y + STEP[d][1], nz = cur.z + STEP[d][2];
                        if (ny < 0 || ny > 255) continue;
                        if (!world.loaded(nx, ny, nz)) {
                            if (!cur.isGate() || cur.gateActive(r)) {
                                notSeen++;
                                whole = false;
                                if (listedCells.add(blockKey(nx, ny, nz))) unloaded.add(at(nx, ny, nz));
                            }
                            continue;
                        }
                        Node straightPart = faceTargetAt(nx, ny, nz, side, d ^ 1);
                        int backR = straightPart != null ? straightPart.rotForDir(d ^ 1) : -1;
                        boolean aJoins = cur.connectsStraight(r);
                        boolean bJoins = straightPart != null && backR >= 0 && straightPart.connectsStraight(backR);
                        boolean directGateJoin = straightPart != null && backR >= 0 && cur.isGate()
                            && straightPart.isGate() && cur.faceOpen(r) && straightPart.faceOpen(backR)
                            && gatesCouple(cur, r, straightPart, backR);
                        if (straightPart != null && ((aJoins && bJoins) || directGateJoin)) {
                            toPieces++;
                            whole &= enqueue(queue, straightPart);
                            continue;
                        } else if (straightPart != null) {
                            int one = aJoins ? 1 : bJoins ? 2 : 0;
                            String why = (cur.isGate() || straightPart.isGate())
                                ? gateGapWhy(
                                    cur, r, cur.faceOpen(r), straightPart, backR,
                                    backR < 0 || straightPart.faceOpen(backR))
                                : colourOrBlockWhy(
                                    cur, cur.faceOpen(r), straightPart, backR < 0 || straightPart.faceOpen(backR));
                            gaps.add(new Gap(cur, straightPart, SIDES[d], one, why));
                            continue;
                        }

                        // Full-block redstone piece in neighbor cell (Comparator, Repeater, Dust, Torch, ExtraUtils Timer)
                        Node fullNext = fullBlockAt(nx, ny, nz);
                        boolean curReachesEdge = cur.faceOpen(r) && (!cur.isGate() || cur.gateActive(r));
                        if (fullNext != null) {
                            if (curReachesEdge && fullNext.connectsBlockSide(d ^ 1)) {
                                toPieces++;
                                whole &= enqueue(queue, fullNext);
                            } else {
                                String why = !cur.faceOpen(r) ? "blocked by a cover or strip in the block"
                                    : (cur.isGate() && !cur.gateActive(r))
                                        ? "that side of the gate is not an input or output"
                                        : "that side of " + fullNext.name + " does not connect";
                                gaps.add(new Gap(cur, fullNext, SIDES[d], 0, why));
                            }
                            continue;
                        }

                        // Strong-powered relay cube (e.g. Gate output -> solid block -> Dust/Torch, or Diode -> solid block -> Wire/Gate)
                        if (curReachesEdge && world.normalCube(nx, ny, nz)) {
                            if (cur.isGate() && cur.gateOutputs(r)) {
                                whole &= walkStrongRelayCube(queue, cur, d, nx, ny, nz, true, false);
                            } else if (!cur.isGate() || cur.gateInputs(r)) {
                                whole &= walkStrongRelayCube(queue, cur, d, nx, ny, nz, false, false);
                            }
                        }

                        if (aJoins || (cur.isGate() && curReachesEdge)) {
                            Endpoint ep = world.straightEnd(cur, r, d, nx, ny, nz);
                            if (ep != null) {
                                toOthers++;
                                addEnd(ep);
                            }
                        }
                    }

                    // 4. Outside-corner diagonal neighbors wrapping around the mounting block's edge
                    for (int r = 0; r < 4; r++) {
                        int d = cur.dir[r];
                        int cx = cur.x + STEP[d][0] + STEP[side][0];
                        int cy = cur.y + STEP[d][1] + STEP[side][1];
                        int cz = cur.z + STEP[d][2] + STEP[side][2];
                        if (cy < 0 || cy > 255) continue;
                        boolean aJoins = cur.connectsCorner(r);
                        if (!world.loaded(cx, cy, cz)) {
                            if (aJoins) {
                                notSeen++;
                                whole = false;
                                if (listedCells.add(blockKey(cx, cy, cz))) unloaded.add(at(cx, cy, cz));
                            }
                            continue;
                        }
                        int targetSlot = d ^ 1;
                        Node cornerPart = faceTargetAt(cx, cy, cz, targetSlot, side ^ 1);
                        int backR = cornerPart != null ? cornerPart.rotForDir(side ^ 1) : -1;
                        boolean bJoins = cornerPart != null && backR >= 0 && cornerPart.connectsCorner(backR);
                        if (cornerPart != null && aJoins && bJoins) {
                            toPieces++;
                            whole &= enqueue(queue, cornerPart);
                        } else if (cornerPart != null && !(cur.isGate() && cornerPart.isGate())
                            && (aJoins || bJoins || cur.cornerEdgeOpen(r))) {
                            int one = aJoins ? 1 : bJoins ? 2 : 0;
                            String why = (cur.isGate() || cornerPart.isGate())
                                ? gateGapWhy(
                                    cur, r, cur.faceOpen(r), cornerPart, backR,
                                    backR < 0 || cornerPart.faceOpen(backR))
                                : colourOrBlockWhy(
                                    cur, cur.faceOpen(r), cornerPart, backR < 0 || cornerPart.faceOpen(backR));
                            gaps.add(new Gap(cur, cornerPart, SIDES[d], one, why));
                        } else if (aJoins) {
                            Endpoint ep = world.cornerEnd(cur, r, d, cx, cy, cz);
                            if (ep != null) {
                                toOthers++;
                                addEnd(ep);
                            }
                        }
                    }

                    // 5. Bare Red Alloy Wire powers and reads its mounting block directly through its underside
                    if (cur.bare) {
                        int mx = cur.x + STEP[side][0], my = cur.y + STEP[side][1], mz = cur.z + STEP[side][2];
                        if (my >= 0 && my <= 255) {
                            if (!world.loaded(mx, my, mz)) {
                                notSeen++;
                                whole = false;
                                if (listedCells.add(blockKey(mx, my, mz))) unloaded.add(at(mx, my, mz));
                            } else {
                                Node underFull = fullBlockAt(mx, my, mz);
                                if (underFull != null && underFull.connectsBlockSide(side ^ 1)) {
                                    toPieces++;
                                    whole &= enqueue(queue, underFull);
                                } else {
                                    if (world.normalCube(mx, my, mz)) {
                                        whole &= walkStrongRelayCube(queue, cur, side, mx, my, mz, true, true);
                                        whole &= walkStrongRelayCube(queue, cur, side, mx, my, mz, false, false);
                                    }
                                    Endpoint under = world.undersideEnd(cur, mx, my, mz, side ^ 1);
                                    if (under != null) {
                                        toOthers++;
                                        addEnd(under);
                                    }
                                }
                            }
                        }
                    }
                } else if (cur.kind == Kind.CENTER_WIRE) {
                    // Center framed wire: joins face wires in the same cell and center wires / full-block pieces / devices
                    for (int s = 0; s < 6; s++) {
                        List<Node> faceParts = facePartsAt(cur.x, cur.y, cur.z, s);
                        Node faceWire = null;
                        for (Node fp : faceParts) if (!fp.isGate()) { faceWire = fp; break; }
                        boolean aIn = cur.connectsIn(s);
                        boolean bIn = faceWire != null && faceWire.centerConnected;
                        if (faceWire != null && aIn && bIn) {
                            toPieces++;
                            whole &= enqueue(queue, faceWire);
                        } else if (faceWire != null) {
                            int one = aIn ? 1 : bIn ? 2 : 0;
                            String why = colourOrBlockWhy(cur, cur.centerOpen(s), faceWire, true);
                            gaps.add(new Gap(cur, faceWire, SIDES[s], one, why));
                        } else if (aIn) {
                            Endpoint ep = world.internalEnd(cur, s, s);
                            if (ep != null) {
                                toOthers++;
                                addEnd(ep);
                            }
                        }

                        int nx = cur.x + STEP[s][0], ny = cur.y + STEP[s][1], nz = cur.z + STEP[s][2];
                        if (ny < 0 || ny > 255) continue;
                        if (!world.loaded(nx, ny, nz)) {
                            notSeen++;
                            whole = false;
                            if (listedCells.add(blockKey(nx, ny, nz))) unloaded.add(at(nx, ny, nz));
                            continue;
                        }
                        int back = s ^ 1;
                        Node nextCenter = centerAt(nx, ny, nz);
                        boolean aOut = cur.connectsOut(s);
                        boolean bOut = nextCenter != null && nextCenter.connectsOut(back);
                        if (nextCenter != null && aOut && bOut) {
                            toPieces++;
                            whole &= enqueue(queue, nextCenter);
                            continue;
                        } else if (nextCenter != null) {
                            int one = aOut ? 1 : bOut ? 2 : 0;
                            String why = colourOrBlockWhy(
                                cur, cur.centerOpen(s), nextCenter, nextCenter.centerOpen(back));
                            gaps.add(new Gap(cur, nextCenter, SIDES[s], one, why));
                            continue;
                        }
                        Node fullNext = fullBlockAt(nx, ny, nz);
                        if (fullNext != null && cur.centerOpen(s) && fullNext.connectsBlockSide(back)) {
                            toPieces++;
                            whole &= enqueue(queue, fullNext);
                            continue;
                        }
                        if (aOut) {
                            Endpoint ep = world.straightEnd(cur, s, s, nx, ny, nz);
                            if (ep != null) {
                                toOthers++;
                                addEnd(ep);
                            }
                        }
                    }
                } else if (cur.kind == Kind.FULL_BLOCK) {
                    // Full-block redstone piece (Comparator, Repeater, Redstone Dust, Redstone Torch, ExtraUtils Timer)
                    for (Endpoint ep : world.fullBlockEnds(cur)) {
                        if (ep != null) {
                            toOthers++;
                            addEnd(ep);
                        }
                    }
                    for (int s = 0; s < 6; s++) {
                        int nx = cur.x + STEP[s][0], ny = cur.y + STEP[s][1], nz = cur.z + STEP[s][2];
                        if (ny < 0 || ny > 255) continue;
                        if (!world.loaded(nx, ny, nz)) {
                            if (cur.connectsBlockSide(s)) {
                                notSeen++;
                                whole = false;
                                if (listedCells.add(blockKey(nx, ny, nz))) unloaded.add(at(nx, ny, nz));
                            }
                            continue;
                        }
                        int back = s ^ 1;
                        boolean curSideActive = cur.connectsBlockSide(s);
                        boolean matchedPiece = false;

                        // 1. Adjacent full-block redstone piece
                        Node nextFull = fullBlockAt(nx, ny, nz);
                        if (nextFull != null) {
                            matchedPiece = true;
                            if (curSideActive && nextFull.connectsBlockSide(back)) {
                                toPieces++;
                                whole &= enqueue(queue, nextFull);
                            } else {
                                String why = !curSideActive ? "that side of " + cur.name + " does not connect"
                                    : "that side of " + nextFull.name + " does not connect";
                                gaps.add(new Gap(cur, nextFull, SIDES[s], 0, why));
                            }
                        }

                        // 2. Adjacent ProjectRed face wires / gates or center wire in (nx, ny, nz)
                        for (Node part : cachedWires(world, cache, nx, ny, nz)) {
                            if (!part.medium.equals(medium) || part.kind == Kind.FULL_BLOCK) continue;
                            if (part.isFacePart()) {
                                if (part.bare && part.mountSide() == back) {
                                    matchedPiece = true;
                                    if (curSideActive) {
                                        toPieces++;
                                        whole &= enqueue(queue, part);
                                    } else {
                                        gaps.add(
                                            new Gap(
                                                cur, part, SIDES[s], 0,
                                                "that side of " + cur.name + " does not connect"));
                                    }
                                    continue;
                                }
                                int pr = part.rotForDir(back);
                                if (pr >= 0) {
                                    matchedPiece = true;
                                    boolean partReaches = part.faceOpen(pr) && (!part.isGate() || part.gateActive(pr));
                                    if (curSideActive && partReaches) {
                                        toPieces++;
                                        whole &= enqueue(queue, part);
                                    } else {
                                        String why = !curSideActive ? "that side of " + cur.name + " does not connect"
                                            : !part.faceOpen(pr) ? "blocked by a cover or strip in the block"
                                                : "that side of the gate is not an input or output";
                                        gaps.add(new Gap(cur, part, SIDES[s], 0, why));
                                    }
                                }
                            } else if (part.kind == Kind.CENTER_WIRE) {
                                matchedPiece = true;
                                if (curSideActive && part.centerOpen(back)) {
                                    toPieces++;
                                    whole &= enqueue(queue, part);
                                }
                            }
                        }

                        if (!matchedPiece && curSideActive) {
                            if (cur.strongPowers(s) && world.normalCube(nx, ny, nz)) {
                                boolean isDust = !cur.device;
                                whole &= walkStrongRelayCube(queue, cur, s, nx, ny, nz, true, isDust);
                            }
                            if (cur.readsSolid(s) && world.normalCube(nx, ny, nz)) {
                                whole &= walkStrongRelayCube(queue, cur, s, nx, ny, nz, false, false);
                            }
                            Endpoint ep = world.straightEnd(cur, s, s, nx, ny, nz);
                            if (ep != null) {
                                toOthers++;
                                addEnd(ep);
                            }
                        }
                    }

                    // Diagonal dust staircase climbs (horizontal sides 2..5 to y+1 and y-1)
                    for (int s = 2; s < 6; s++) {
                        int nx = cur.x + STEP[s][0], nz = cur.z + STEP[s][2];
                        if (cur.stepsUp(s) && cur.y < 255) {
                            if (!world.loaded(nx, cur.y + 1, nz)) {
                                notSeen++;
                                whole = false;
                                if (listedCells.add(blockKey(nx, cur.y + 1, nz))) unloaded.add(at(nx, cur.y + 1, nz));
                            } else {
                                Node upDust = fullBlockAt(nx, cur.y + 1, nz);
                                if (upDust != null && !upDust.device) {
                                    toPieces++;
                                    whole &= enqueue(queue, upDust);
                                }
                            }
                        }
                        if (cur.stepsDown(s) && cur.y > 0) {
                            if (!world.loaded(nx, cur.y - 1, nz)) {
                                notSeen++;
                                whole = false;
                                if (listedCells.add(blockKey(nx, cur.y - 1, nz))) unloaded.add(at(nx, cur.y - 1, nz));
                            } else {
                                Node downDust = fullBlockAt(nx, cur.y - 1, nz);
                                if (downDust != null && !downDust.device) {
                                    toPieces++;
                                    whole &= enqueue(queue, downDust);
                                }
                            }
                        }
                    }
                }

                if (toPieces >= 3) branches++;
                if (!cur.device && toOthers == 0 && notSeen == 0 && toPieces <= 1
                    && (toPieces == 1 || walked.size() == 1)) {
                    deadEnds.add(at(cur.x, cur.y, cur.z));
                }
            }

            Set<String> told = new HashSet<>();
            for (Gap g : gaps) {
                long ka = nodeKey(g.a.x, g.a.y, g.a.z, g.a.slot);
                long kb = nodeKey(g.b.x, g.b.y, g.b.z, g.b.slot);
                long lo = Math.min(ka, kb), hi = Math.max(ka, kb);
                if (!told.add(lo + ":" + hi)) continue;
                boolean both = walked.containsKey(kb);
                JsonObject o = new JsonObject();
                o.add("a", at(g.a.x, g.a.y, g.a.z));
                o.add("b", at(g.b.x, g.b.y, g.b.z));
                o.addProperty("side", g.side);
                if (both || whole) o.addProperty("reachedAnotherWay", both);
                String why = g.oneSided == 1 ? "only a joins: b is not joined back"
                    : g.oneSided == 2 ? "only b joins: a is not joined back"
                    : g.why;
                if (why != null) o.addProperty("why", why);
                notJoined.add(o);
            }

            JsonObject o = new JsonObject();
            o.addProperty("kind", medium);
            o.addProperty("pieces", walked.size());
            o.addProperty("whole", whole);
            JsonArray kinds = new JsonArray();
            for (Map.Entry<String, Integer> e : names.entrySet()) {
                JsonObject k = new JsonObject();
                k.addProperty("name", e.getKey());
                k.addProperty("count", e.getValue());
                kinds.add(k);
            }
            o.add("names", kinds);
            o.add("min", at(min[0], min[1], min[2]));
            o.add("max", at(max[0], max[1], max[2]));
            o.addProperty("branches", branches);
            if (maxSignal >= 0) {
                JsonObject sig = new JsonObject();
                sig.addProperty("min", minSignal);
                sig.addProperty("max", maxSignal);
                o.add("signal", sig);
            }
            devices.into(o, "devices");
            ends.into(o, "ends");
            notJoined.into(o, "notJoined");
            deadEnds.into(o, "deadEnds");
            beyond.into(o, "beyond");
            unloaded.into(o, "unloaded");
            return o;
        }

        private boolean enqueue(ArrayDeque<Node> queue, Node next) {
            long k = nodeKey(next.x, next.y, next.z, next.slot);
            if (walked.containsKey(k)) return true;
            if (walked.size() >= limit) {
                if (listedCells.add(blockKey(next.x, next.y, next.z))) beyond.add(at(next.x, next.y, next.z));
                return false;
            }
            walked.put(k, next);
            queue.add(next);
            return true;
        }
    }
}
