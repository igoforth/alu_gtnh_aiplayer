package alu.aiplayer.world.wiring;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Set;

import net.minecraft.block.Block;
import net.minecraft.block.BlockCommandBlock;
import net.minecraft.block.BlockCompressedPowered;
import net.minecraft.block.BlockDispenser;
import net.minecraft.block.BlockDoor;
import net.minecraft.block.BlockFenceGate;
import net.minecraft.block.BlockHopper;
import net.minecraft.block.BlockNote;
import net.minecraft.block.BlockPistonBase;
import net.minecraft.block.BlockRailBase;
import net.minecraft.block.BlockRedstoneComparator;
import net.minecraft.block.BlockRedstoneDiode;
import net.minecraft.block.BlockRedstoneLight;
import net.minecraft.block.BlockRedstoneRepeater;
import net.minecraft.block.BlockRedstoneTorch;
import net.minecraft.block.BlockRedstoneWire;
import net.minecraft.block.BlockTNT;
import net.minecraft.block.BlockTrapDoor;
import net.minecraft.init.Blocks;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.tileentity.TileEntityComparator;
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
import alu.aiplayer.world.wiring.ProjectRedGraph.Kind;
import alu.aiplayer.world.wiring.ProjectRedGraph.Node;
import alu.aiplayer.world.wiring.ProjectRedGraph.WorldView;

/**
 * Redstone circuits and ProjectRed multipart cables: ProjectRed wires ({@code ProjRed|Transmission}), ProjectRed logic
 * and bundled gates ({@code ProjRed|Integration} / {@code ProjRed|Fabrication}), vanilla redstone dust, comparators,
 * repeaters and redstone torches, and ExtraUtilities timers ({@code BlockTimer}).
 */
final class ProjectRedWiring {

    private ProjectRedWiring() {}

    static final String REDSTONE_MEDIUM = "Redstone circuit";
    static final String BUNDLED_MEDIUM = "ProjectRed bundled cable";
    static final String POWER_MEDIUM = "ProjectRed power wire";

    /** Rear input world side (0..5) for BlockRedstoneDiode metadata (meta & 3): 0=south, 1=west, 2=north, 3=east. */
    private static final int[] DIODE_INPUT_SIDE = { 3, 4, 2, 5 };

    private static final Class<?> EXTRA_UTILS_TIMER = Reflect.or(
        null, () -> Class.forName("com.rwtema.extrautils.block.BlockTimer"));

    private static Class<?> tileMultipart, wirePart, framedWirePart;
    private static Class<?> redwireCommons, redAlloyCommons, insulatedCommons, bundledCommons, powerCommons;
    private static Method jPartList;
    private static Method faceSide, faceAbsDir, faceOpen, faceCorner, faceStraight, faceInside, faceCenter,
        faceCornerEdgeOpen, faceGetCorner, faceGetStraight, faceGetInternal, faceGetCenter, faceGetItem;
    private static Method centerOpen, centerOut, centerIn, centerGetStraight, centerGetInternal, centerGetItem;
    private static Method rsLevel, insulatedColour, bundledColour;

    private static Class<?> gatePart, redstoneGatePart, arrayGatePart, bundledGatePart;
    private static Method gateSide, gateShape, gateToInternal, gateToAbsolute, gateAbsDir, gateOpen, gateCorner,
        gateStraight, gateInside, gateCornerEdgeOpen, gateGetCorner, gateGetStraight, gateGetInternal, gateGetItem;
    private static Method getLogicRS, rsInMask, rsOutMask, rsGetOutput;
    private static Method getLogicArray, arrayRedwireMask, arrayPropMask, arrayGetSignal, arrayCanCross;
    private static Method getLogicBundled, bundledInMask, bundledOutMask;

