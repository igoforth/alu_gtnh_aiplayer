package alu.aiplayer.world.wiring;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import net.minecraft.block.Block;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.world.World;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.act.Machines;
import alu.aiplayer.util.J;
import alu.aiplayer.world.WorldQueries;

/**
 * Cables, pipes and conduits as networks: what one piece is joined to, and where a run that starts at one piece
 * really goes. Two pieces side by side are one network only if they are joined, which is what each mod keeps per
 * side; this reads that, so a run that looks whole and is not shows as the gap it has.
 */
public final class Wiring {

    private Wiring() {}

    public static final String[] SIDES = { "down", "up", "north", "south", "west", "east" };
    private static final int[][] STEP = { { 0, -1, 0 }, { 0, 1, 0 }, { 0, 0, -1 }, { 0, 0, 1 }, { -1, 0, 0 }, { 1, 0, 0 } };

    /** How many pieces one trace walks unless told otherwise, and at the most. */
    public static final int DEFAULT_PIECES = 1024, MAX_PIECES = 4096;
    /** How many entries of one list a trace gives; the rest is counted. */
    private static final int LISTED = 24;

    private static List<WiringReader> readers;

    private static synchronized List<WiringReader> readers() {
        if (readers != null) return readers;
        List<WiringReader> found = new ArrayList<>();
        add(found, "GregTech", GregTechWiring::new);
        add(found, "EnderIO", EnderIoWiring::new);
        add(found, "Applied Energistics 2", Ae2Wiring::create);
        add(found, "OpenComputers", OcWiring::create);
        add(found, "BuildCraft or Logistics Pipes", BuildCraftWiring::new);
        add(found, "IndustrialCraft 2", Ic2Wiring::new);
        add(found, "Thaumcraft", TubeWiring::new);
        add(found, "Galacticraft", GalacticraftWiring::new);
        readers = found;
        return found;
    }

    private interface Maker {

        WiringReader make() throws Throwable;
    }

    private static void add(List<WiringReader> to, String mod, Maker maker) {
        try {
            WiringReader r = maker.make();
            if (r != null) to.add(r);
        } catch (ClassNotFoundException | NoClassDefFoundError absent) {
            // the mod is not installed
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn(mod + " is installed but not in a form this mod knows; its networks are not read", t);
        }
    }

    /** The name a player reads on a block that is a piece, where the mod gives the piece no better one. */
    static String blockName(TileEntity te) {
        return WorldQueries.blockName(te.getBlockType(), te.getBlockMetadata());
    }

    /** The pieces of networks this block holds; empty for any other block. */
    static List<Segment> segments(TileEntity te) {
        List<Segment> out = new ArrayList<>(2);
        if (te == null) return out;
        for (WiringReader r : readers()) {
            try {
                r.read(te, out);
            } catch (Throwable t) {
                // a block this reader does not know after all
            }
            if (!out.isEmpty()) break;
        }
        return out;
    }

    /** What a block that is a piece of a network is joined to, per piece; null for any other block. */
    public static JsonArray describe(TileEntity te) {
        List<Segment> segs = segments(te);
        if (segs.isEmpty()) return ProjectRedWiring.describe(te);
        JsonArray out = new JsonArray();
        for (Segment s : segs) {
            JsonObject o = new JsonObject();
            o.addProperty("kind", s.medium);
            o.addProperty("name", s.name);
            JsonArray joined = new JsonArray();
            JsonObject notes = new JsonObject(), parts = new JsonObject();
            for (int i = 0; i < 6; i++) {
                if (s.joined[i]) joined.add(J.prim(SIDES[i]));
                if (s.note[i] != null) notes.addProperty(SIDES[i], s.note[i]);
                if (s.part[i] != null) parts.addProperty(SIDES[i], s.part[i]);
            }
            o.add("joined", joined);
            if (!notes.entrySet()
                .isEmpty()) o.add("notes", notes);
            if (!parts.entrySet()
                .isEmpty()) o.add("parts", parts);
            if (s.idle) o.addProperty("idle", true);
            out.add(o);
        }
        return out;
    }

    private static long key(int x, int y, int z) {
        return ((long) (x + 30000000) << 36) | ((long) y << 28) | (z + 30000000);
    }

    private static JsonObject at(int x, int y, int z) {
        JsonObject o = new JsonObject();
        o.addProperty("x", x);
        o.addProperty("y", y);
        o.addProperty("z", z);
        return o;
    }

    /** A list that keeps its first entries and counts the rest. */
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

