package alu.aiplayer.world.wiring;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.world.World;
import net.minecraftforge.common.util.ForgeDirection;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import cpw.mods.fml.common.Loader;
import li.cil.oc.api.Driver;
import li.cil.oc.api.internal.Colored;
import li.cil.oc.api.network.Environment;
import li.cil.oc.api.network.Node;
import li.cil.oc.api.network.SidedComponent;
import li.cil.oc.api.network.SidedEnvironment;

import alu.aiplayer.util.J;
import alu.aiplayer.util.Reflect;
import alu.aiplayer.world.Multiparts;

/**
 * OpenComputers cables and directly touching components ({@code Case}, {@code Screen}, {@code Keyboard},
 * {@code PowerConverter}, {@code DiskDrive}, {@code Charger}, {@code Adapter}, {@code NetSplitter}, etc., plus
 * ForgeMultipart {@code CablePart}). Single-node OpenComputers blocks form one shared component network wherever their
 * live nodes are neighbours. Multi-plug blocks ({@code PowerDistributor}, {@code Relay}, {@code Switch}, {@code Rack},
 * {@code AccessPoint}, {@code Microcontroller}) isolate component networks across their faces, so walks stop at them as
 * endpoints while starting directly on one traces each connected face's subnet separately.
 */
final class OcWiring implements WiringReader {

    static final String MEDIUM = "OpenComputers network";
    private static final String OC_TILE_PREFIX = "li.cil.oc.common.tileentity.";
    private static final String CABLE = "li.cil.oc.common.tileentity.Cable";
    private static final String CABLE_PART = "li.cil.oc.integration.fmp.CablePart";
    private static final String NET_SPLITTER = "li.cil.oc.common.tileentity.NetSplitter";
    private static final String ADAPTER = "li.cil.oc.common.tileentity.Adapter";
    private static final String SCREEN = "li.cil.oc.common.tileentity.Screen";
    private static final String POWER_DISTRIBUTOR = "li.cil.oc.common.tileentity.PowerDistributor";
    /** The colour of an undyed cable (`Color.LightGray`), which joins a cable of any colour. */
    private static final int UNDYED = 0xABABAB;

    private static final class OcHandle {

        final TileEntity te;
        final Object part;
        final Node node;

        OcHandle(TileEntity te, Object part, Node node) {
            this.te = te;
            this.part = part;
            this.node = node;
        }
    }

    /** Null when the mod is not installed: nothing of it is touched then. */
    static WiringReader create() {
        return Loader.isModLoaded("OpenComputers") ? new OcWiring() : null;
    }

    private static Object findCablePart(TileEntity te) {
        List<?> parts = Multiparts.partsOf(te);
        if (parts == null) return null;
        for (Object p : parts) {
            if (p != null && CABLE_PART.equals(p.getClass().getName())) return p;
        }
        return null;
    }

    /** The node a block exposes on {@code face}, matching OpenComputers {@code Network.getNetworkNode}. */
    private static Node nodeOn(TileEntity te, int face) {
        if (te == null) return null;
        ForgeDirection dir = ForgeDirection.getOrientation(face);
        if (te instanceof SidedEnvironment se) return se.sidedNode(dir);
        if (te instanceof Environment env) {
            if (te instanceof SidedComponent sc && !sc.canConnectNode(dir)) return null;
            return env.node();
        }
        Object cablePart = findCablePart(te);
        if (cablePart instanceof Environment env) return env.node();
        return null;
    }

    private static boolean isOcOwnTile(TileEntity te) {
        return te != null && te.getClass().getName().startsWith(OC_TILE_PREFIX);
    }

    /** True for Relay, Switch, AccessPoint, Rack, Microcontroller and PowerDistributor (per-face isolated plugs). */
    private static boolean isMultiPlugIsolator(TileEntity te) {
        if (!isOcOwnTile(te) || !(te instanceof SidedEnvironment)) return false;
        return !(te instanceof Environment env) || env.node() == null;
    }

    private static String displayName(TileEntity te) {
        try {
            String n = new ItemStack(te.getBlockType(), 1, te.getBlockMetadata()).getDisplayName();
            if (n != null && !n.isEmpty() && !n.endsWith(".name")) return n;
        } catch (Throwable ignored) {}
        return Wiring.blockName(te);
    }