    private static final OptionalMod PROJECT_RED_TRANSMISSION = new OptionalMod(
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

    private static final OptionalMod PROJECT_RED_GATES = new OptionalMod(
        "ProjectRed Integration is installed but not in a form this mod knows; its logic gates are not followed", () -> {
            if (tileMultipart == null) {
                tileMultipart = Class.forName("codechicken.multipart.TileMultipart");
                jPartList = tileMultipart.getMethod("jPartList");
            }
            gatePart = Class.forName("mrtjp.projectred.integration.GatePart");
            gateSide = gatePart.getMethod("side");
            gateShape = gatePart.getMethod("shape");
            gateToInternal = gatePart.getMethod("toInternal", int.class);
            gateToAbsolute = gatePart.getMethod("toAbsolute", int.class);
            gateAbsDir = gatePart.getMethod("absoluteDir", int.class);
            gateOpen = gatePart.getMethod("maskOpen", int.class);
            gateCorner = gatePart.getMethod("maskConnectsCorner", int.class);
            gateStraight = gatePart.getMethod("maskConnectsStraight", int.class);
            gateInside = gatePart.getMethod("maskConnectsInside", int.class);
            gateCornerEdgeOpen = gatePart.getMethod("outsideCornerEdgeOpen", int.class);
            gateGetCorner = gatePart.getMethod("getCorner", int.class);
            gateGetStraight = gatePart.getMethod("getStraight", int.class);
            gateGetInternal = gatePart.getMethod("getInternal", int.class);
            gateGetItem = gatePart.getMethod("getItem");

            redstoneGatePart = Class.forName("mrtjp.projectred.integration.RedstoneGatePart");
            getLogicRS = redstoneGatePart.getMethod("getLogicRS");
            Class<?> rsLogic = Class.forName("mrtjp.projectred.integration.RedstoneGateLogic");
            rsInMask = rsLogic.getMethod("inputMask", int.class);
            rsOutMask = rsLogic.getMethod("outputMask", int.class);
            rsGetOutput = rsLogic.getMethod("getOutput", redstoneGatePart, int.class);

            arrayGatePart = Reflect.or(null, () -> Class.forName("mrtjp.projectred.integration.TArrayGatePart"));
            if (arrayGatePart != null) {
                getLogicArray = arrayGatePart.getMethod("getLogicArray");
                Class<?> arrayLogic = Class.forName("mrtjp.projectred.integration.TArrayGateLogic");
                arrayRedwireMask = arrayLogic.getMethod("redwireMask", int.class);
                arrayPropMask = arrayLogic.getMethod("propogationMask", int.class);
                arrayGetSignal = arrayLogic.getMethod("getSignal", int.class);
                arrayCanCross = arrayLogic.getMethod("canCross");
            }

            bundledGatePart = Reflect.or(null, () -> Class.forName("mrtjp.projectred.integration.TBundledGatePart"));
            if (bundledGatePart != null) {
                getLogicBundled = bundledGatePart.getMethod("getLogicBundled");
                Class<?> bLogic = Class.forName("mrtjp.projectred.integration.TBundledGateLogic");
                bundledInMask = bLogic.getMethod("bundledInputMask", int.class);
                bundledOutMask = bLogic.getMethod("bundledOutputMask", int.class);
            }
        });

    static JsonArray describe(World w, int x, int y, int z) {
        if (w == null || y < 0 || y > 255 || !w.blockExists(x, y, z)) return null;
        return ProjectRedGraph.describeBlock(new LiveWorld(w), x, y, z);
    }

    static int traceInto(World w, int x, int y, int z, String want, int limit, JsonArray networks,
        Set<String> notTraced) {
        if (w == null || y < 0 || y > 255 || !w.blockExists(x, y, z)) return 0;
        return ProjectRedGraph.traceInto(new LiveWorld(w), x, y, z, want, limit, networks, notTraced);
    }

    private static String wireMediumOf(Object part) {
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

    private static String partItemName(TileEntity te, Object part, Method getItem, String fallback) {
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

    private static String gateFacingNote(Object part) {
        String facing = Multiparts.gateFacing(part);
        return facing != null ? "facing " + facing : null;
    }

    private static boolean isExtraUtilsTimer(Block b) {
        return EXTRA_UTILS_TIMER != null && EXTRA_UTILS_TIMER.isInstance(b);
    }

    private static boolean isFullBlockRedstonePiece(Block b) {
        return b instanceof BlockRedstoneWire || b instanceof BlockRedstoneComparator
            || b instanceof BlockRedstoneRepeater || b instanceof BlockRedstoneTorch || isExtraUtilsTimer(b);
    }

    /**
     * Whether a non-circuit block adjacent to a redstone piece is a meaningful redstone source, consumer or
     * controllable machine on that touched face (rather than an inert wall, floor or tank casing).
     */
    private static boolean isRedstoneTargetBlock(Block b, TileEntity te, String coverOnFace) {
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

    private static int torchAttachmentSide(int meta) {
        return switch (meta) {
            case 1 -> 4; // attached to west block (x - 1)
            case 2 -> 5; // attached to east block (x + 1)
            case 3 -> 2; // attached to north block (z - 1)
            case 4 -> 3; // attached to south block (z + 1)
            default -> 0; // attached to floor below (y - 1)
        };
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
        public boolean normalCube(int x, int y, int z) {
            return loaded(x, y, z) && w.getBlock(x, y, z).isNormalCube();
        }

        @Override
        public List<Node> wiresAt(int x, int y, int z) {
            if (!loaded(x, y, z) || w.isAirBlock(x, y, z)) return Collections.emptyList();
            Block b = w.getBlock(x, y, z);
            if (isFullBlockRedstonePiece(b)) {
                Node fb = readFullBlockNode(x, y, z, b, w.getBlockMetadata(x, y, z), w.getTileEntity(x, y, z));
                return fb != null ? Collections.singletonList(fb) : Collections.emptyList();
            }

            boolean hasWires = PROJECT_RED_TRANSMISSION.usable();
            boolean hasGates = PROJECT_RED_GATES.usable();
            if (!hasWires && !hasGates) return Collections.emptyList();

            TileEntity te = w.getTileEntity(x, y, z);
            if (te == null || tileMultipart == null || !tileMultipart.isInstance(te)) return Collections.emptyList();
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
                try {
                    if (hasWires && wirePart.isInstance(part)) {
                        String medium = wireMediumOf(part);
                        if (medium == null) continue;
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
                        String name = partItemName(te, part, faceGetItem, medium);
                        out.add(
                            Node.face(
                                x, y, z, side, medium, name, colourOf(part), signalOf(part), bare, dirs, corner,
                                straight, inside, open, cornerEdge, center, part));
                    } else if (hasWires && framedWirePart.isInstance(part)) {
                        String medium = wireMediumOf(part);
                        if (medium == null) continue;
                        int outMask = 0, inMask = 0, openMask = 0;
                        for (int s = 0; s < 6; s++) {
                            if ((Boolean) centerOut.invoke(part, s)) outMask |= 1 << s;
                            if ((Boolean) centerIn.invoke(part, s)) inMask |= 1 << s;
                            if ((Boolean) centerOpen.invoke(part, s)) openMask |= 1 << s;
                        }
                        String name = partItemName(te, part, centerGetItem, medium);
                        out.add(
                            Node.center(
                                x, y, z, medium, name, colourOf(part), signalOf(part), outMask, inMask, openMask,
                                part));
                    } else if (hasGates && redstoneGatePart.isInstance(part)) {
                        readGateNodes(te, part, x, y, z, out);
                    }
                } catch (Throwable ignored) {}
            }
            return out;
        }

        private void readGateNodes(TileEntity te, Object part, int x, int y, int z, List<Node> out) throws Exception {
            int side = ((Number) gateSide.invoke(part)).intValue();
            if (side < 0 || side >= 6) return;
            int shape = ((Number) gateShape.invoke(part)).intValue();
            int[] dirs = new int[4];
            int corner = 0, straight = 0, inside = 0, open = 0, cornerEdge = 0;
            for (int r = 0; r < 4; r++) {
                dirs[r] = ((Number) gateAbsDir.invoke(part, r)).intValue();
                if ((Boolean) gateCorner.invoke(part, r)) corner |= 1 << r;
                if ((Boolean) gateStraight.invoke(part, r)) straight |= 1 << r;
                if ((Boolean) gateInside.invoke(part, r)) inside |= 1 << r;
                if ((Boolean) gateOpen.invoke(part, r)) open |= 1 << r;
                if ((Boolean) gateCornerEdgeOpen.invoke(part, r)) cornerEdge |= 1 << r;
            }
            String name = partItemName(te, part, gateGetItem, "ProjectRed Gate");
            int frontRot = ((Number) gateToAbsolute.invoke(part, 0)).intValue();
            int frontDir = (frontRot >= 0 && frontRot < 4) ? dirs[frontRot] : -1;

            Object rsLogic = getLogicRS.invoke(part);
            int internalRsIn = rsLogic != null ? ((Number) rsInMask.invoke(rsLogic, shape)).intValue() : 0;
            int internalRsOut = rsLogic != null ? ((Number) rsOutMask.invoke(rsLogic, shape)).intValue() : 0;

            boolean isArray = arrayGatePart != null && arrayGatePart.isInstance(part);
            Object arrLogic = isArray ? getLogicArray.invoke(part) : null;
            int internalRw = arrLogic != null ? ((Number) arrayRedwireMask.invoke(arrLogic, shape)).intValue() : 0;
            boolean crossingIsolated = arrLogic != null && (Boolean) arrayCanCross.invoke(arrLogic);

            boolean isBundled = bundledGatePart != null && bundledGatePart.isInstance(part);
            Object bLogic = isBundled ? getLogicBundled.invoke(part) : null;
            int internalBIn = bLogic != null ? ((Number) bundledInMask.invoke(bLogic, shape)).intValue() : 0;
            int internalBOut = bLogic != null ? ((Number) bundledOutMask.invoke(bLogic, shape)).intValue() : 0;
            boolean hybrid = ((internalRsIn | internalRsOut | internalRw) != 0) && ((internalBIn | internalBOut) != 0);

            if (crossingIsolated) {
                // Null Cell: two electrically isolated crossing redstone buses ({0,2} and {1,3}) on one face.
                emitCrossingAxisGate(
                    part, arrLogic, x, y, z, side, side, 0b0101, name, dirs, corner, straight, inside, open,
                    cornerEdge, out);
                emitCrossingAxisGate(
                    part, arrLogic, x, y, z, side, ProjectRedGraph.CROSS_AXIS_OFFSET + side, 0b1010, name, dirs,
                    corner, straight, inside, open, cornerEdge, out);
                return;
            }

            if ((internalRsIn | internalRsOut | internalRw) != 0) {
                int absIn = 0, absOut = 0, absBus = 0;
                int maxOutSig = -1;
                List<String> inSides = new ArrayList<>(4), outSides = new ArrayList<>(4);
                for (int r = 0; r < 4; r++) {
                    int ir = ((Number) gateToInternal.invoke(part, r)).intValue();
                    boolean isRw = (internalRw & (1 << ir)) != 0;
                    boolean isIn = (internalRsIn & (1 << ir)) != 0;
                    boolean isOut = (internalRsOut & (1 << ir)) != 0;
                    if (isRw) {
                        absBus |= 1 << r;
                        int pMask = ((Number) arrayPropMask.invoke(arrLogic, ir)).intValue();
                        int rawSig = ((Number) arrayGetSignal.invoke(arrLogic, pMask)).intValue();
                        int level = rawSig <= 0 ? 0 : Math.min(15, (rawSig + 16) / 17);
                        maxOutSig = Math.max(maxOutSig, level);
                    } else {
                        if (isIn) {
                            absIn |= 1 << r;
                            inSides.add(ProjectRedGraph.SIDES[dirs[r]]);
                        }
                        if (isOut) {
                            absOut |= 1 << r;
                            int level = rsLogic != null
                                ? ((Number) rsGetOutput.invoke(rsLogic, part, ir)).intValue()
                                : 0;
                            maxOutSig = Math.max(maxOutSig, level);
                            outSides.add(ProjectRedGraph.SIDES[dirs[r]] + "=" + level);
                        }
                    }
                }
                int active = absIn | absOut | absBus;
                StringBuilder detail = new StringBuilder();
                if (frontDir >= 0) detail.append("facing ").append(ProjectRedGraph.SIDES[frontDir]);
                if (!inSides.isEmpty()) {
                    if (detail.length() > 0) detail.append(", ");
                    detail.append("in ").append(String.join("/", inSides));
                }
                if (!outSides.isEmpty()) {
                    if (detail.length() > 0) detail.append(", ");
                    detail.append("out ").append(String.join("/", outSides));
                }
                if (hybrid) {
                    if (detail.length() > 0) detail.append("; ");
                    detail.append("bridges bundled cable");
                }
                out.add(
                    Node.gate(
                        x, y, z, side, REDSTONE_MEDIUM, name, maxOutSig, detail.toString(), dirs, corner & active,
                        straight & active, inside & active, open, cornerEdge, absIn, absOut, absBus, part));
            }

            if ((internalBIn | internalBOut) != 0) {
                int absBIn = 0, absBOut = 0;
                List<String> bSides = new ArrayList<>(4);
                for (int r = 0; r < 4; r++) {
                    int ir = ((Number) gateToInternal.invoke(part, r)).intValue();
                    boolean bi = (internalBIn & (1 << ir)) != 0;
                    boolean bo = (internalBOut & (1 << ir)) != 0;
                    if (bi) absBIn |= 1 << r;
                    if (bo) absBOut |= 1 << r;
                    if (bi || bo) bSides.add(ProjectRedGraph.SIDES[dirs[r]]);
                }
                int activeB = absBIn | absBOut;
                StringBuilder detail = new StringBuilder();
                if (frontDir >= 0) detail.append("facing ").append(ProjectRedGraph.SIDES[frontDir]);
                if (!bSides.isEmpty()) {
                    if (detail.length() > 0) detail.append(", ");
                    detail.append("bundled ").append(String.join("/", bSides));
                }
                if (hybrid) {
                    if (detail.length() > 0) detail.append("; ");
                    detail.append("bridges redstone circuit");
                }
                out.add(
                    Node.gate(
                        x, y, z, side, BUNDLED_MEDIUM, name, -1, detail.toString(), dirs, corner & activeB,
                        straight & activeB, inside & activeB, open, cornerEdge, absBIn, absBOut, activeB, part));
            }
        }

        private void emitCrossingAxisGate(Object part, Object arrLogic, int x, int y, int z, int side, int slot,
            int internalAxisMask, String name, int[] dirs, int corner, int straight, int inside, int open,
            int cornerEdge, List<Node> out) throws Exception {
            int absBus = 0;
            List<String> axisDirs = new ArrayList<>(2);
            for (int r = 0; r < 4; r++) {
                int ir = ((Number) gateToInternal.invoke(part, r)).intValue();
                if ((internalAxisMask & (1 << ir)) != 0) {
                    absBus |= 1 << r;
                    axisDirs.add(ProjectRedGraph.SIDES[dirs[r]]);
                }
            }
            int rawSig = ((Number) arrayGetSignal.invoke(arrLogic, internalAxisMask)).intValue();
            int level = rawSig <= 0 ? 0 : Math.min(15, (rawSig + 16) / 17);
            String detail = "isolated crossing axis " + String.join("-", axisDirs) + " (" + level + "/15)";
            out.add(
                Node.gate(
                    x, y, z, slot, REDSTONE_MEDIUM, name, level, detail, dirs, corner & absBus, straight & absBus,
                    inside & absBus, open, cornerEdge, 0, 0, absBus, part));
        }

        private Node readFullBlockNode(int x, int y, int z, Block b, int meta, TileEntity te) {
            String name = WorldQueries.titleOf(b, meta, te);
            if (isExtraUtilsTimer(b)) {
                int sig = meta == 1 ? 15 : 0;
                String detail = meta == 2 ? "paused by redstone input"
                    : meta == 1 ? "pulsing (15/15)"
                    : "ticking";
                return Node.fullBlock(
                    x, y, z, REDSTONE_MEDIUM, name, sig, true, detail, 0x3F, 0x3F, 0x3F, 0, 0, 0, 0x3F, b);
            }
            if (b instanceof BlockRedstoneComparator) {
                int inSide = DIODE_INPUT_SIDE[meta & 3];
                int outSide = inSide ^ 1;
                int latA = (inSide <= 3) ? 4 : 2;
                int latB = latA ^ 1;
                int sig = te instanceof TileEntityComparator tc ? tc.getOutputSignal() : ((meta & 8) != 0 ? 15 : 0);
                String mode = (meta & 4) != 0 ? "subtract" : "compare";
                int latMask = 0;
                if (canComparatorReadSide(x, y, z, latA)) latMask |= 1 << latA;
                if (canComparatorReadSide(x, y, z, latB)) latMask |= 1 << latB;
                int inMask = (1 << inSide) | latMask;
                int outMask = 1 << outSide;
                String detail = mode + " mode, facing " + ProjectRedGraph.SIDES[outSide] + ", out " + sig + "/15";
                return Node.fullBlock(
                    x, y, z, REDSTONE_MEDIUM, name, sig, true, detail, inMask | outMask, inMask, outMask, 0, 0,
                    outMask, 1 << inSide, te != null ? te : b);
            }
            if (b instanceof BlockRedstoneRepeater rep) {
                int inSide = DIODE_INPUT_SIDE[meta & 3];
                int outSide = inSide ^ 1;
                int latA = (inSide <= 3) ? 4 : 2;
                int latB = latA ^ 1;
                int delay = ((meta & 12) >> 2) + 1;
                boolean powered = b == Blocks.powered_repeater;
                boolean locked = Reflect.or(Boolean.FALSE, () -> rep.func_149910_g(w, x, y, z, meta));
                int lockMask = 0;
                if (isDiodePointingInto(x, y, z, latA)) lockMask |= 1 << latA;
                if (isDiodePointingInto(x, y, z, latB)) lockMask |= 1 << latB;
                int inMask = (1 << inSide) | lockMask;
                int outMask = 1 << outSide;
                String detail = "facing " + ProjectRedGraph.SIDES[outSide] + ", delay " + delay
                    + (locked ? ", locked" : "");
                return Node.fullBlock(
                    x, y, z, REDSTONE_MEDIUM, name, powered ? 15 : 0, true, detail, inMask | outMask, inMask, outMask,
                    0, 0, outMask, 1 << inSide, b);
            }
            if (b instanceof BlockRedstoneTorch) {
                boolean lit = b == Blocks.redstone_torch;
                int attach = torchAttachmentSide(meta);
                int inMask = 1 << attach;
                int outMask = 0x3F & ~inMask;
                String detail = "attached " + ProjectRedGraph.SIDES[attach] + (lit ? " (lit)" : " (unlit)");
                return Node.fullBlock(
                    x, y, z, REDSTONE_MEDIUM, name, lit ? 15 : 0, true, detail, 0x3F, inMask, outMask, 0, 0,
                    1 << 1, inMask, b);
            }
            if (b instanceof BlockRedstoneWire) {
                int stepUp = 0, stepDown = 0;
                boolean ceilingBlocked = y < 255 && normalCube(x, y + 1, z);
                int horizConnect = 0;
                for (int s = 2; s < 6; s++) {
                    int nx = x + ProjectRedGraph.STEP[s][0], nz = z + ProjectRedGraph.STEP[s][2];
                    if (!loaded(nx, y, nz)) {
                        horizConnect |= 1 << s;
                        continue;
                    }
                    horizConnect |= 1 << s;
                    if (!ceilingBlocked && y < 255 && normalCube(nx, y, nz) && loaded(nx, y + 1, nz)
                        && w.getBlock(nx, y + 1, nz) instanceof BlockRedstoneWire) {
                        stepUp |= 1 << s;
                    }
                    if (y > 0 && !normalCube(nx, y, nz) && loaded(nx, y - 1, nz)
                        && w.getBlock(nx, y - 1, nz) instanceof BlockRedstoneWire) {
                        stepDown |= 1 << s;
                    }
                }
                int connectMask = horizConnect | (1 << 0);
                // Dust strongly powers the block beneath it, and any horizontal block it points straight into.
                int strongMask = (1 << 0) | dustHorizontalPointMask(x, y, z);
                return Node.fullBlock(
                    x, y, z, REDSTONE_MEDIUM, name, meta, false, null, connectMask, connectMask, connectMask, stepUp,
                    stepDown, strongMask, 0x3F, b);
            }
            return null;
        }

        private int dustHorizontalPointMask(int x, int y, int z) {
            int connectedSides = 0, count = 0;
            for (int s = 2; s < 6; s++) {
                int nx = x + ProjectRedGraph.STEP[s][0], nz = z + ProjectRedGraph.STEP[s][2];
                if (!loaded(nx, y, nz)) continue;
                Block nb = w.getBlock(nx, y, nz);
                if (isFullBlockRedstonePiece(nb) || nb.canProvidePower()
                    || (tileMultipart != null && tileMultipart.isInstance(w.getTileEntity(nx, y, nz)))
                    || ((s >= 2) && y < 255 && !normalCube(x, y + 1, z) && normalCube(nx, y, nz)
                        && loaded(nx, y + 1, nz) && w.getBlock(nx, y + 1, nz) instanceof BlockRedstoneWire)
                    || ((s >= 2) && y > 0 && !normalCube(nx, y, nz)
                        && loaded(nx, y - 1, nz) && w.getBlock(nx, y - 1, nz) instanceof BlockRedstoneWire)) {
                    connectedSides |= 1 << s;
                    count++;
                }
            }
            if (count == 0) return 0x3C;
            if (count == 1) {
                int only = Integer.numberOfTrailingZeros(connectedSides);
                return (1 << only) | (1 << (only ^ 1));
            }
            return connectedSides;
        }

        private boolean isDiodePointingInto(int x, int y, int z, int sideFromHere) {
            int nx = x + ProjectRedGraph.STEP[sideFromHere][0];
            int nz = z + ProjectRedGraph.STEP[sideFromHere][2];
            if (!loaded(nx, y, nz)) return false;
            Block nb = w.getBlock(nx, y, nz);
            if (!(nb instanceof BlockRedstoneDiode)) return false;
            int nMeta = w.getBlockMetadata(nx, y, nz);
            int nOut = DIODE_INPUT_SIDE[nMeta & 3] ^ 1;
            return nOut == (sideFromHere ^ 1);
        }

        private boolean canComparatorReadSide(int x, int y, int z, int sideFromHere) {
            int nx = x + ProjectRedGraph.STEP[sideFromHere][0];
            int nz = z + ProjectRedGraph.STEP[sideFromHere][2];
            if (!loaded(nx, y, nz)) return true;
            Block nb = w.getBlock(nx, y, nz);
            if (nb instanceof BlockRedstoneWire || nb instanceof BlockRedstoneTorch
                || nb instanceof BlockCompressedPowered || isExtraUtilsTimer(nb)) {
                return true;
            }
            if (nb instanceof BlockRedstoneDiode) return isDiodePointingInto(x, y, z, sideFromHere);
            TileEntity nte = w.getTileEntity(nx, y, nz);
            return tileMultipart != null && tileMultipart.isInstance(nte);
        }

        @Override
        public List<Endpoint> fullBlockEnds(Node from) {
            if (!loaded(from.x, from.y, from.z)) return Collections.emptyList();
            Block b = w.getBlock(from.x, from.y, from.z);
            if (!(b instanceof BlockRedstoneComparator)) return Collections.emptyList();
            int meta = w.getBlockMetadata(from.x, from.y, from.z);
            int inSide = DIODE_INPUT_SIDE[meta & 3];
            int rx = from.x + ProjectRedGraph.STEP[inSide][0];
            int ry = from.y;
            int rz = from.z + ProjectRedGraph.STEP[inSide][2];
            if (!loaded(rx, ry, rz) || w.isAirBlock(rx, ry, rz)) return Collections.emptyList();
            Block rb = w.getBlock(rx, ry, rz);
            if (!isFullBlockRedstonePiece(rb) && rb.hasComparatorInputOverride()) {
                int rmeta = w.getBlockMetadata(rx, ry, rz);
                TileEntity rte = w.getTileEntity(rx, ry, rz);
                return Collections.singletonList(
                    new Endpoint(
                        rx, ry, rz, WorldQueries.titleOf(rb, rmeta, rte), ProjectRedGraph.SIDES[inSide ^ 1], null,
                        "comparator reads fullness"));
            }
            if (rb.isNormalCube()) {
                int fx = rx + ProjectRedGraph.STEP[inSide][0];
                int fz = rz + ProjectRedGraph.STEP[inSide][2];
                if (loaded(fx, ry, fz) && !w.isAirBlock(fx, ry, fz)) {
                    Block fb = w.getBlock(fx, ry, fz);
                    if (!isFullBlockRedstonePiece(fb) && fb.hasComparatorInputOverride()) {
                        int fmeta = w.getBlockMetadata(fx, ry, fz);
                        TileEntity fte = w.getTileEntity(fx, ry, fz);
                        String wall = WorldQueries.titleOf(rb, w.getBlockMetadata(rx, ry, rz), w.getTileEntity(rx, ry, rz));
                        return Collections.singletonList(
                            new Endpoint(
                                fx, ry, fz, WorldQueries.titleOf(fb, fmeta, fte), ProjectRedGraph.SIDES[inSide ^ 1],
                                null, "comparator reads fullness through " + wall));
                    }
                }
            }
            return Collections.emptyList();
        }

        @Override
        public Endpoint internalEnd(Node from, int r, int targetSlot) {
            try {
                TileEntity te = w.getTileEntity(from.x, from.y, from.z);
                Object mp = from.kind == Kind.FACE_WIRE ? faceGetInternal.invoke(from.handle, r)
                    : from.kind == Kind.FACE_GATE ? gateGetInternal.invoke(from.handle, r)
                    : centerGetInternal.invoke(from.handle, targetSlot);
                if (mp == null) return null;
                return new Endpoint(
                    from.x, from.y, from.z, Multiparts.partName(te, mp), null, ProjectRedGraph.SIDES[targetSlot],
                    gateFacingNote(mp));
            } catch (Throwable t) {
                return null;
            }
        }

        @Override
        public Endpoint centerEnd(Node from) {
            try {
                if (from.kind != Kind.FACE_WIRE) return null;
                TileEntity te = w.getTileEntity(from.x, from.y, from.z);
                Object mp = faceGetCenter.invoke(from.handle);
                if (mp == null) return null;
                return new Endpoint(
                    from.x, from.y, from.z, Multiparts.partName(te, mp), null, "center", gateFacingNote(mp));
            } catch (Throwable t) {
                return null;
            }
        }

        @Override
        public Endpoint straightEnd(Node from, int rOrSide, int dir, int nx, int ny, int nz) {
            int back = dir ^ 1;
            try {
                Object mp = from.kind == Kind.FACE_WIRE ? faceGetStraight.invoke(from.handle, rOrSide)
                    : from.kind == Kind.FACE_GATE ? gateGetStraight.invoke(from.handle, rOrSide)
                    : from.kind == Kind.CENTER_WIRE ? centerGetStraight.invoke(from.handle, rOrSide)
                    : null;
                if (mp != null) {
                    TileEntity nte = w.getTileEntity(nx, ny, nz);
                    return new Endpoint(
                        nx, ny, nz, Multiparts.partName(nte, mp), ProjectRedGraph.SIDES[back], null,
                        gateFacingNote(mp));
                }
            } catch (Throwable ignored) {}
            if (w.isAirBlock(nx, ny, nz)) return null;
            Block b = w.getBlock(nx, ny, nz);
            if (isFullBlockRedstonePiece(b)) return null;
            TileEntity nte = w.getTileEntity(nx, ny, nz);
            if (nte != null && tileMultipart != null && tileMultipart.isInstance(nte)) return null;
            String cover = coverNote(nte, back);
            if ((from.kind == Kind.FACE_GATE || from.kind == Kind.FULL_BLOCK)
                && !isRedstoneTargetBlock(b, nte, cover)) {
                return null;
            }
            int meta = w.getBlockMetadata(nx, ny, nz);
            return new Endpoint(
                nx, ny, nz, WorldQueries.titleOf(b, meta, nte), ProjectRedGraph.SIDES[back], null, cover);
        }

        @Override
        public Endpoint cornerEnd(Node from, int r, int dir, int cx, int cy, int cz) {
            try {
                Object mp = from.kind == Kind.FACE_WIRE ? faceGetCorner.invoke(from.handle, r)
                    : from.kind == Kind.FACE_GATE ? gateGetCorner.invoke(from.handle, r)
                    : null;
                if (mp == null) return null;
                TileEntity cte = w.getTileEntity(cx, cy, cz);
                int mount = from.mountSide();
                return new Endpoint(
                    cx, cy, cz, Multiparts.partName(cte, mp),
                    ProjectRedGraph.SIDES[mount >= 0 ? (mount ^ 1) : (dir ^ 1)], null, gateFacingNote(mp));
            } catch (Throwable t) {
                return null;
            }
        }

        @Override
        public Endpoint undersideEnd(Node from, int mx, int my, int mz, int mface) {
            if (w.isAirBlock(mx, my, mz)) return null;
            Block b = w.getBlock(mx, my, mz);
            if (isFullBlockRedstonePiece(b)) return null;
            TileEntity mte = w.getTileEntity(mx, my, mz);
            if (mte != null && tileMultipart != null && tileMultipart.isInstance(mte)) return null;
            String cover = coverNote(mte, mface);
            if (!isRedstoneTargetBlock(b, mte, cover)) return null;
            int meta = w.getBlockMetadata(mx, my, mz);
            return new Endpoint(
                mx, my, mz, WorldQueries.titleOf(b, meta, mte), ProjectRedGraph.SIDES[mface], null, cover);
        }
    }
}
