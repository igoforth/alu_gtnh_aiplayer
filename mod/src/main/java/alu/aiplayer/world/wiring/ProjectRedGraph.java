package alu.aiplayer.world.wiring;

import java.util.ArrayDeque;
import java.util.ArrayList;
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

/**
 * Pure graph representation and walker for ProjectRed multipart wires. Kept free of Minecraft types so every topology
 * rule (same-cell inside corners, outside-corner diagonal wraps, center framed wires, colour mismatches, microblock
 * strip blocks and underside device coupling) is unit-tested directly.
 */
final class ProjectRedGraph {

    private ProjectRedGraph() {}

    static final String[] SIDES = { "down", "up", "north", "south", "west", "east" };
    static final int[][] STEP = { { 0, -1, 0 }, { 0, 1, 0 }, { 0, 0, -1 }, { 0, 0, 1 }, { -1, 0, 0 }, { 1, 0, 0 } };
    static final int CENTER = 6;
    private static final int LISTED = 24;

    /** One ProjectRed wire part occupying a face slot (0..5) or the center slot (6) of a block cell. */
    static final class Node {

        final int x, y, z, slot;
        final String medium, name;
        final int colour;
        final int signal;
        final boolean bare;
        /** Face wires (slot 0..5): absolute direction (0..5) for each rotation r = 0..3. */
        final int[] dir;
        /** Face wires: 4-bit masks indexed by r = 0..3. */
        final int cornerMask, straightMask, insideMask, openMask, cornerEdgeOpenMask;
        final boolean centerConnected;
        /** Center framed wires (slot 6): 6-bit masks indexed by side s = 0..5. */
        final int outMask, inMask, centerOpenMask;
        final Object handle;

        private Node(int x, int y, int z, int slot, String medium, String name, int colour, int signal, boolean bare,
            int[] dir, int cornerMask, int straightMask, int insideMask, int openMask, int cornerEdgeOpenMask,
            boolean centerConnected, int outMask, int inMask, int centerOpenMask, Object handle) {
            this.x = x;
            this.y = y;
            this.z = z;
            this.slot = slot;
            this.medium = medium;
            this.name = name;
            this.colour = colour;
            this.signal = signal;
            this.bare = bare;
            this.dir = dir;
            this.cornerMask = cornerMask;
            this.straightMask = straightMask;
            this.insideMask = insideMask;
            this.openMask = openMask;
            this.cornerEdgeOpenMask = cornerEdgeOpenMask;
            this.centerConnected = centerConnected;
            this.outMask = outMask;
            this.inMask = inMask;
            this.centerOpenMask = centerOpenMask;
            this.handle = handle;
        }

        static Node face(int x, int y, int z, int side, String medium, String name, int colour, int signal,
            boolean bare, int[] dir, int cornerMask, int straightMask, int insideMask, int openMask,
            int cornerEdgeOpenMask, boolean centerConnected, Object handle) {
            return new Node(
                x, y, z, side, medium, name, colour, signal, bare, dir, cornerMask, straightMask, insideMask, openMask,
                cornerEdgeOpenMask, centerConnected, 0, 0, 0, handle);
        }

        static Node center(int x, int y, int z, String medium, String name, int colour, int signal, int outMask,
            int inMask, int centerOpenMask, Object handle) {
            return new Node(
                x, y, z, CENTER, medium, name, colour, signal, false, null, 0, 0, 0, 0, 0, false, outMask, inMask,
                centerOpenMask, handle);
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

        boolean connectsOut(int s) {
            return (outMask & (1 << s)) != 0;
        }

        boolean connectsIn(int s) {
            return (inMask & (1 << s)) != 0;
        }

        boolean centerOpen(int s) {
            return (centerOpenMask & (1 << s)) != 0;
        }

        int rotForDir(int targetDir) {
            if (dir == null) return -1;
            for (int r = 0; r < 4; r++) if (dir[r] == targetDir) return r;
            return -1;
        }
    }

    /** A non-wire device or block face connected to a wire. */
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
    }

    static long blockKey(int x, int y, int z) {
        return ((long) (x + 30_000_000) << 34) | ((long) (y & 0xFF) << 26) | (z + 30_000_000L);
    }

