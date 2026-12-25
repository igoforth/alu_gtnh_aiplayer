package alu.aiplayer.act;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;

import net.minecraft.block.Block;
import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;

import com.github.bsideup.jabel.Desugar;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.util.OptionalMod;
import alu.aiplayer.util.Reflect;

/**
 * Storage Drawers, used the way a player uses them: punch a drawer's front to take from it, right-click the front
 * with an item in hand to put it in. A drawer has no screen and holds far more than its hopper-facing slots show,
 * so the generic container handling neither reads nor empties it properly.
 * <p>
 * The mod is reached by reflection and is optional; without it nothing here ever matches. Taking calls the very
 * method the server runs when a client reports a punch on a drawer, so the mod's own checks (reach, which face,
 * locks, protection events) all apply.
 */
public final class Drawers {

    private Drawers() {}

    @Desugar
    public record Slot(
        int index,
        /** One item of the kind stored; null when the drawer is empty and unassigned. */
        ItemStack prototype, int count, int room) {

        public boolean holds() {
            return prototype != null && count > 0;
        }
    }

    private static final String PKG = "com.jaquadro.minecraft.storagedrawers.";
    private static Class<?> tileClass, drawerClass;
    private static Method drawer, enabled, canStore, clicked, slotAt;

    private static final OptionalMod MOD = new OptionalMod(
        "Storage Drawers is installed but not in a form this mod knows; drawers are handled as plain containers", () -> {
            Class<?> group = Reflect.type(PKG + "api.storage.IDrawerGroup", "getDrawerCount()");
            drawerClass = Reflect.type(
                PKG + "api.storage.IDrawer", "getStoredItemPrototype()", "getStoredItemCount()", "getRemainingCapacity()");
            Class<?> handler = Class.forName(PKG + "block.IExtendedBlockClickHandler");
            Class<?> block = Class.forName(PKG + "block.BlockDrawers");
            drawer = group.getMethod("getDrawer", int.class);
            enabled = group.getMethod("isDrawerEnabled", int.class);
            canStore = drawerClass.getMethod("canItemBeStored", ItemStack.class);
            clicked = handler.getMethod(
                "onBlockClicked", EntityPlayer.class, int.class, float.class, float.class, float.class, boolean.class, boolean.class);
            slotAt = block.getMethod("getDrawerSlot", int.class, int.class, float.class, float.class, float.class);
            tileClass = Reflect
                .type(PKG + "block.tile.TileEntityDrawers", "getDrawerCount()", "getDirection()", "getRotation()", "isSealed()");
        });

    public static boolean is(TileEntity te) {
        return te != null && MOD.usable() && tileClass.isInstance(te);
    }

    /** The block that ties a wall of drawers into one store. It holds nothing itself. */
    public static boolean isController(TileEntity te) {
        return te != null && te.getClass().getName().equals(PKG + "block.tile.TileEntityController");
    }

    /**
     * A controller slave: a block that opens the drawers of the controller it is joined to, as the controller does.
     * It holds nothing itself either.
     */
    public static boolean isSlave(TileEntity te) {
        return te != null && te.getClass().getName().equals(PKG + "block.tile.TileEntitySlave");
    }

    /** The controller a slave is joined to; null when it is joined to none or that cannot be told. */
    public static TileEntity controllerOfSlave(TileEntity slave) {
        if (!isSlave(slave)) return null;
        return Reflect.or(null, () -> Reflect.call(slave, "getController") instanceof TileEntity c ? c : null);
    }

    private static int coordinate(Object coord, String axis) throws Exception {
        // The class is not public, so its public getters have to be opened up before they can be called.
        Method m = coord.getClass().getDeclaredMethod(axis);
        m.setAccessible(true);
        return (Integer) m.invoke(coord);
    }

    /** Where the drawer blocks a controller manages are; empty when it cannot be told. */
    public static List<int[]> managed(TileEntity controller) {
        List<int[]> out = new ArrayList<>();
        try {
            // After a restart the controller has not looked around yet; it does on its next block update.
            // This is that same look, asked for now.
            if (Reflect.<Map<?, ?>>field(controller, "storage").isEmpty()) Reflect.call(controller, "updateCache");
            for (Object coord : new ArrayList<Object>(Reflect.<Map<?, ?>>field(controller, "storage").keySet())) {
                int x = coordinate(coord, "x"), y = coordinate(coord, "y"), z = coordinate(coord, "z");
                if (is(controller.getWorldObj().getTileEntity(x, y, z))) out.add(new int[] { x, y, z });
            }
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Cannot read a drawer controller", t);
        }
        Collections.sort(out, (a, b) -> a[1] != b[1] ? b[1] - a[1] : a[0] != b[0] ? a[0] - b[0] : a[2] - b[2]);
        return out;
    }

