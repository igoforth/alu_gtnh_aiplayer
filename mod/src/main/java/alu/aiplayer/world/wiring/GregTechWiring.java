package alu.aiplayer.world.wiring;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.List;

import net.minecraft.block.Block;
import net.minecraft.inventory.IInventory;
import net.minecraft.inventory.ISidedInventory;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.util.ChunkCoordinates;
import net.minecraft.world.World;
import net.minecraftforge.common.util.ForgeDirection;
import net.minecraftforge.fluids.FluidTankInfo;
import net.minecraftforge.fluids.IFluidHandler;

import alu.aiplayer.act.Machines;
import alu.aiplayer.util.Reflect;
import alu.aiplayer.world.WorldQueries;

/**
 * GregTech cables, fluid pipes, item pipes, TecTech laser/data pipes, and GregTech long-distance fluid and item
 * pipelines ({@code BlockLongDistancePipe} runs between {@code MTELongDistancePipelineBase} input and output
 * endpoints).
 */
final class GregTechWiring implements WiringReader {

    static final String LD_FLUID_MEDIUM = "GregTech long-distance fluid pipeline";
    static final String LD_ITEM_MEDIUM = "GregTech long-distance item pipeline";

    private static final class LdHandle {

        final Object meta;
        final boolean endpoint;
        final boolean fluidKind;

        LdHandle(Object meta, boolean endpoint, boolean fluidKind) {
            this.meta = meta;
            this.endpoint = endpoint;
            this.fluidKind = fluidKind;
        }
    }

    private final Class<?> igte, imte, pipe, cable, fluid, item, frame, coloured;
    private final Method connected, canConnect, inputDisabled, colour, connectsToItemPipe, frontFacing, backFacing;

    private final Class<?> ldPipeBlock, ldBase, ldFluid, ldItem;
    private final Field fTarget, fSender, fTargetPos, fTooCloseTarget, fTooCloseSender, fMinDist;
    private final Method ldCoords;

    GregTechWiring() throws Exception {
        Class<?> dir = ForgeDirection.class;
        igte = Class.forName("gregtech.api.interfaces.tileentity.IGregTechTileEntity");
        imte = Class.forName("gregtech.api.interfaces.metatileentity.IMetaTileEntity");
        pipe = Class.forName("gregtech.api.metatileentity.MetaPipeEntity");
        cable = Class.forName("gregtech.api.metatileentity.implementations.MTECable");
        fluid = Class.forName("gregtech.api.metatileentity.implementations.MTEFluidPipe");
        item = Class.forName("gregtech.api.metatileentity.implementations.MTEItemPipe");
        frame = Class.forName("gregtech.api.metatileentity.implementations.MTEFrame");
        coloured = Class.forName("gregtech.api.interfaces.tileentity.IColoredTileEntity");
        connected = pipe.getMethod("isConnectedAtSide", dir);
        canConnect = pipe.getMethod("canConnect", dir, TileEntity.class);
        inputDisabled = fluid.getMethod("isInputDisabledAtSide", dir);
        colour = coloured.getMethod("getColorization");
        connectsToItemPipe = imte.getMethod("connectsToItemPipe", dir);
        frontFacing = igte.getMethod("getFrontFacing");
        backFacing = igte.getMethod("getBackFacing");

        ldPipeBlock = Reflect.or(null, () -> Class.forName("gregtech.api.items.BlockLongDistancePipe"));
        ldBase = Reflect.or(
            null, () -> Class.forName("gregtech.common.tileentities.machines.long_distance.MTELongDistancePipelineBase"));
        ldFluid = Reflect.or(
            null, () -> Class.forName("gregtech.common.tileentities.machines.long_distance.MTELongDistancePipelineFluid"));
        ldItem = Reflect.or(
            null, () -> Class.forName("gregtech.common.tileentities.machines.long_distance.MTELongDistancePipelineItem"));
        if (ldBase != null) {
            fTarget = accessibleField(ldBase, "mTarget");
            fSender = accessibleField(ldBase, "mSender");
            fTargetPos = accessibleField(ldBase, "mTargetPos");
            fTooCloseTarget = accessibleField(ldBase, "mTooCloseTarget");
            fTooCloseSender = accessibleField(ldBase, "mTooCloseSender");
            fMinDist = accessibleField(ldBase, "minimalDistancePoints");
            ldCoords = Reflect.or(null, () -> ldBase.getMethod("getCoords"));
        } else {
            fTarget = fSender = fTargetPos = fTooCloseTarget = fTooCloseSender = fMinDist = null;
            ldCoords = null;
        }
    }