    @Override
    public void read(TileEntity te, List<Segment> out) {
        if (te == null || te.getWorldObj() == null) return;
        String cls = te.getClass().getName();
        Node node = null;
        Object cablePart = null;
        String name;
        boolean passiveConduit = false;
        String detail = null;

        if (isOcOwnTile(te)) {
            if (!(te instanceof Environment env)) return;
            node = env.node();
            // Multi-plug isolators (Hub / PowerDistributor) have node() == null and do not bridge across faces.
            if (node == null) return;
            name = displayName(te);
            if (cls.equals(CABLE) || cls.equals(NET_SPLITTER)) {
                passiveConduit = true;
            } else if (cls.equals(SCREEN)) {
                Object origin = Reflect.or(te, () -> Reflect.call(te, "origin"));
                int width = Reflect.or(1, () -> ((Number) Reflect.call(te, "width")).intValue());
                int height = Reflect.or(1, () -> ((Number) Reflect.call(te, "height")).intValue());
                if (origin != null && origin != te) {
                    // Non-origin tiles of a merged multi-block screen pass the screen network along without listing N copies.
                    passiveConduit = true;
                } else if (width > 1 || height > 1) {
                    detail = width + "x" + height + " screen";
                }
            }
        } else {
            cablePart = findCablePart(te);
            if (!(cablePart instanceof Environment env)) return;
            node = env.node();
            if (node == null) return;
            String mpName = Multiparts.partName(te, cablePart);
            name = mpName != null ? mpName : "Cable";
            passiveConduit = true;
        }

        Segment s = new Segment(this, MEDIUM, name, new OcHandle(te, cablePart, node));
        s.device = !passiveConduit;
        s.detail = detail;

        // OpenComputers checks cable dye ONLY on Cable and FMP CablePart; Case and Screen tint never isolates cables.
        if (cls.equals(CABLE) && te instanceof Colored col) {
            int c = col.getColor();
            if (c != UNDYED) s.colour = c;
        } else if (cablePart != null) {
            final Object fmpCable = cablePart;
            int c = Reflect.or(UNDYED, () -> ((Number) Reflect.call(fmpCable, "color")).intValue());
            if (c != UNDYED) s.colour = c;
        }

        World w = te.getWorldObj();
        boolean isAdapter = cls.equals(ADAPTER);
        for (int i = 0; i < 6; i++) {
            ForgeDirection d = ForgeDirection.getOrientation(i);
            int nx = te.xCoord + d.offsetX, ny = te.yCoord + d.offsetY, nz = te.zCoord + d.offsetZ;
            if (ny < 0 || ny > 255 || !w.blockExists(nx, ny, nz)) continue;
            Node mine = cablePart != null ? node : nodeOn(te, i);
            TileEntity nte = w.getTileEntity(nx, ny, nz);
            Node other = mine != null ? nodeOn(nte, i ^ 1) : null;
            if (mine != null && other != null && mine.isNeighborOf(other)) {
                s.joined[i] = true;
            } else if (isAdapter && !w.isAirBlock(nx, ny, nz) && isAdapterSideActive(w, te, i, nx, ny, nz)) {
                s.joined[i] = true;
                s.note[i] = "adapted block";
            }
        }
        out.add(s);
    }

    private static boolean isAdapterSideActive(World w, TileEntity adapter, int side, int nx, int ny, int nz) {
        ForgeDirection d = ForgeDirection.getOrientation(side);
        Boolean open = Reflect.or(
            Boolean.TRUE, () -> (Boolean) adapter.getClass().getMethod("isSideOpen", ForgeDirection.class).invoke(adapter, d));
        if (!Boolean.TRUE.equals(open)) return false;
        try {
            return Driver.driverFor(w, nx, ny, nz, d.getOpposite()) != null || Driver.driverFor(w, nx, ny, nz) != null;
        } catch (Throwable t) {
            return false;
        }
    }

    @Override
    public String apart(Segment a, int side, Segment b) {
        String byColour = WiringReader.super.apart(a, side, b);
        if (byColour != null) return byColour;
        if (a.handle instanceof OcHandle ha && b.handle instanceof OcHandle hb) {
            if (ha.te != null && NET_SPLITTER.equals(ha.te.getClass().getName()) && nodeOn(ha.te, side) == null) {
                return "Net Splitter side is closed";
            }
            if (hb.te != null && NET_SPLITTER.equals(hb.te.getClass().getName()) && nodeOn(hb.te, side ^ 1) == null) {
                return "Net Splitter side is closed";
            }
            Node na = ha.part != null ? ha.node : nodeOn(ha.te, side);
            Node nb = hb.part != null ? hb.node : nodeOn(hb.te, side ^ 1);
            if (na == null || nb == null) return "that face of the component does not connect";
        }
        return null;
    }

    @Override
    public boolean couldJoin(Segment s, TileEntity te, int side, TileEntity neighbour) {
        if (!(s.handle instanceof OcHandle h)) return false;
        Node mine = h.part != null ? h.node : nodeOn(te, side);
        if (mine == null) return false;
        return nodeOn(neighbour, side ^ 1) != null;
    }

    @Override
    public String endNote(Segment s, World w, int x, int y, int z, int side, int nx, int ny, int nz) {
        if (s.note[side] != null) return s.note[side];
        TileEntity nte = w.getTileEntity(nx, ny, nz);
        if (isMultiPlugIsolator(nte)) {
            return POWER_DISTRIBUTOR.equals(nte.getClass().getName())
                ? "power-only; isolates component networks"
                : "isolates component networks across faces";
        }
        return null;
    }

