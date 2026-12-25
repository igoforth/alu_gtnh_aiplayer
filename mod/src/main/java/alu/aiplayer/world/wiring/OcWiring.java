package alu.aiplayer.world.wiring;

import java.util.List;

import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.world.World;
import net.minecraftforge.common.util.ForgeDirection;

import cpw.mods.fml.common.Loader;
import li.cil.oc.api.internal.Colored;
import li.cil.oc.api.network.Environment;
import li.cil.oc.api.network.Node;
import li.cil.oc.api.network.SidedEnvironment;

/**
 * OpenComputers cables. A cable is joined to a block next to it when their two nodes are neighbours in the
 * component network; a block shows a cable a different node, or none, on each of its faces. Dyed cables of two
 * different colours stay apart; an undyed one joins any.
 */
final class OcWiring implements WiringReader {

    private static final String CABLE = "li.cil.oc.common.tileentity.Cable";
    /** The colour of a cable nobody dyed, which joins a cable of any colour. */
    private static final int UNDYED = 0xABABAB;

    /** Null when the mod is not installed: nothing of it is touched then. */
    static WiringReader create() {
        return Loader.isModLoaded("OpenComputers") ? new OcWiring() : null;
    }

    /** The node a block shows on one of its faces, or null. */
    private static Node nodeOn(TileEntity te, int face) {
        if (te instanceof SidedEnvironment) return ((SidedEnvironment) te).sidedNode(ForgeDirection.getOrientation(face));
        return te instanceof Environment ? ((Environment) te).node() : null;
    }

    @Override
    public void read(TileEntity te, List<Segment> out) {
        if (!(te instanceof Environment) || !te.getClass()
            .getName()
            .equals(CABLE)) return;
        Node node = ((Environment) te).node();
        String name = "Cable";
        World w = te.getWorldObj();
        try {
            name = new ItemStack(te.getBlockType(), 1, te.getBlockMetadata()).getDisplayName();
        } catch (Throwable t) {
            // the plain name stands
        }
        Segment s = new Segment(this, "OpenComputers cable", name, node);
        if (te instanceof Colored) {
            int colour = ((Colored) te).getColor();
            if (colour != UNDYED) s.colour = colour;
        }
        if (node != null) for (int i = 0; i < 6; i++) {
            ForgeDirection d = ForgeDirection.getOrientation(i);
            int x = te.xCoord + d.offsetX, y = te.yCoord + d.offsetY, z = te.zCoord + d.offsetZ;
            if (y < 0 || y > 255 || !w.blockExists(x, y, z)) continue;
            Node other = nodeOn(w.getTileEntity(x, y, z), i ^ 1);
            s.joined[i] = other != null && node.isNeighborOf(other);
        }
        out.add(s);
    }

    @Override
    public boolean couldJoin(Segment s, TileEntity te, int side, TileEntity neighbour) {
        return nodeOn(neighbour, side ^ 1) != null;
    }
}