    private static Field accessibleField(Class<?> cls, String name) {
        return Reflect.or(null, () -> {
            Field f = cls.getDeclaredField(name);
            f.setAccessible(true);
            return f;
        });
    }

    @Override
    public void read(World w, int x, int y, int z, Block block, int meta, TileEntity te, List<Segment> out) {
        if (ldPipeBlock != null && ldPipeBlock.isInstance(block) && (meta == 0 || meta == 1)) {
            readLdPipeBlock(w, x, y, z, block, meta, out);
            return;
        }
        if (te == null) return;
        Object m = Machines.meta(te);
        if (m == null) return;
        if (ldBase != null && ldBase.isInstance(m)) {
            readLdEndpoint(w, x, y, z, te, m, out);
            return;
        }
        if (!pipe.isInstance(m) || frame.isInstance(m)) return;
        String medium;
        if (cable.isInstance(m)) medium = "GregTech cable";
        else if (fluid.isInstance(m)) medium = "GregTech fluid pipe";
        else if (item.isInstance(m)) medium = "GregTech item pipe";
        else medium = "GregTech " + m.getClass().getSimpleName();
        String name = Machines.name(te);
        Segment s = new Segment(this, medium, name != null ? name : medium, m);
        try {
            for (int i = 0; i < 6; i++) {
                ForgeDirection d = ForgeDirection.getOrientation(i);
                s.joined[i] = (Boolean) connected.invoke(m, d);
                if (s.joined[i] && fluid.isInstance(m) && (Boolean) inputDisabled.invoke(m, d)) {
                    s.note[i] = "input disabled: nothing enters the pipe from this side";
                }
            }
            if (coloured.isInstance(te)) s.colour = ((Number) colour.invoke(te)).intValue();
        } catch (Throwable t) {
            return;
        }
        out.add(s);
    }

    private boolean isMatchingLdPipe(World w, int x, int y, int z, boolean fluidKind) {
        if (ldPipeBlock == null || y < 0 || y > 255 || !w.blockExists(x, y, z)) return false;
        Block b = w.getBlock(x, y, z);
        return ldPipeBlock.isInstance(b) && w.getBlockMetadata(x, y, z) == (fluidKind ? 0 : 1);
    }

    private boolean isMatchingLdEndpoint(Object metaObj, boolean fluidKind) {
        return fluidKind ? (ldFluid != null && ldFluid.isInstance(metaObj))
            : (ldItem != null && ldItem.isInstance(metaObj));
    }

    private int frontOf(TileEntity te) throws Exception {
        return igte.isInstance(te) ? ((ForgeDirection) frontFacing.invoke(te)).ordinal() : -1;
    }

    private int backOf(TileEntity te) throws Exception {
        return igte.isInstance(te) ? ((ForgeDirection) backFacing.invoke(te)).ordinal() : -1;
    }

    private void readLdPipeBlock(World w, int x, int y, int z, Block block, int meta, List<Segment> out) {
        boolean fluidKind = meta == 0;
        String medium = fluidKind ? LD_FLUID_MEDIUM : LD_ITEM_MEDIUM;
        String name = WorldQueries.blockName(block, meta);
        Segment s = new Segment(this, medium, name != null ? name : medium, new LdHandle(null, false, fluidKind));
        for (int i = 0; i < 6; i++) {
            int nx = x + Wiring.STEP[i][0], ny = y + Wiring.STEP[i][1], nz = z + Wiring.STEP[i][2];
            if (ny < 0 || ny > 255 || !w.blockExists(nx, ny, nz)) continue;
            if (isMatchingLdPipe(w, nx, ny, nz, fluidKind)) {
                s.joined[i] = true;
                continue;
            }
            TileEntity nte = w.getTileEntity(nx, ny, nz);
            Object nm = Machines.meta(nte);
            if (nm != null && isMatchingLdEndpoint(nm, fluidKind)) {
                try {
                    int nbFront = frontOf(nte), nbBack = backOf(nte);
                    int opp = i ^ 1;
                    // Sender attaches pipe on its back; Receiver attaches pipe on its front (provided back isn't pipe).
                    boolean receiverSide = opp == nbFront
                        && !isMatchingLdPipe(
                            w, nx + Wiring.STEP[nbBack][0], ny + Wiring.STEP[nbBack][1], nz + Wiring.STEP[nbBack][2],
                            fluidKind);
                    if (opp == nbBack || receiverSide) s.joined[i] = true;
                } catch (Throwable ignored) {}
            }
        }
        out.add(s);
    }