    /**
     * Follows the networks the block at a position is a piece of, along real joins only. {@code kind}, when given,
     * keeps the pieces whose medium or name contains it (a conduit bundle holds several).
     */
    public static JsonObject trace(World w, int x, int y, int z, String kind, int limit) {
        JsonObject out = at(x, y, z);
        if (!w.blockExists(x, y, z)) {
            out.addProperty("loaded", false);
            return out;
        }
        JsonObject projectRed = ProjectRedWiring.trace(w, x, y, z, kind, limit);
        if (projectRed != null) return projectRed;
        Map<Long, List<Segment>> read = new HashMap<>();
        List<Segment> here = segments(w.getTileEntity(x, y, z));
        read.put(key(x, y, z), here);
        int left = limit;
        if (here.isEmpty()) {
            out.addProperty("piece", false);
            return out;
        }
        String want = kind == null ? "" : kind.trim()
            .toLowerCase();
        JsonArray networks = new JsonArray();
        JsonArray others = new JsonArray();
        for (Segment s : here) {
            if (!want.isEmpty() && !s.medium.toLowerCase()
                .contains(want)
                && !s.name.toLowerCase()
                    .contains(want)) {
                others.add(J.prim(s.medium));
                continue;
            }
            // One budget for the whole answer: a block of several conduits does not get the limit once for each.
            Walk walk = new Walk(w, s.medium, Math.max(1, left), read);
            networks.add(walk.from(x, y, z));
            left -= walk.walked.size();
        }
        out.addProperty("piece", true);
        out.add("networks", networks);
        if (others.size() > 0) out.add("notTraced", others);
        return out;
    }

    /** One walk over one network of one medium. */
    private static final class Walk {

        final World w;
        final String medium;
        final int limit;
        /** What each block looked at holds, of every medium: read once, whichever walk came by first. */
        final Map<Long, List<Segment>> read;
        final java.util.Set<Long> listed = new java.util.HashSet<>();
        final Map<Long, int[]> walked = new LinkedHashMap<>();
        final Map<String, Integer> names = new LinkedHashMap<>();
        final Listed ends = new Listed(), notJoined = new Listed(), open = new Listed(), loose = new Listed(), deadEnds = new Listed(),
            notes = new Listed(), beyond = new Listed(), unloaded = new Listed();
        final List<long[]> gaps = new ArrayList<>();
        int branches, idle;

        Walk(World w, String medium, int limit, Map<Long, List<Segment>> read) {
            this.w = w;
            this.medium = medium;
            this.limit = limit;
            this.read = read;
        }

        Segment pieceAt(int x, int y, int z) {
            long k = key(x, y, z);
            List<Segment> held = read.get(k);
            if (held == null) {
                held = segments(w.getTileEntity(x, y, z));
                read.put(k, held);
            }
            for (Segment s : held) if (s.medium.equals(medium)) return s;
            return null;
        }