    /** The face the drawer fronts are on (0 down .. 5 east), or -1 if it cannot be told. */
    public static int front(TileEntity te) {
        return is(te) ? Reflect.or(-1, () -> Reflect.call(tileClass, te, "getDirection")) : -1;
    }

    /** Sealed drawers have been taped shut for moving and give nothing. */
    public static boolean isSealed(TileEntity te) {
        return is(te) && Reflect.or(false, () -> Reflect.call(tileClass, te, "isSealed"));
    }

    /** The drawers of one block with what they really hold. */
    public static List<Slot> slots(TileEntity te) {
        List<Slot> out = new ArrayList<>();
        try {
            int n = Reflect.call(tileClass, te, "getDrawerCount");
            for (int i = 0; i < n; i++) {
                if (!(Boolean) enabled.invoke(te, i)) continue;
                Object d = drawer.invoke(te, i);
                if (d == null) continue;
                ItemStack proto = Reflect.call(drawerClass, d, "getStoredItemPrototype");
                int count = proto == null ? 0 : (Integer) Reflect.call(drawerClass, d, "getStoredItemCount");
                int room = proto == null ? Integer.MAX_VALUE : (Integer) Reflect.call(drawerClass, d, "getRemainingCapacity");
                out.add(new Slot(i, proto, count, room));
            }
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Cannot read a drawer", t);
        }
        return out;
    }

    /** Whether a drawer would take this item: it stores that kind already, or it is free to be assigned. */
    public static boolean accepts(TileEntity te, int index, ItemStack stack) {
        return Reflect.or(false, () -> {
            Object d = drawer.invoke(te, index);
            return d != null && (Boolean) canStore.invoke(d, stack);
        });
    }

    /** Whether the player's eyes are on the side of the block the fronts face. */
    public static boolean inFront(EntityPlayerMP p, int x, int y, int z, int side) {
        double ey = p.posY + Reach.EYE_HEIGHT;
        return switch (side) {
            case 0 -> ey < y;
            case 1 -> ey > y + 1;
            case 2 -> p.posZ < z;
            case 3 -> p.posZ > z + 1;
            case 4 -> p.posX < x;
            case 5 -> p.posX > x + 1;
            default -> false;
        };
    }

    private static final float[] SPOTS = { 0.25F, 0.75F, 0.5F };

    /** A point on the front face, as offsets within the block, that belongs to the given drawer; null if none. */
    public static float[] hit(TileEntity te, int index) {
        int side = front(te);
        if (side < 0) return null;
        Block block = te.getBlockType();
        try {
            int rot = Reflect.call(tileClass, te, "getRotation");
            for (float u : SPOTS) {
                for (float v : SPOTS) {
                    float[] h = onFace(side, u, v);
                    if ((Integer) slotAt.invoke(block, side, rot, h[0], h[1], h[2]) == index) return h;
                }
            }
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Cannot work out where on a drawer block its drawers are", t);
        }
        return null;
    }

    private static float[] onFace(int side, float u, float v) {
        return switch (side) {
            case 0 -> new float[] { u, 0.0F, v };
            case 1 -> new float[] { u, 1.0F, v };
            case 2 -> new float[] { u, v, 0.0F };
            case 3 -> new float[] { u, v, 1.0F };
            case 4 -> new float[] { 0.0F, v, u };
            default -> new float[] { 1.0F, v, u };
        };
    }

    /**
     * Punches a drawer: what the server does when a player left-clicks its front. A whole stack comes out, or a
     * single item, into the player's inventory (onto the ground if that is full).
     */
    public static void punch(TileEntity te, EntityPlayerMP p, float[] hit, boolean wholeStack) {
        try {
            // The client sends along whether its "invert shift" option is on; with it, a plain click takes a stack.
            clicked.invoke(te, p, front(te), hit[0], hit[1], hit[2], wholeStack, false);
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Punching a drawer failed", t);
        }
    }
}