    private void readLdEndpoint(World w, int x, int y, int z, TileEntity te, Object m, List<Segment> out) {
        boolean fluidKind;
        if (ldFluid != null && ldFluid.isInstance(m)) fluidKind = true;
        else if (ldItem != null && ldItem.isInstance(m)) fluidKind = false;
        else return;

        String medium = fluidKind ? LD_FLUID_MEDIUM : LD_ITEM_MEDIUM;
        String name = Machines.name(te);
        Segment s = new Segment(this, medium, name != null ? name : medium, new LdHandle(m, true, fluidKind));
        s.device = true;
        try {
            int front = frontOf(te), back = backOf(te);
            if (front < 0 || front >= 6 || back < 0 || back >= 6) return;

            boolean pipeAtBack = isMatchingLdPipe(
                w, x + Wiring.STEP[back][0], y + Wiring.STEP[back][1], z + Wiring.STEP[back][2], fluidKind);
            boolean pipeAtFront = !pipeAtBack && isMatchingLdPipe(
                w, x + Wiring.STEP[front][0], y + Wiring.STEP[front][1], z + Wiring.STEP[front][2], fluidKind);

            if (pipeAtBack) s.joined[back] = true;
            if (pipeAtFront) s.joined[front] = true;

            // External input on front (when front is not the pipe side)
            if (!pipeAtFront) {
                int fx = x + Wiring.STEP[front][0], fy = y + Wiring.STEP[front][1], fz = z + Wiring.STEP[front][2];
                if (fy >= 0 && fy <= 255 && w.blockExists(fx, fy, fz)) {
                    TileEntity fte = w.getTileEntity(fx, fy, fz);
                    if (isExternalTransferPartner(fte, front ^ 1, fluidKind)) {
                        s.joined[front] = true;
                        s.note[front] = "pipeline input";
                    }
                }
            }
            // External output on back (when back is not the pipe side)
            if (!pipeAtBack) {
                int bx = x + Wiring.STEP[back][0], by = y + Wiring.STEP[back][1], bz = z + Wiring.STEP[back][2];
                if (by >= 0 && by <= 255 && w.blockExists(bx, by, bz)) {
                    TileEntity bte = w.getTileEntity(bx, by, bz);
                    if (isExternalTransferPartner(bte, back ^ 1, fluidKind)) {
                        s.joined[back] = true;
                        s.note[back] = "pipeline output";
                    }
                }
            }

            s.detail = ldEndpointSummary(te, m, front, back, pipeAtBack, pipeAtFront);
        } catch (Throwable t) {
            return;
        }
        out.add(s);
    }

    private boolean isExternalTransferPartner(TileEntity nte, int enterFace, boolean fluidKind) throws Exception {
        if (nte == null) return false;
        Object nm = Machines.meta(nte);
        if (nm != null) {
            if (ldBase != null && ldBase.isInstance(nm)) return false;
            if (pipe.isInstance(nm)) {
                if (fluidKind && !fluid.isInstance(nm)) return false;
                if (!fluidKind && !item.isInstance(nm)) return false;
                return (Boolean) connected.invoke(nm, ForgeDirection.getOrientation(enterFace));
            }
            if (!fluidKind) {
                if ((Boolean) connectsToItemPipe.invoke(nm, ForgeDirection.getOrientation(enterFace))) return true;
                return nte instanceof ISidedInventory si && si.getAccessibleSlotsFromSide(enterFace).length > 0;
            }
        }
        if (fluidKind) {
            if (!(nte instanceof IFluidHandler fh)) return false;
            FluidTankInfo[] tanks = fh.getTankInfo(ForgeDirection.getOrientation(enterFace));
            return tanks != null && tanks.length > 0;
        }
        if (nte instanceof ISidedInventory si) return si.getAccessibleSlotsFromSide(enterFace).length > 0;
        return nte instanceof IInventory inv && inv.getSizeInventory() > 0;
    }

