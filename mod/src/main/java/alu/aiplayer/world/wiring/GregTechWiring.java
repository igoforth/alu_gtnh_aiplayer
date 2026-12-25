package alu.aiplayer.world.wiring;

import java.lang.reflect.Method;
import java.util.List;

import net.minecraft.tileentity.TileEntity;
import net.minecraftforge.common.util.ForgeDirection;

import alu.aiplayer.act.Machines;

/**
 * GregTech cables, fluid pipes, item pipes and the other pipes built the same way (TecTech's laser and data pipes).
 * Each keeps a join per side, which a wrench, wire cutter or soldering iron toggles; frames keep none.
 */
final class GregTechWiring implements WiringReader {

    private final Class<?> pipe, cable, fluid, item, frame, coloured;
    private final Method connected, canConnect, inputDisabled, colour;

    GregTechWiring() throws Exception {
        Class<?> dir = ForgeDirection.class;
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
    }

    @Override
    public void read(TileEntity te, List<Segment> out) {
        Object m = Machines.meta(te);
        if (m == null || !pipe.isInstance(m) || frame.isInstance(m)) return;
        String medium;
        if (cable.isInstance(m)) medium = "GregTech cable";
        else if (fluid.isInstance(m)) medium = "GregTech fluid pipe";
        else if (item.isInstance(m)) medium = "GregTech item pipe";
        else medium = "GregTech " + m.getClass()
            .getSimpleName();
        String name = Machines.name(te);
        Segment s = new Segment(this, medium, name != null ? name : medium, m);
        try {
            for (int i = 0; i < 6; i++) {
                ForgeDirection d = ForgeDirection.getOrientation(i);
                s.joined[i] = (Boolean) connected.invoke(m, d);
                if (s.joined[i] && fluid.isInstance(m) && (Boolean) inputDisabled.invoke(m, d))
                    s.note[i] = "input disabled: nothing enters the pipe from this side";
            }
            if (coloured.isInstance(te)) s.colour = ((Number) colour.invoke(te)).intValue();
        } catch (Throwable t) {
            return;
        }
        out.add(s);
    }

    @Override
    public boolean keepsJoins() {
        return true;
    }

    @Override
    public boolean couldJoin(Segment s, TileEntity te, int side, TileEntity neighbour) {
        try {
            return (Boolean) canConnect.invoke(s.handle, ForgeDirection.getOrientation(side), neighbour);
        } catch (Throwable t) {
            return false;
        }
    }
}
