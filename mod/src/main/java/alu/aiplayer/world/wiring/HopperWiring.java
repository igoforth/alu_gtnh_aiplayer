package alu.aiplayer.world.wiring;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Set;

import net.minecraft.block.BlockHopper;
import net.minecraft.inventory.IInventory;
import net.minecraft.inventory.ISidedInventory;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.tileentity.TileEntityHopper;
import net.minecraft.world.World;
import net.minecraftforge.common.util.ForgeDirection;
import net.minecraftforge.fluids.FluidTankInfo;
import net.minecraftforge.fluids.IFluidHandler;

import alu.aiplayer.act.Machines;
import alu.aiplayer.util.Reflect;

/**
 * Vanilla hoppers ({@link TileEntityHopper}) and OpenBlocks vacuum hoppers ({@code TileEntityVacuumHopper}), traced
 * along active item-push and top-pull chains as well as configured Liquid XP fluid outputs.
 */
final class HopperWiring implements WiringReader {

    static final String ITEM_MEDIUM = "Item hopper";
    static final String XP_MEDIUM = "Vacuum hopper XP";

    private final Class<?> vacuumHopper;
    private final Field fItemOutputs, fXpOutputs, fVacuumDisabled;
    private final Class<?> gtPipe, gtItemPipe, gtFluidPipe, gtImte;
    private final Method gtConnected, gtConnectsToItemPipe;

    HopperWiring() {
        vacuumHopper = Reflect.or(null, () -> Class.forName("openblocks.common.tileentity.TileEntityVacuumHopper"));
        if (vacuumHopper != null) {
            fItemOutputs = Reflect.or(null, () -> vacuumHopper.getField("itemOutputs"));
            fXpOutputs = Reflect.or(null, () -> vacuumHopper.getField("xpOutputs"));
            fVacuumDisabled = Reflect.or(null, () -> vacuumHopper.getField("vacuumDisabled"));
        } else {
            fItemOutputs = fXpOutputs = fVacuumDisabled = null;
        }
        gtPipe = Reflect.or(null, () -> Class.forName("gregtech.api.metatileentity.MetaPipeEntity"));
        gtItemPipe = Reflect.or(null, () -> Class.forName("gregtech.api.metatileentity.implementations.MTEItemPipe"));
        gtFluidPipe = Reflect.or(null, () -> Class.forName("gregtech.api.metatileentity.implementations.MTEFluidPipe"));
        gtImte = Reflect.or(null, () -> Class.forName("gregtech.api.interfaces.metatileentity.IMetaTileEntity"));
        gtConnected = gtPipe != null
            ? Reflect.or(null, () -> gtPipe.getMethod("isConnectedAtSide", ForgeDirection.class))
            : null;
        gtConnectsToItemPipe = gtImte != null
            ? Reflect.or(null, () -> gtImte.getMethod("connectsToItemPipe", ForgeDirection.class))
            : null;
    }

    private boolean isVacuumHopper(TileEntity te) {
        return te != null && vacuumHopper != null && vacuumHopper.isInstance(te);
    }

    private Set<?> syncableSides(TileEntity te, Field field) {
        if (te == null || field == null) return Collections.emptySet();
        Object sync = Reflect.or(null, () -> field.get(te));
        if (sync == null) return Collections.emptySet();
        Object val = Reflect.or(null, () -> Reflect.call(sync, "getValue"));
        return val instanceof Set<?> set ? set : Collections.emptySet();
    }

    private boolean hasOutputSide(Set<?> dirs, int side) {
        return dirs.contains(ForgeDirection.getOrientation(side));
    }

    private boolean isVacuumDisabled(TileEntity te) {
        if (te == null || fVacuumDisabled == null) return false;
        Object sync = Reflect.or(null, () -> fVacuumDisabled.get(te));
        if (sync == null) return false;
        return Boolean.TRUE.equals(Reflect.or(Boolean.FALSE, () -> (Boolean) Reflect.call(sync, "get")));
    }

