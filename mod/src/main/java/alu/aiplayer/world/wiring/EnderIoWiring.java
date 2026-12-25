package alu.aiplayer.world.wiring;

import java.lang.reflect.Method;
import java.util.Collection;
import java.util.List;

import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraftforge.common.util.ForgeDirection;

/**
 * EnderIO conduits. One block is a bundle with at most one conduit of each kind (item, fluid, power, redstone, ME,
 * gas, OpenComputers), and each conduit keeps its own joins: to the same kind of conduit next to it, and to other
 * blocks, where the join also has a mode. A wrench takes a join between two conduits away.
 */
final class EnderIoWiring implements WiringReader {

    private final Class<?> bundle, conduit;
    private final Method conduits, toConduit, toBlock, mode, baseType, canJoinConduit, canJoinBlock, asItem;

    EnderIoWiring() throws Exception {
        Class<?> dir = ForgeDirection.class;
        bundle = Class.forName("crazypants.enderio.conduit.IConduitBundle");
        conduit = Class.forName("crazypants.enderio.conduit.IConduit");
        conduits = bundle.getMethod("getConduits");
        toConduit = conduit.getMethod("containsConduitConnection", dir);
        toBlock = conduit.getMethod("containsExternalConnection", dir);
        mode = conduit.getMethod("getConnectionMode", dir);
        baseType = conduit.getMethod("getBaseConduitType");
        canJoinConduit = conduit.getMethod("canConnectToConduit", dir, conduit);
        canJoinBlock = conduit.getMethod("canConnectToExternal", dir, boolean.class);
        asItem = conduit.getMethod("createItem");
    }

    private static String medium(Class<?> base) {
        switch (base.getSimpleName()) {
            case "IItemConduit":
                return "EnderIO item conduit";
            case "ILiquidConduit":
                return "EnderIO fluid conduit";
            case "IPowerConduit":
                return "EnderIO power conduit";
            case "IRedstoneConduit":
                return "EnderIO redstone conduit";
            case "IMEConduit":
                return "EnderIO ME conduit";
            case "IGasConduit":
                return "EnderIO gas conduit";
            case "IOCConduit":
                return "EnderIO OpenComputers conduit";
            default:
                return "EnderIO " + base.getSimpleName();
        }
    }

    @Override
    public void read(TileEntity te, List<Segment> out) {
        if (!bundle.isInstance(te)) return;
        Object[] held;
        try {
            held = ((Collection<?>) conduits.invoke(te)).toArray();
        } catch (Throwable t) {
            return;
        }
        for (Object c : held) {
            try {
                String medium = medium((Class<?>) baseType.invoke(c));
                String name = medium;
                Object stack = asItem.invoke(c);
                if (stack instanceof ItemStack) name = ((ItemStack) stack).getDisplayName();
                Segment s = new Segment(this, medium, name, c);
                for (int i = 0; i < 6; i++) {
                    ForgeDirection d = ForgeDirection.getOrientation(i);
                    boolean block = (Boolean) toBlock.invoke(c, d);
                    String set = String.valueOf(mode.invoke(c, d))
                        .toLowerCase();
                    // A side set to disabled keeps its place among the conduit's joins and carries nothing.
                    if (block && set.equals("disabled")) block = false;
                    s.joined[i] = block || (Boolean) toConduit.invoke(c, d);
                    if (block) s.note[i] = "mode " + set;
                }
                out.add(s);
            } catch (Throwable t) {
                // a conduit that cannot be read: the others in the bundle still are
            }
        }
    }

    @Override
    public String apart(Segment a, int side, Segment b) {
        try {
            boolean can = (Boolean) canJoinConduit.invoke(a.handle, ForgeDirection.getOrientation(side), b.handle);
            return can ? null : "these two do not join as they are: different tiers or contents, or a side set to disabled";
        } catch (Throwable t) {
            return null;
        }
    }

    @Override
    public boolean couldJoin(Segment s, TileEntity te, int side, TileEntity neighbour) {
        try {
            return (Boolean) canJoinBlock.invoke(s.handle, ForgeDirection.getOrientation(side), false);
        } catch (Throwable t) {
            return false;
        }
    }
}
