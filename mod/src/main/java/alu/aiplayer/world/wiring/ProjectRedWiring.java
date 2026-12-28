package alu.aiplayer.world.wiring;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

import net.minecraft.block.Block;
import net.minecraft.block.BlockCommandBlock;
import net.minecraft.block.BlockDispenser;
import net.minecraft.block.BlockDoor;
import net.minecraft.block.BlockFenceGate;
import net.minecraft.block.BlockHopper;
import net.minecraft.block.BlockNote;
import net.minecraft.block.BlockPistonBase;
import net.minecraft.block.BlockRailBase;
import net.minecraft.block.BlockRedstoneLight;
import net.minecraft.block.BlockTNT;
import net.minecraft.block.BlockTrapDoor;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.world.World;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.act.Machines;
import alu.aiplayer.util.Names;
import alu.aiplayer.util.OptionalMod;
import alu.aiplayer.util.Reflect;
import alu.aiplayer.world.Multiparts;
import alu.aiplayer.world.WorldQueries;
import alu.aiplayer.world.wiring.ProjectRedGraph.Endpoint;
import alu.aiplayer.world.wiring.ProjectRedGraph.Node;
import alu.aiplayer.world.wiring.ProjectRedGraph.WorldView;

/**
 * ProjectRed multipart wires and cables ({@code ProjRed|Transmission} inside {@code ForgeMultipart:block}): bare and
 * insulated redstone wires, bundled cables and low-load power lines, both face-mounted and center framed.
 */
final class ProjectRedWiring {

    private ProjectRedWiring() {}

    static final String REDSTONE_MEDIUM = "ProjectRed redstone wire";
    static final String BUNDLED_MEDIUM = "ProjectRed bundled cable";
    static final String POWER_MEDIUM = "ProjectRed power wire";

    private static Class<?> tileMultipart, wirePart, framedWirePart;
    private static Class<?> redwireCommons, redAlloyCommons, insulatedCommons, bundledCommons, powerCommons;
    private static Method jPartList;
    private static Method faceSide, faceAbsDir, faceOpen, faceCorner, faceStraight, faceInside, faceCenter,
        faceCornerEdgeOpen, faceGetCorner, faceGetStraight, faceGetInternal, faceGetCenter, faceGetItem;
    private static Method centerOpen, centerOut, centerIn, centerGetStraight, centerGetInternal, centerGetItem;
    private static Method rsLevel, insulatedColour, bundledColour;

    private static final OptionalMod PROJECT_RED = new OptionalMod(
        "ProjectRed Transmission is installed but not in a form this mod knows; its wire networks are not read", () -> {
            tileMultipart = Class.forName("codechicken.multipart.TileMultipart");
            jPartList = tileMultipart.getMethod("jPartList");

            wirePart = Class.forName("mrtjp.projectred.transmission.WirePart");
            faceSide = wirePart.getMethod("side");
            faceAbsDir = wirePart.getMethod("absoluteDir", int.class);
            faceOpen = wirePart.getMethod("maskOpen", int.class);
            faceCorner = wirePart.getMethod("maskConnectsCorner", int.class);
            faceStraight = wirePart.getMethod("maskConnectsStraight", int.class);
            faceInside = wirePart.getMethod("maskConnectsInside", int.class);
            faceCenter = wirePart.getMethod("maskConnectsCenter");
            faceCornerEdgeOpen = wirePart.getMethod("outsideCornerEdgeOpen", int.class);
            faceGetCorner = wirePart.getMethod("getCorner", int.class);
            faceGetStraight = wirePart.getMethod("getStraight", int.class);
            faceGetInternal = wirePart.getMethod("getInternal", int.class);
            faceGetCenter = wirePart.getMethod("getCenter");
            faceGetItem = wirePart.getMethod("getItem");

            framedWirePart = Class.forName("mrtjp.projectred.transmission.FramedWirePart");
            centerOpen = framedWirePart.getMethod("maskOpen", int.class);
            centerOut = framedWirePart.getMethod("maskConnectsOut", int.class);
            centerIn = framedWirePart.getMethod("maskConnectsIn", int.class);
            centerGetStraight = framedWirePart.getMethod("getStraight", int.class);
            centerGetInternal = framedWirePart.getMethod("getInternal", int.class);
            centerGetItem = framedWirePart.getMethod("getItem");

            redwireCommons = Class.forName("mrtjp.projectred.transmission.TRedwireCommons");
            rsLevel = redwireCommons.getMethod("rsLevel");
            redAlloyCommons = Class.forName("mrtjp.projectred.transmission.TRedAlloyCommons");
            insulatedCommons = Class.forName("mrtjp.projectred.transmission.TInsulatedCommons");
            insulatedColour = insulatedCommons.getMethod("getInsulatedColour");
            bundledCommons = Class.forName("mrtjp.projectred.transmission.TBundledCableCommons");
            bundledColour = bundledCommons.getMethod("getBundledColour");
            powerCommons = Class.forName("mrtjp.projectred.transmission.TPowerWireCommons");
        });