    private boolean acceptsItems(TileEntity nte, int enterFace) {
        if (nte == null) return false;
        if (nte instanceof TileEntityHopper) return true;
        // TileEntityVacuumHopper registers SidedInventoryAdapter with canInsert=false on all sides.
        if (isVacuumHopper(nte)) return false;
        Object nm = Machines.meta(nte);
        if (nm != null && gtPipe != null) {
            if (gtPipe.isInstance(nm)) {
                if (gtItemPipe == null || !gtItemPipe.isInstance(nm) || gtConnected == null) return false;
                return Boolean.TRUE.equals(
                    Reflect.or(Boolean.FALSE, () -> (Boolean) gtConnected.invoke(nm, ForgeDirection.getOrientation(enterFace))));
            }
            if (gtConnectsToItemPipe != null && Boolean.TRUE.equals(
                Reflect.or(Boolean.FALSE, () -> (Boolean) gtConnectsToItemPipe.invoke(nm, ForgeDirection.getOrientation(enterFace))))) {
                return true;
            }
            return nte instanceof ISidedInventory si && si.getAccessibleSlotsFromSide(enterFace).length > 0;
        }
        if (nte instanceof ISidedInventory si) return si.getAccessibleSlotsFromSide(enterFace).length > 0;
        return nte instanceof IInventory inv && inv.getSizeInventory() > 0;
    }

    private boolean providesItemsToHopperBelow(TileEntity above) {
        if (above == null) return false;
        if (above instanceof TileEntityHopper) return true;
        if (isVacuumHopper(above)) return hasOutputSide(syncableSides(above, fItemOutputs), 0);
        Object nm = Machines.meta(above);
        if (nm != null && gtPipe != null && gtPipe.isInstance(nm)) return false;
        if (above instanceof ISidedInventory si) return si.getAccessibleSlotsFromSide(0).length > 0;
        return above instanceof IInventory inv && inv.getSizeInventory() > 0;
    }

    private boolean acceptsFluid(TileEntity nte, int enterFace) {
        if (!(nte instanceof IFluidHandler fh)) return false;
        Object nm = Machines.meta(nte);
        if (nm != null && gtPipe != null && gtPipe.isInstance(nm)) {
            if (gtFluidPipe == null || !gtFluidPipe.isInstance(nm) || gtConnected == null) return false;
            return Boolean.TRUE.equals(
                Reflect.or(Boolean.FALSE, () -> (Boolean) gtConnected.invoke(nm, ForgeDirection.getOrientation(enterFace))));
        }
        FluidTankInfo[] tanks = fh.getTankInfo(ForgeDirection.getOrientation(enterFace));
        return tanks != null && tanks.length > 0;
    }

    @Override
    public void read(TileEntity te, List<Segment> out) {
        if (te == null || te.getWorldObj() == null) return;
        if (te instanceof TileEntityHopper) {
            readVanillaHopper(te, out);
        } else if (isVacuumHopper(te)) {
            readVacuumHopper(te, out);
        }
    }

    private void readVanillaHopper(TileEntity te, List<Segment> out) {
        World w = te.getWorldObj();
        int meta = te.getBlockMetadata();
        int outSide = BlockHopper.getDirectionFromMetadata(meta);
        boolean locked = !BlockHopper.func_149917_c(meta);

        Segment s = new Segment(this, ITEM_MEDIUM, Wiring.blockName(te), te);
        s.device = true;
        s.idle = locked;

        StringBuilder detail = new StringBuilder();
        if (outSide >= 0 && outSide < 6) {
            detail.append("pointing ").append(Wiring.SIDES[outSide]);
            int ox = te.xCoord + Wiring.STEP[outSide][0];
            int oy = te.yCoord + Wiring.STEP[outSide][1];
            int oz = te.zCoord + Wiring.STEP[outSide][2];
            if (oy >= 0 && oy <= 255 && w.blockExists(ox, oy, oz)) {
                TileEntity target = w.getTileEntity(ox, oy, oz);
                if (acceptsItems(target, outSide ^ 1)) {
                    s.joined[outSide] = true;
                    s.note[outSide] = "pushes items";
                } else {
                    detail.append(" (no item receiver there)");
                }
            }
        }
        if (locked) {
            if (detail.length() > 0) detail.append(", ");
            detail.append("locked by redstone");
        }
        s.detail = detail.toString();

        // Pulls from container or hopper directly above (side 1 = UP)
        if (te.yCoord < 255 && w.blockExists(te.xCoord, te.yCoord + 1, te.zCoord)) {
            TileEntity above = w.getTileEntity(te.xCoord, te.yCoord + 1, te.zCoord);
            if (providesItemsToHopperBelow(above)) {
                s.joined[1] = true;
                if (!(above instanceof TileEntityHopper) && !isVacuumHopper(above)) {
                    s.note[1] = "pulls items from above";
                }
            }
        }

        // Accepts pushes from adjacent hoppers / vacuum hoppers on any side, and top-pull from a hopper directly below
        for (int i = 0; i < 6; i++) {
            if (s.joined[i]) continue;
            int nx = te.xCoord + Wiring.STEP[i][0], ny = te.yCoord + Wiring.STEP[i][1], nz = te.zCoord + Wiring.STEP[i][2];
            if (ny < 0 || ny > 255 || !w.blockExists(nx, ny, nz)) continue;
            TileEntity nte = w.getTileEntity(nx, ny, nz);
            if (nte instanceof TileEntityHopper) {
                int nOut = BlockHopper.getDirectionFromMetadata(nte.getBlockMetadata());
                if (nOut == (i ^ 1) || i == 0) s.joined[i] = true;
            } else if (isVacuumHopper(nte) && hasOutputSide(syncableSides(nte, fItemOutputs), i ^ 1)) {
                s.joined[i] = true;
            }
        }
        out.add(s);
    }

