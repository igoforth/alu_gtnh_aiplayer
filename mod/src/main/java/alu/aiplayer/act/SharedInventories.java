package alu.aiplayer.act;

import java.util.Collection;
import java.util.Map;

import net.minecraft.tileentity.TileEntity;

import alu.aiplayer.util.OptionalMod;
import alu.aiplayer.util.Reflect;

/**
 * Blocks whose slots are not their own, so that counted once per block what they hold would be counted once for
 * every such block:
 * <ul>
 * <li>EnderStorage ender chests: all of one owner and colours open one inventory.</li>
 * <li>JABBA barrels with the ender upgrade, linked with a tuning fork: they share one store.</li>
 * </ul>
 * Reached by reflection: either mod may be absent.
 */
public final class SharedInventories {

    private SharedInventories() {}

    private static Class<?> enderChest;

    private static final OptionalMod ENDER_STORAGE = new OptionalMod("EnderStorage is present but not in a form this mod knows", () -> {
        Reflect.type("codechicken.enderstorage.common.TileFrequencyOwner", "freq", "owner");
        enderChest = Class.forName("codechicken.enderstorage.storage.item.TileEnderChest");
    });

    private static Class<?> barrel;
    private static Object bspace;

    private static final OptionalMod JABBA = new OptionalMod(
        "JABBA is present but its barrel links are not in a form this mod knows", () -> {
            Class<?> c = Reflect.type("mcp.mobius.betterbarrels.common.blocks.TileEntityBarrel", "id");
            bspace = Class.forName("mcp.mobius.betterbarrels.bspace.BSpaceStorageHandler").getMethod("instance").invoke(null);
            Reflect.field(bspace, "links");
            barrel = c;
        });

    /** The same text for every block that opens the same inventory, null for a block whose slots are its own. */
    public static String key(TileEntity te) {
        if (te == null) return null;
        return Reflect.or(null, () -> {
            if (ENDER_STORAGE.usable() && enderChest.isInstance(te)) return "ender:" + Reflect.field(te, "owner") + "/" + Reflect.field(te, "freq");
            return JABBA.usable() && barrel.isInstance(te) ? barrelKey(Reflect.field(te, "id")) : null;
        });
    }

    /**
     * Linked barrels by the lowest id among them; null for a barrel linked to none. JABBA keeps, for each barrel
     * id, the ids of the barrels linked to it.
     */
    private static String barrelKey(int id) throws Exception {
        Map<?, ?> all = Reflect.field(bspace, "links");
        if (all == null || !(all.get(id) instanceof Collection<?> linked) || linked.isEmpty()) return null;
        int lowest = id;
        for (Object o : linked) if (o instanceof Integer other && other < lowest) lowest = other;
        return "jabba:" + lowest;
    }
}