    static long nodeKey(int x, int y, int z, int slot) {
        return (blockKey(x, y, z) << 3) | (slot & 7);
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

    /** Per-piece description for {@code world.block}'s {@code wiring} field; null when the cell holds no wires. */
    static JsonArray describeBlock(WorldView world, int x, int y, int z) {
        List<Node> wires = world.wiresAt(x, y, z);
        if (wires.isEmpty()) return null;
        JsonArray out = new JsonArray();
        for (Node n : wires) {
            JsonObject o = new JsonObject();
            o.addProperty("kind", n.medium);
            o.addProperty("name", n.slot < 6 ? n.name + " (" + SIDES[n.slot] + ")" : n.name);
            Set<String> joinedSet = new LinkedHashSet<>();
            Map<String, String> notesMap = new LinkedHashMap<>();
            if (n.slot < 6) {
                for (int r = 0; r < 4; r++) {
                    int d = n.dir[r];
                    String sideName = SIDES[d];
                    boolean inside = n.connectsInside(r);
                    boolean straight = n.connectsStraight(r);
                    boolean corner = n.connectsCorner(r);
                    if (inside || straight || corner) {
                        joinedSet.add(sideName);
                        if (inside && !straight && !corner) notesMap.put(sideName, "to " + sideName + " face here");
                        else if (corner && !straight) notesMap.put(sideName, "around corner");
                    }
                }
                if (n.centerConnected) joinedSet.add("center");
                if (n.bare) {
                    int s = n.slot;
                    int mx = x + STEP[s][0], my = y + STEP[s][1], mz = z + STEP[s][2];
                    if (my >= 0 && my <= 255 && world.loaded(mx, my, mz)) {
                        Endpoint under = world.undersideEnd(n, mx, my, mz, s ^ 1);
                        if (under != null) {
                            String mountSide = SIDES[s];
                            joinedSet.add(mountSide);
                            if (under.note != null) notesMap.put(mountSide, under.note);
                        }
                    }
                }
            } else {
                for (int s = 0; s < 6; s++) {
                    String sideName = SIDES[s];
                    boolean outJoin = n.connectsOut(s);
                    boolean inJoin = n.connectsIn(s);
                    if (outJoin || inJoin) {
                        joinedSet.add(sideName);
                        if (inJoin && !outJoin) notesMap.put(sideName, "to " + sideName + " face here");
                    }
                }
            }
            JsonArray joined = new JsonArray();
            for (String s : joinedSet) joined.add(new com.google.gson.JsonPrimitive(s));
            o.add("joined", joined);
            if (!notesMap.isEmpty()) {
                JsonObject notes = new JsonObject();
                for (Map.Entry<String, String> e : notesMap.entrySet()) notes.addProperty(e.getKey(), e.getValue());
                o.add("notes", notes);
            }
            out.add(o);
        }
        return out;
    }

    /** Follows all matching ProjectRed wire networks starting at {@code (sx, sy, sz)}; null when none start there. */
    static JsonObject trace(WorldView world, int sx, int sy, int sz, String kind, int limit) {
        Map<Long, List<Node>> cache = new HashMap<>();
        List<Node> startWires = cachedWires(world, cache, sx, sy, sz);
        if (startWires.isEmpty()) return null;

        String want = kind == null ? "" : kind.trim().toLowerCase(Locale.ROOT);
        JsonArray networks = new JsonArray();
        Set<String> notTraced = new LinkedHashSet<>();
        Set<Long> coveredStarts = new HashSet<>();
        int left = limit;

        for (Node s : startWires) {
            long sk = nodeKey(s.x, s.y, s.z, s.slot);
            if (coveredStarts.contains(sk)) continue;
            if (!want.isEmpty()
                && !s.medium.toLowerCase(Locale.ROOT).contains(want)
                && !s.name.toLowerCase(Locale.ROOT).contains(want)) {
                notTraced.add(s.medium);
                continue;
            }
            Walk walk = new Walk(world, cache, s.medium, Math.max(1, left));
            networks.add(walk.from(s));
            coveredStarts.addAll(walk.walked.keySet());
            left -= walk.walked.size();
        }

        JsonObject out = at(sx, sy, sz);
        out.addProperty("piece", true);
        out.add("networks", networks);
        if (!notTraced.isEmpty()) {
            JsonArray others = new JsonArray();
            for (String m : notTraced) others.add(new com.google.gson.JsonPrimitive(m));
            out.add("notTraced", others);
        }
        return out;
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
        final Listed ends = new Listed(), notJoined = new Listed(), deadEnds = new Listed(),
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

        Node wireAt(int x, int y, int z, int slot) {
            for (Node n : cachedWires(world, cache, x, y, z)) {
                if (n.slot == slot && n.medium.equals(medium)) return n;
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

        JsonObject from(Node start) {
            ArrayDeque<Node> queue = new ArrayDeque<>();
            queue.add(start);
            walked.put(nodeKey(start.x, start.y, start.z, start.slot), start);
            int[] min = { start.x, start.y, start.z }, max = { start.x, start.y, start.z };
            boolean whole = true;

            while (!queue.isEmpty()) {
                Node cur = queue.poll();
                names.merge(cur.name, 1, Integer::sum);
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

                if (cur.slot < 6) {
                    int side = cur.slot;
                    // 1. Same-cell face-to-face joins (inside corners)
                    for (int r = 0; r < 4; r++) {
                        int d = cur.dir[r];
                        Node insideWire = wireAt(cur.x, cur.y, cur.z, d);
                        boolean aJoins = cur.connectsInside(r);
                        int backR = insideWire != null ? insideWire.rotForDir(side) : -1;
                        boolean bJoins = insideWire != null && backR >= 0 && insideWire.connectsInside(backR);
                        if (insideWire != null && aJoins && bJoins) {
                            toPieces++;
                            whole &= enqueue(queue, insideWire);
                        } else if (insideWire != null) {
                            int one = aJoins ? 1 : bJoins ? 2 : 0;
                            String why = colourOrBlockWhy(
                                cur, cur.faceOpen(r), insideWire, backR < 0 || insideWire.faceOpen(backR));
                            gaps.add(new Gap(cur, insideWire, SIDES[d], one, why));
                        } else if (aJoins) {
                            Endpoint ep = world.internalEnd(cur, r, d);
                            if (ep != null) {
                                toOthers++;
                                addEnd(ep);
                            }
                        }
                    }

                    // 2. Same-cell face-to-center join
                    Node centerWire = wireAt(cur.x, cur.y, cur.z, CENTER);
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

                    // 3. Straight cardinal neighbors on the same mounting plane
                    for (int r = 0; r < 4; r++) {
                        int d = cur.dir[r];
                        int nx = cur.x + STEP[d][0], ny = cur.y + STEP[d][1], nz = cur.z + STEP[d][2];
                        if (ny < 0 || ny > 255) continue;
                        if (!world.loaded(nx, ny, nz)) {
                            notSeen++;
                            whole = false;
                            if (listedCells.add(blockKey(nx, ny, nz))) unloaded.add(at(nx, ny, nz));
                            continue;
                        }
                        Node straightWire = wireAt(nx, ny, nz, side);
                        boolean aJoins = cur.connectsStraight(r);
                        int backR = straightWire != null ? straightWire.rotForDir(d ^ 1) : -1;
                        boolean bJoins = straightWire != null && backR >= 0 && straightWire.connectsStraight(backR);
                        if (straightWire != null && aJoins && bJoins) {
                            toPieces++;
                            whole &= enqueue(queue, straightWire);
                        } else if (straightWire != null) {
                            int one = aJoins ? 1 : bJoins ? 2 : 0;
                            String why = colourOrBlockWhy(
                                cur, cur.faceOpen(r), straightWire, backR < 0 || straightWire.faceOpen(backR));
                            gaps.add(new Gap(cur, straightWire, SIDES[d], one, why));
                        } else if (aJoins) {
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
                        Node cornerWire = wireAt(cx, cy, cz, targetSlot);
                        int backR = cornerWire != null ? cornerWire.rotForDir(side ^ 1) : -1;
                        boolean bJoins = cornerWire != null && backR >= 0 && cornerWire.connectsCorner(backR);
                        if (cornerWire != null && aJoins && bJoins) {
                            toPieces++;
                            whole &= enqueue(queue, cornerWire);
                        } else if (cornerWire != null && (aJoins || bJoins || cur.cornerEdgeOpen(r))) {
                            int one = aJoins ? 1 : bJoins ? 2 : 0;
                            String why = colourOrBlockWhy(
                                cur, cur.faceOpen(r), cornerWire, backR < 0 || cornerWire.faceOpen(backR));
                            gaps.add(new Gap(cur, cornerWire, SIDES[d], one, why));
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
                                Endpoint under = world.undersideEnd(cur, mx, my, mz, side ^ 1);
                                if (under != null) {
                                    toOthers++;
                                    addEnd(under);
                                }
                            }
                        }
                    }
                } else {
                    // Center framed wire: joins face wires in the same cell and center wires / devices in cardinal cells
                    for (int s = 0; s < 6; s++) {
                        Node faceWire = wireAt(cur.x, cur.y, cur.z, s);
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
                        Node nextCenter = wireAt(nx, ny, nz, CENTER);
                        boolean aOut = cur.connectsOut(s);
                        boolean bOut = nextCenter != null && nextCenter.connectsOut(back);
                        if (nextCenter != null && aOut && bOut) {
                            toPieces++;
                            whole &= enqueue(queue, nextCenter);
                        } else if (nextCenter != null) {
                            int one = aOut ? 1 : bOut ? 2 : 0;
                            String why = colourOrBlockWhy(
                                cur, cur.centerOpen(s), nextCenter, nextCenter.centerOpen(back));
                            gaps.add(new Gap(cur, nextCenter, SIDES[s], one, why));
                        } else if (aOut) {
                            Endpoint ep = world.straightEnd(cur, s, s, nx, ny, nz);
                            if (ep != null) {
                                toOthers++;
                                addEnd(ep);
                            }
                        }
                    }
                }

                if (toPieces >= 3) branches++;
                if (toOthers == 0 && notSeen == 0 && toPieces <= 1 && (toPieces == 1 || walked.size() == 1)) {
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