    static JsonArray describe(TileEntity te) {
        if (te == null || te.getWorldObj() == null || !PROJECT_RED.usable() || !tileMultipart.isInstance(te)) {
            return null;
        }
        return ProjectRedGraph.describeBlock(new LiveWorld(te.getWorldObj()), te.xCoord, te.yCoord, te.zCoord);
    }

    static JsonObject trace(World w, int x, int y, int z, String kind, int limit) {
        if (w == null || !PROJECT_RED.usable()) return null;
        TileEntity te = w.getTileEntity(x, y, z);
        if (te == null || !tileMultipart.isInstance(te)) return null;
        return ProjectRedGraph.trace(new LiveWorld(w), x, y, z, kind, limit);
    }

    private static String mediumOf(Object part) {
        if (redwireCommons.isInstance(part)) return REDSTONE_MEDIUM;
        if (bundledCommons.isInstance(part)) return BUNDLED_MEDIUM;
        if (powerCommons.isInstance(part)) return POWER_MEDIUM;
        return null;
    }

    private static int colourOf(Object part) throws Exception {
        if (insulatedCommons.isInstance(part)) return ((Number) insulatedColour.invoke(part)).intValue();
        if (bundledCommons.isInstance(part)) return ((Number) bundledColour.invoke(part)).intValue();
        return -1;
    }

    private static int signalOf(Object part) throws Exception {
        if (redwireCommons.isInstance(part)) return ((Number) rsLevel.invoke(part)).intValue();
        return -1;
    }

    private static String wireName(TileEntity te, Object part, Method getItem, String fallback) {
        try {
            Object st = getItem.invoke(part);
            if (st instanceof ItemStack stack && stack.getItem() != null) {
                String n = Names.displayName(stack);
                if (n != null && !n.isEmpty() && !n.endsWith(".name")) return n;
            }
        } catch (Throwable ignored) {}
        String mp = Multiparts.partName(te, part);
        return mp != null ? mp : fallback;
    }

    private static String coverNote(TileEntity te, int face) {
        if (te == null) return null;
        for (Machines.Cover c : Machines.covers(te)) {
            if (c.side == face && c.item != null) return "cover: " + Names.displayName(c.item);
        }
        return null;
    }

    private static String gateNote(Object part) {
        String facing = Multiparts.gateFacing(part);
        return facing != null ? "facing " + facing : null;
    }

    /**
     * Whether a non-multipart block that a bare Red Alloy Wire sits directly on is a redstone source, consumer or
     * controllable machine on that touched face (rather than an inert wall, floor or tank casing).
     */
    private static boolean isUndersideRedstoneTarget(Block b, TileEntity te, String coverOnFace) {
        if (coverOnFace != null) return true;
        if (b.canProvidePower()) return true;
        if (b instanceof BlockRedstoneLight || b instanceof BlockDispenser || b instanceof BlockHopper
            || b instanceof BlockPistonBase || b instanceof BlockDoor || b instanceof BlockTrapDoor
            || b instanceof BlockFenceGate || b instanceof BlockNote || b instanceof BlockTNT
            || b instanceof BlockCommandBlock || b instanceof BlockRailBase) {
            return true;
        }
        if (te == null) return false;
        if (Machines.isRunnable(te)) return true;
        String cls = te.getClass().getName();
        return cls.startsWith("li.cil.oc.common.tileentity.");
    }

    private static final class LiveWorld implements WorldView {

        final World w;

        LiveWorld(World w) {
            this.w = w;
        }

        @Override
        public boolean loaded(int x, int y, int z) {
            return y >= 0 && y <= 255 && w.blockExists(x, y, z);
        }