    private void readVacuumHopper(TileEntity te, List<Segment> out) {
        World w = te.getWorldObj();
        Set<?> itemOuts = syncableSides(te, fItemOutputs);
        Set<?> xpOuts = syncableSides(te, fXpOutputs);
        boolean disabled = isVacuumDisabled(te);
        String name = Wiring.blockName(te);

        Segment items = new Segment(this, ITEM_MEDIUM, name, te);
        items.device = true;
        items.idle = disabled;

        List<String> outNames = new ArrayList<>();
        for (int i = 0; i < 6; i++) {
            if (!hasOutputSide(itemOuts, i)) continue;
            outNames.add(Wiring.SIDES[i]);
            int nx = te.xCoord + Wiring.STEP[i][0], ny = te.yCoord + Wiring.STEP[i][1], nz = te.zCoord + Wiring.STEP[i][2];
            if (ny < 0 || ny > 255 || !w.blockExists(nx, ny, nz)) continue;
            TileEntity nte = w.getTileEntity(nx, ny, nz);
            if (acceptsItems(nte, i ^ 1)) {
                items.joined[i] = true;
                items.note[i] = "pushes items";
            }
        }
        StringBuilder detail = new StringBuilder();
        if (disabled) detail.append("vacuum disabled");
        if (outNames.isEmpty()) {
            if (detail.length() > 0) detail.append("; ");
            detail.append("no item output sides set");
        } else {
            if (detail.length() > 0) detail.append("; ");
            detail.append("item output ").append(String.join(", ", outNames));
        }
        items.detail = detail.toString();
        out.add(items);

        if (!xpOuts.isEmpty()) {
            Segment xp = new Segment(this, XP_MEDIUM, name, te);
            xp.device = true;
            xp.idle = disabled;
            List<String> xpNames = new ArrayList<>();
            for (int i = 0; i < 6; i++) {
                if (!hasOutputSide(xpOuts, i)) continue;
                xpNames.add(Wiring.SIDES[i]);
                int nx = te.xCoord + Wiring.STEP[i][0], ny = te.yCoord + Wiring.STEP[i][1], nz = te.zCoord + Wiring.STEP[i][2];
                if (ny < 0 || ny > 255 || !w.blockExists(nx, ny, nz)) continue;
                TileEntity nte = w.getTileEntity(nx, ny, nz);
                if (acceptsFluid(nte, i ^ 1)) {
                    xp.joined[i] = true;
                    xp.note[i] = "pushes Liquid XP";
                }
            }
            xp.detail = (disabled ? "vacuum disabled; " : "") + "XP output " + String.join(", ", xpNames);
            out.add(xp);
        }
    }

    @Override
    public String apart(Segment a, int side, Segment b) {
        if (a.handle instanceof TileEntity ta && b.handle instanceof TileEntity tb) {
            if (isVacuumHopper(ta) && !hasOutputSide(syncableSides(ta, fItemOutputs), side)) {
                return "vacuum hopper item output is not enabled on that side";
            }
            if (isVacuumHopper(tb)) {
                return "vacuum hoppers do not accept item input from hoppers";
            }
            if (ta instanceof TileEntityHopper && tb instanceof TileEntityHopper) {
                return "neither hopper points into or pulls from the other";
            }
        }
        return null;
    }

    @Override
    public boolean couldJoin(Segment s, TileEntity te, int side, TileEntity neighbour) {
        if (!isVacuumHopper(te)) return false;
        if (ITEM_MEDIUM.equals(s.medium)) {
            return !hasOutputSide(syncableSides(te, fItemOutputs), side) && acceptsItems(neighbour, side ^ 1);
        }
        if (XP_MEDIUM.equals(s.medium)) {
            return !hasOutputSide(syncableSides(te, fXpOutputs), side) && acceptsFluid(neighbour, side ^ 1);
        }
        return false;
    }
}
