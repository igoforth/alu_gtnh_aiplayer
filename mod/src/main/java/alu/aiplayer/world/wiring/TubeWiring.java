package alu.aiplayer.world.wiring;

import java.lang.reflect.Method;
import java.util.List;

import net.minecraft.tileentity.TileEntity;
import net.minecraft.world.World;
import net.minecraftforge.common.util.ForgeDirection;

/**
 * Thaumcraft essentia tubes. A tube has no joins of its own: each of its sides is open or closed (a wand closes
 * one), and it is joined wherever its open side meets an open side of a tube, jar or other essentia device.
 */
final class TubeWiring implements WiringReader {

    private final Class<?> tube, transport;
    private final Method open;

    TubeWiring() throws Exception {
        tube = Class.forName("thaumcraft.common.tiles.TileTube");
        transport = Class.forName("thaumcraft.api.aspects.IEssentiaTransport");
        open = transport.getMethod("isConnectable", ForgeDirection.class);
    }

    private boolean open(Object te, int side) throws Exception {
        return transport.isInstance(te) && (Boolean) open.invoke(te, ForgeDirection.getOrientation(side));
    }

    @Override
    public void read(TileEntity te, List<Segment> out) {
        if (!tube.isInstance(te)) return;
        try {
            Segment s = new Segment(this, "Thaumcraft essentia tube", Wiring.blockName(te), te);
            World w = te.getWorldObj();
            for (int i = 0; i < 6; i++) {
                ForgeDirection d = ForgeDirection.getOrientation(i);
                int x = te.xCoord + d.offsetX, y = te.yCoord + d.offsetY, z = te.zCoord + d.offsetZ;
                if (y < 0 || y > 255 || !w.blockExists(x, y, z)) continue;
                s.joined[i] = open(te, i) && open(w.getTileEntity(x, y, z), i ^ 1);
            }
            out.add(s);
        } catch (Throwable t) {
            // a tube that cannot be read
        }
    }

    @Override
    public String apart(Segment a, int side, Segment b) {
        try {
            boolean mine = open(a.handle, side), theirs = open(b.handle, side ^ 1);
            if (!mine && !theirs) return "both tubes have that side closed";
            if (!mine) return "a has that side closed";
            if (!theirs) return "b has that side closed";
        } catch (Throwable t) {
            // no reason known
        }
        return null;
    }
}