    private ChunkCoordinates coordsOf(Object ldMeta) {
        if (ldMeta == null || ldCoords == null) return null;
        return Reflect.or(null, () -> (ChunkCoordinates) ldCoords.invoke(ldMeta));
    }

    private String ldEndpointSummary(TileEntity te, Object m, int front, int back, boolean pipeAtBack,
        boolean pipeAtFront) {
        StringBuilder sb = new StringBuilder();
        sb.append("input face ").append(Wiring.SIDES[front]).append(", output face ").append(Wiring.SIDES[back]);
        try {
            int minDist = fMinDist != null ? fMinDist.getInt(null) : 64;
            Object target = fTarget != null ? fTarget.get(m) : null;
            Object sender = fSender != null ? fSender.get(m) : null;
            ChunkCoordinates targetPos = fTargetPos != null ? (ChunkCoordinates) fTargetPos.get(m) : null;
            Object closeTarget = fTooCloseTarget != null ? fTooCloseTarget.get(m) : null;
            Object closeSender = fTooCloseSender != null ? fTooCloseSender.get(m) : null;

            if (target != null && target != m) {
                ChunkCoordinates tc = coordsOf(target);
                if (tc != null) {
                    sb.append("; linked to output at (").append(tc.posX).append(",").append(tc.posY).append(",")
                        .append(tc.posZ).append(")");
                    return sb.toString();
                }
            }
            if (sender != null && sender != m) {
                ChunkCoordinates sc = coordsOf(sender);
                if (sc != null) {
                    sb.append("; linked from input at (").append(sc.posX).append(",").append(sc.posY).append(",")
                        .append(sc.posZ).append(")");
                    return sb.toString();
                }
            }
            if (closeTarget != null && closeTarget != m) {
                ChunkCoordinates tc = coordsOf(closeTarget);
                if (tc != null) {
                    int dist = Math.abs(te.xCoord - tc.posX) + Math.abs(te.yCoord - tc.posY)
                        + Math.abs(te.zCoord - tc.posZ);
                    sb.append("; too close to output at (").append(tc.posX).append(",").append(tc.posY).append(",")
                        .append(tc.posZ).append(") (Manhattan distance ").append(dist).append(", needs > ")
                        .append(minDist).append(")");
                    return sb.toString();
                }
            }
            if (closeSender != null && closeSender != m) {
                ChunkCoordinates sc = coordsOf(closeSender);
                if (sc != null) {
                    int dist = Math.abs(te.xCoord - sc.posX) + Math.abs(te.yCoord - sc.posY)
                        + Math.abs(te.zCoord - sc.posZ);
                    sb.append("; too close to input at (").append(sc.posX).append(",").append(sc.posY).append(",")
                        .append(sc.posZ).append(") (Manhattan distance ").append(dist).append(", needs > ")
                        .append(minDist).append(")");
                    return sb.toString();
                }
            }
            if (targetPos != null
                && !(targetPos.posX == te.xCoord && targetPos.posY == te.yCoord && targetPos.posZ == te.zCoord)) {
                sb.append("; target at (").append(targetPos.posX).append(",").append(targetPos.posY).append(",")
                    .append(targetPos.posZ).append(")");
            } else if (!pipeAtBack && !pipeAtFront) {
                sb.append("; no pipeline blocks on input or output face");
            }
        } catch (Throwable ignored) {}
        return sb.toString();
    }

    @Override
    public boolean keepsJoins() {
        return true;
    }

    @Override
    public boolean keepsJoins(Segment s) {
        return !(s.handle instanceof LdHandle);
    }

    @Override
    public String apart(Segment a, int side, Segment b) {
        if (a.handle instanceof LdHandle ha && b.handle instanceof LdHandle hb) {
            if (ha.endpoint && hb.endpoint) {
                return "long-distance pipeline endpoints require pipeline blocks (> 64 Manhattan distance) between them";
            }
            if (ha.endpoint || hb.endpoint) {
                return "long-distance pipeline blocks connect only to an endpoint's front (input) or back (output) face";
            }
        }
        return WiringReader.super.apart(a, side, b);
    }