        @Override
        public List<Node> wiresAt(int x, int y, int z) {
            if (!loaded(x, y, z)) return Collections.emptyList();
            TileEntity te = w.getTileEntity(x, y, z);
            if (te == null || !tileMultipart.isInstance(te)) return Collections.emptyList();
            List<?> parts;
            try {
                parts = (List<?>) jPartList.invoke(te);
            } catch (Throwable t) {
                return Collections.emptyList();
            }
            if (parts == null || parts.isEmpty()) return Collections.emptyList();
            List<Node> out = new ArrayList<>(2);
            for (Object part : parts) {
                if (part == null) continue;
                String medium = mediumOf(part);
                if (medium == null) continue;
                try {
                    if (wirePart.isInstance(part)) {
                        int side = ((Number) faceSide.invoke(part)).intValue();
                        if (side < 0 || side >= 6) continue;
                        int[] dirs = new int[4];
                        int corner = 0, straight = 0, inside = 0, open = 0, cornerEdge = 0;
                        for (int r = 0; r < 4; r++) {
                            dirs[r] = ((Number) faceAbsDir.invoke(part, r)).intValue();
                            if ((Boolean) faceCorner.invoke(part, r)) corner |= 1 << r;
                            if ((Boolean) faceStraight.invoke(part, r)) straight |= 1 << r;
                            if ((Boolean) faceInside.invoke(part, r)) inside |= 1 << r;
                            if ((Boolean) faceOpen.invoke(part, r)) open |= 1 << r;
                            if ((Boolean) faceCornerEdgeOpen.invoke(part, r)) cornerEdge |= 1 << r;
                        }
                        boolean center = (Boolean) faceCenter.invoke(part);
                        boolean bare = redAlloyCommons.isInstance(part);
                        String name = wireName(te, part, faceGetItem, medium);
                        out.add(
                            Node.face(
                                x, y, z, side, medium, name, colourOf(part), signalOf(part), bare, dirs, corner,
                                straight, inside, open, cornerEdge, center, part));
                    } else if (framedWirePart.isInstance(part)) {
                        int outMask = 0, inMask = 0, openMask = 0;
                        for (int s = 0; s < 6; s++) {
                            if ((Boolean) centerOut.invoke(part, s)) outMask |= 1 << s;
                            if ((Boolean) centerIn.invoke(part, s)) inMask |= 1 << s;
                            if ((Boolean) centerOpen.invoke(part, s)) openMask |= 1 << s;
                        }
                        String name = wireName(te, part, centerGetItem, medium);
                        out.add(
                            Node.center(
                                x, y, z, medium, name, colourOf(part), signalOf(part), outMask, inMask, openMask,
                                part));
                    }
                } catch (Throwable ignored) {}
            }
            return out;
        }

        @Override
        public Endpoint internalEnd(Node from, int r, int targetSlot) {
            try {
                TileEntity te = w.getTileEntity(from.x, from.y, from.z);
                Object mp = from.slot < 6 ? faceGetInternal.invoke(from.handle, r)
                    : centerGetInternal.invoke(from.handle, targetSlot);
                if (mp == null) return null;
                return new Endpoint(
                    from.x, from.y, from.z, Multiparts.partName(te, mp), null, ProjectRedGraph.SIDES[targetSlot],
                    gateNote(mp));
            } catch (Throwable t) {
                return null;
            }
        }

        @Override
        public Endpoint centerEnd(Node from) {
            try {
                TileEntity te = w.getTileEntity(from.x, from.y, from.z);
                Object mp = faceGetCenter.invoke(from.handle);
                if (mp == null) return null;
                return new Endpoint(from.x, from.y, from.z, Multiparts.partName(te, mp), null, "center", gateNote(mp));
            } catch (Throwable t) {
                return null;
            }
        }

        @Override
        public Endpoint straightEnd(Node from, int rOrSide, int dir, int nx, int ny, int nz) {
            int back = dir ^ 1;
            try {
                Object mp = from.slot < 6 ? faceGetStraight.invoke(from.handle, rOrSide)
                    : centerGetStraight.invoke(from.handle, rOrSide);
                if (mp != null) {
                    TileEntity nte = w.getTileEntity(nx, ny, nz);
                    return new Endpoint(
                        nx, ny, nz, Multiparts.partName(nte, mp), ProjectRedGraph.SIDES[back], null, gateNote(mp));
                }
            } catch (Throwable ignored) {}
            if (w.isAirBlock(nx, ny, nz)) return null;
            Block b = w.getBlock(nx, ny, nz);
            int meta = w.getBlockMetadata(nx, ny, nz);
            TileEntity nte = w.getTileEntity(nx, ny, nz);
            return new Endpoint(
                nx, ny, nz, WorldQueries.titleOf(b, meta, nte), ProjectRedGraph.SIDES[back], null,
                coverNote(nte, back));
        }

        @Override
        public Endpoint cornerEnd(Node from, int r, int dir, int cx, int cy, int cz) {
            try {
                Object mp = faceGetCorner.invoke(from.handle, r);
                if (mp == null) return null;
                TileEntity cte = w.getTileEntity(cx, cy, cz);
                return new Endpoint(
                    cx, cy, cz, Multiparts.partName(cte, mp), ProjectRedGraph.SIDES[from.slot ^ 1], null,
                    gateNote(mp));
            } catch (Throwable t) {
                return null;
            }
        }

        @Override
        public Endpoint undersideEnd(Node from, int mx, int my, int mz, int mface) {
            if (w.isAirBlock(mx, my, mz)) return null;
            TileEntity mte = w.getTileEntity(mx, my, mz);
            if (mte != null && tileMultipart.isInstance(mte)) return null;
            Block b = w.getBlock(mx, my, mz);
            String cover = coverNote(mte, mface);
            if (!isUndersideRedstoneTarget(b, mte, cover)) return null;
            int meta = w.getBlockMetadata(mx, my, mz);
            return new Endpoint(
                mx, my, mz, WorldQueries.titleOf(b, meta, mte), ProjectRedGraph.SIDES[mface], null, cover);
        }
    }
}
