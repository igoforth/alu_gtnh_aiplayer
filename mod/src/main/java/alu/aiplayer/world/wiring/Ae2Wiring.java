package alu.aiplayer.world.wiring;

import java.util.List;

import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraftforge.common.util.ForgeDirection;

import appeng.api.implementations.parts.IPartCable;
import appeng.api.networking.IGridConnection;
import appeng.api.networking.IGridHost;
import appeng.api.networking.IGridNode;
import appeng.api.parts.IPart;
import appeng.api.parts.IPartHost;
import appeng.api.parts.PartItemStack;
import appeng.api.util.AECableType;
import appeng.api.util.AEColor;
import cpw.mods.fml.common.Loader;

/**
 * Applied Energistics 2 cables. A cable joins what its grid node is connected to: the cable or device next to it,
 * and the parts (terminals, buses) on its own faces. Cables of two different colours stay apart.
 */
final class Ae2Wiring implements WiringReader {

    /** Null when the mod is not installed: nothing of it is touched then. */
    static WiringReader create() {
        return Loader.isModLoaded("appliedenergistics2") ? new Ae2Wiring() : null;
    }

    private static String nameOf(IPart part, String otherwise) {
        try {
            ItemStack s = part.getItemStack(PartItemStack.Pick);
            if (s != null) return s.getDisplayName();
        } catch (Throwable t) {
            // a part with no item form
        }
        return otherwise;
    }

    @Override
    public void read(TileEntity te, List<Segment> out) {
        if (!(te instanceof IPartHost)) return;
        IPartHost host = (IPartHost) te;
        IPart centre = host.getPart(ForgeDirection.UNKNOWN);
        if (!(centre instanceof IPartCable)) return;
        IPartCable cable = (IPartCable) centre;
        Segment s = new Segment(this, "ME cable", nameOf(centre, "ME cable"), cable);
        AEColor colour = cable.getCableColor();
        if (colour != null && colour != AEColor.Transparent) s.colour = colour.ordinal();
        IGridNode node = cable.getGridNode();
        if (node != null) {
            s.idle = !node.isActive();
            for (IGridConnection c : node.getConnections()) {
                if (!c.hasDirection()) continue;
                int side = c.getDirection(node)
                    .ordinal();
                if (side >= 0 && side < 6) s.joined[side] = true;
            }
        }
        for (int i = 0; i < 6; i++) {
            IPart part = host.getPart(ForgeDirection.getOrientation(i));
            // A part with no node of its own (a cable anchor) is not a device of the network.
            if (part == null || part.getGridNode() == null && part.getExternalFacingNode() == null) continue;
            s.part[i] = nameOf(part, "a part");
            s.joined[i] = false;
        }
        out.add(s);
    }

    @Override
    public boolean couldJoin(Segment s, TileEntity te, int side, TileEntity neighbour) {
        if (!(neighbour instanceof IGridHost)) return false;
        ForgeDirection towardsUs = ForgeDirection.getOrientation(side ^ 1);
        return ((IGridHost) neighbour).getCableConnectionType(towardsUs) != AECableType.NONE;
    }
}