    /** Describes a multi-plug isolator (Power Distributor, Relay, Switch, Rack, Microcontroller) for {@code world.block}. */
    static JsonArray describeIsolator(World w, int x, int y, int z) {
        if (!Loader.isModLoaded("OpenComputers")) return null;
        TileEntity te = w.getTileEntity(x, y, z);
        if (!isMultiPlugIsolator(te)) return null;
        JsonObject o = new JsonObject();
        o.addProperty("kind", MEDIUM);
        o.addProperty("name", displayName(te));
        JsonArray joined = new JsonArray();
        for (int i = 0; i < 6; i++) {
            Node plug = nodeOn(te, i);
            if (plug == null) continue;
            int nx = x + Wiring.STEP[i][0], ny = y + Wiring.STEP[i][1], nz = z + Wiring.STEP[i][2];
            if (ny < 0 || ny > 255 || !w.blockExists(nx, ny, nz)) continue;
            Node other = nodeOn(w.getTileEntity(nx, ny, nz), i ^ 1);
            if (other != null && plug.isNeighborOf(other)) joined.add(J.prim(Wiring.SIDES[i]));
        }
        o.add("joined", joined);
        o.addProperty(
            "detail",
            POWER_DISTRIBUTOR.equals(te.getClass().getName())
                ? "power-only; each face is an isolated component network"
                : "each face is an isolated component subnet");
        JsonArray arr = new JsonArray();
        arr.add(o);
        return arr;
    }

    /** Traces each connected face subnet when {@code trace_network} starts directly on a multi-plug isolator. */
    static void traceIsolator(World w, int x, int y, int z, String want, int limit, Map<Long, List<Segment>> read,
        JsonArray networks, Set<String> skipped) {
        if (!Loader.isModLoaded("OpenComputers")) return;
        TileEntity te = w.getTileEntity(x, y, z);
        if (!isMultiPlugIsolator(te)) return;
        String name = displayName(te);
        if (!want.isEmpty()
            && !MEDIUM.toLowerCase(Locale.ROOT).contains(want)
            && !name.toLowerCase(Locale.ROOT).contains(want)) {
            skipped.add(MEDIUM);
            return;
        }
        Set<Long> coveredNeighbors = new HashSet<>();
        int left = limit;
        List<String> emptySides = new ArrayList<>();
        for (int i = 0; i < 6; i++) {
            Node plug = nodeOn(te, i);
            if (plug == null) continue;
            int nx = x + Wiring.STEP[i][0], ny = y + Wiring.STEP[i][1], nz = z + Wiring.STEP[i][2];
            if (ny < 0 || ny > 255 || !w.blockExists(nx, ny, nz)) continue;
            TileEntity nte = w.getTileEntity(nx, ny, nz);
            Node other = nodeOn(nte, i ^ 1);
            if (other == null || !plug.isNeighborOf(other)) continue;
            long nk = Wiring.key(nx, ny, nz);
            if (!coveredNeighbors.add(nk)) continue;
            List<Segment> nSegs = Wiring.segments(w, nx, ny, nz);
            read.put(nk, nSegs);
            boolean hasOcPiece = false;
            for (Segment s : nSegs) if (MEDIUM.equals(s.medium)) hasOcPiece = true;
            if (hasOcPiece) {
                Wiring.Walk walk = new Wiring.Walk(w, MEDIUM, Math.max(1, left), read);
                JsonObject net = walk.from(nx, ny, nz);
                net.addProperty("kind", MEDIUM + " (" + Wiring.SIDES[i] + " face of " + name + ")");
                networks.add(net);
                coveredNeighbors.addAll(walk.walked.keySet());
                left -= walk.walked.size();
            } else {
                emptySides.add(Wiring.SIDES[i]);
            }
        }
        if (networks.size() == 0) {
            // Started on an isolator that currently has no single-node OC subnet attached.
            JsonObject net = new JsonObject();
            net.addProperty("kind", MEDIUM);
            net.addProperty("pieces", 1);
            net.addProperty("whole", true);
            JsonArray kinds = new JsonArray();
            JsonObject k = new JsonObject();
            k.addProperty("name", name);
            k.addProperty("count", 1);
            kinds.add(k);
            net.add("names", kinds);
            net.add("min", Wiring.at(x, y, z));
            net.add("max", Wiring.at(x, y, z));
            net.addProperty("branches", 0);
            JsonArray devs = new JsonArray();
            JsonObject d = Wiring.at(x, y, z);
            d.addProperty("name", name);
            d.addProperty(
                "note",
                emptySides.isEmpty() ? "isolates component networks across faces; no faces joined"
                    : "isolates component networks; joined on " + String.join(", ", emptySides));
            devs.add(d);
            net.add("devices", devs);
            networks.add(net);
        }
    }
}