        JsonObject from(int sx, int sy, int sz) {
            ArrayDeque<int[]> queue = new ArrayDeque<>();
            queue.add(new int[] { sx, sy, sz });
            walked.put(key(sx, sy, sz), queue.peek());
            int[] min = { sx, sy, sz }, max = { sx, sy, sz };
            boolean whole = true;
            while (!queue.isEmpty()) {
                int[] p = queue.poll();
                Segment s = pieceAt(p[0], p[1], p[2]);
                if (s == null) continue;
                names.merge(s.name, 1, Integer::sum);
                if (s.idle) idle++;
                for (int i = 0; i < 3; i++) {
                    min[i] = Math.min(min[i], p[i]);
                    max[i] = Math.max(max[i], p[i]);
                }
                TileEntity te = w.getTileEntity(p[0], p[1], p[2]);
                int toPieces = 0, toOthers = 0, notSeen = 0;
                for (int side = 0; side < 6; side++) {
                    int back = side ^ 1;
                    if (s.part[side] != null) {
                        JsonObject e = at(p[0], p[1], p[2]);
                        e.addProperty("name", s.part[side]);
                        e.addProperty("onFace", SIDES[side]);
                        ends.add(e);
                        toOthers++;
                    }
                    int nx = p[0] + STEP[side][0], ny = p[1] + STEP[side][1], nz = p[2] + STEP[side][2];
                    if (ny < 0 || ny > 255) continue;
                    if (s.note[side] != null) {
                        JsonObject o = at(p[0], p[1], p[2]);
                        o.addProperty("side", SIDES[side]);
                        o.addProperty("note", s.note[side]);
                        notes.add(o);
                    }
                    if (!w.blockExists(nx, ny, nz)) {
                        // Nothing there can be read, and some pieces only know a join while both ends are loaded.
                        notSeen++;
                        whole = false;
                        if (listed.add(key(nx, ny, nz))) unloaded.add(at(nx, ny, nz));
                        continue;
                    }
                    Segment n = pieceAt(nx, ny, nz);
                    if (n != null && s.joined[side] && n.joined[back]) {
                        toPieces++;
                        long k = key(nx, ny, nz);
                        if (walked.containsKey(k)) continue;
                        if (walked.size() >= limit) {
                            if (listed.add(k)) beyond.add(at(nx, ny, nz));
                            whole = false;
                            continue;
                        }
                        int[] q = { nx, ny, nz };
                        walked.put(k, q);
                        queue.add(q);
                    } else if (n != null) {
                        // Side by side and not one network. Seen from both pieces when both are walked: kept once.
                        gaps.add(new long[] { key(p[0], p[1], p[2]), key(nx, ny, nz), side, s.joined[side] ? 1 : n.joined[back] ? 2 : 0 });
                    } else if (s.joined[side] && w.getTileEntity(nx, ny, nz) == null && s.reader.keepsJoins()) {
                        // A join someone set, with nothing there that could take it.
                        JsonObject o = at(p[0], p[1], p[2]);
                        o.addProperty("side", SIDES[side]);
                        if (!w.isAirBlock(nx, ny, nz)) o.addProperty("next", nameOf(nx, ny, nz));
                        loose.add(o);
                    } else if (s.joined[side] && w.isAirBlock(nx, ny, nz)) {
                        // Nothing there: not an end of the network.
                    } else if (s.joined[side]) {
                        toOthers++;
                        JsonObject e = at(nx, ny, nz);
                        e.addProperty("name", nameOf(nx, ny, nz));
                        e.addProperty("face", SIDES[back]);
                        if (s.note[side] != null) e.addProperty("note", s.note[side]);
                        ends.add(e);
                    } else if (s.part[side] == null) {
                        TileEntity other = w.getTileEntity(nx, ny, nz);
                        boolean could = false;
                        try {
                            could = other != null && s.reader.couldJoin(s, te, side, other);
                        } catch (Throwable t) {
                            // not known: say nothing about this side
                        }
                        if (could) {
                            JsonObject o = at(p[0], p[1], p[2]);
                            o.addProperty("side", SIDES[side]);
                            o.addProperty("next", nameOf(nx, ny, nz));
                            open.add(o);
                        }
                    }
                }
                if (toPieces >= 3) branches++;
                if (toOthers == 0 && notSeen == 0 && toPieces <= 1 && (toPieces == 1 || walked.size() == 1)) deadEnds.add(at(p[0], p[1], p[2]));
            }
            java.util.Set<String> told = new java.util.HashSet<>();
            for (long[] g : gaps) {
                boolean both = walked.containsKey(g[1]);
                long lo = Math.min(g[0], g[1]), hi = Math.max(g[0], g[1]);
                if (!told.add(lo + ":" + hi)) continue;
                int[] a = walked.get(g[0]);
                int side = (int) g[2];
                int[] b = { a[0] + STEP[side][0], a[1] + STEP[side][1], a[2] + STEP[side][2] };
                JsonObject o = new JsonObject();
                o.add("a", at(a[0], a[1], a[2]));
                o.add("b", at(b[0], b[1], b[2]));
                o.addProperty("side", SIDES[side]);
                // Not reached is only known to be so when the whole network was walked.
                if (both || whole) o.addProperty("reachedAnotherWay", both);
                Segment sa = pieceAt(a[0], a[1], a[2]), sb = pieceAt(b[0], b[1], b[2]);
                String why = g[3] == 1 ? "only a joins: b is not joined back" : g[3] == 2 ? "only b joins: a is not joined back" : null;
                if (why == null && sa != null && sb != null) {
                    try {
                        why = sa.reader.apart(sa, side, sb);
                    } catch (Throwable t) {
                        // no reason known
                    }
                }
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
            if (idle > 0) o.addProperty("idle", idle);
            ends.into(o, "ends");
            notJoined.into(o, "notJoined");
            open.into(o, "open");
            loose.into(o, "loose");
            deadEnds.into(o, "deadEnds");
            notes.into(o, "notes");
            beyond.into(o, "beyond");
            unloaded.into(o, "unloaded");
            return o;
        }

        String nameOf(int x, int y, int z) {
            Block b = w.getBlock(x, y, z);
            return WorldQueries.titleOf(b, w.getBlockMetadata(x, y, z), w.getTileEntity(x, y, z));
        }
    }
}