    @Override
    public boolean couldJoin(Segment s, TileEntity te, int side, TileEntity neighbour) {
        try {
            if (s.handle instanceof LdHandle lh) {
                if (!lh.endpoint || te == null) return false;
                int front = frontOf(te), back = backOf(te);
                if (side != front && side != back) return false;
                // Flag an adjacent regular GT fluid/item pipe on the external face that isn't wrenched open to us.
                Object nm = Machines.meta(neighbour);
                if (nm != null && pipe.isInstance(nm)) {
                    if (lh.fluidKind && fluid.isInstance(nm)) {
                        return !(Boolean) connected.invoke(nm, ForgeDirection.getOrientation(side ^ 1));
                    }
                    if (!lh.fluidKind && item.isInstance(nm)) {
                        return !(Boolean) connected.invoke(nm, ForgeDirection.getOrientation(side ^ 1));
                    }
                }
                return false;
            }

            if (s.colour >= 0 && coloured.isInstance(neighbour)) {
                int nc = ((Number) colour.invoke(neighbour)).intValue();
                if (nc >= 0 && nc != s.colour) return false;
            }

            ForgeDirection dir = ForgeDirection.getOrientation(side);
            ForgeDirection opp = dir.getOpposite();
            if (item.isInstance(s.handle)) {
                Object nm = Machines.meta(neighbour);
                if (nm != null) {
                    // GT5U's MTEItemPipe.canConnect returns true for all IGregTechTileEntity tiles (including power
                    // cables, fluid pipes, frames and 0-slot energy/muffler hatches). Filter to real item targets.
                    if (pipe.isInstance(nm) || frame.isInstance(nm)) return false;
                    if (ldFluid != null && ldFluid.isInstance(nm)) return false;
                    if (ldItem != null && ldItem.isInstance(nm)) {
                        int nFront = frontOf(neighbour), nBack = backOf(neighbour);
                        return (side ^ 1) == nFront || (side ^ 1) == nBack;
                    }
                    boolean accepts = (Boolean) connectsToItemPipe.invoke(nm, opp)
                        || (neighbour instanceof ISidedInventory si && si.getAccessibleSlotsFromSide(side ^ 1).length > 0);
                    if (!accepts) return false;
                }
            } else if (fluid.isInstance(s.handle)) {
                Object nm = Machines.meta(neighbour);
                if (nm != null && ldFluid != null && ldFluid.isInstance(nm)) {
                    int nFront = frontOf(neighbour), nBack = backOf(neighbour);
                    return (side ^ 1) == nFront || (side ^ 1) == nBack;
                }
            }
            return (Boolean) canConnect.invoke(s.handle, dir, neighbour);
        } catch (Throwable t) {
            return false;
        }
    }

    @Override
    public String endNote(Segment s, World w, int x, int y, int z, int side, int nx, int ny, int nz) {
        String base = s.note[side];
        if (s.handle instanceof LdHandle || ldBase == null) return base;
        try {
            TileEntity nte = w.getTileEntity(nx, ny, nz);
            Object nm = Machines.meta(nte);
            if (nm != null && ldBase.isInstance(nm)) {
                int front = frontOf(nte), back = backOf(nte);
                int enter = side ^ 1;
                if (enter != front && enter != back) {
                    return "wrong face: long-distance pipeline connects only on " + Wiring.SIDES[front]
                        + " (input) and " + Wiring.SIDES[back] + " (output)";
                }
                boolean fluidKind = ldFluid != null && ldFluid.isInstance(nm);
                boolean pipeAtBack = isMatchingLdPipe(
                    w, nx + Wiring.STEP[back][0], ny + Wiring.STEP[back][1], nz + Wiring.STEP[back][2], fluidKind);
                boolean pipeAtFront = !pipeAtBack && isMatchingLdPipe(
                    w, nx + Wiring.STEP[front][0], ny + Wiring.STEP[front][1], nz + Wiring.STEP[front][2], fluidKind);
                String summary = ldEndpointSummary(nte, nm, front, back, pipeAtBack, pipeAtFront);
                return (enter == front ? "pipeline input (" : "pipeline output (") + summary + ")";
            }
        } catch (Throwable ignored) {}
        return base;
    }
}
