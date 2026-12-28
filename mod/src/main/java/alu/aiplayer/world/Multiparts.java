package alu.aiplayer.world;

import java.lang.reflect.Method;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.util.MovingObjectPosition;
import net.minecraft.util.Vec3;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;
import alu.aiplayer.util.OptionalMod;
import alu.aiplayer.util.Reflect;

/**
 * ForgeMultipart blocks ({@code ForgeMultipart:block}). One block cell holds any number of sub-block parts: ProjectRed
 * wires and logic gates, microblock covers, strips and posts, torches. Without looking inside its tile entity, the
 * block itself has only the placeholder name {@code tile.codechicken/multipart.name}.
 */
public final class Multiparts {

    private Multiparts() {}

    private static final String[] SIDES = { "down", "up", "north", "south", "west", "east" };

    private static Class<?> tileClass, partClass, slottedClass, gateClass, redwireClass;
    private static Method jPartList, getType, pickItem, getDrops, getSlotMask, gateToAbsolute, gateAbsoluteDir, rsLevel;

    private static final OptionalMod MULTIPART = new OptionalMod(
        "ForgeMultipart is installed but not in a form this mod knows; multiparts are not read", () -> {
            tileClass = Class.forName("codechicken.multipart.TileMultipart");
            partClass = Class.forName("codechicken.multipart.TMultiPart");
            jPartList = tileClass.getMethod("jPartList");
            getType = partClass.getMethod("getType");
            pickItem = partClass.getMethod("pickItem", MovingObjectPosition.class);
            getDrops = partClass.getMethod("getDrops");
            slottedClass = Reflect.or(null, () -> Class.forName("codechicken.multipart.TSlottedPart"));
            if (slottedClass != null) getSlotMask = Reflect.or(null, () -> slottedClass.getMethod("getSlotMask"));
            gateClass = Reflect.or(null, () -> Class.forName("mrtjp.projectred.integration.GatePart"));
            if (gateClass != null) {
                gateToAbsolute = Reflect.or(null, () -> gateClass.getMethod("toAbsolute", int.class));
                gateAbsoluteDir = Reflect.or(null, () -> gateClass.getMethod("absoluteDir", int.class));
            }
            redwireClass = Reflect.or(null, () -> Class.forName("mrtjp.projectred.transmission.TRedwireCommons"));
            if (redwireClass != null) rsLevel = Reflect.or(null, () -> redwireClass.getMethod("rsLevel"));
        });

    /** Whether {@code te} is a ForgeMultipart container tile entity. */
    public static boolean is(TileEntity te) {
        return te != null && MULTIPART.usable() && tileClass.isInstance(te);
    }

    /** The parts inside a {@code TileMultipart}; null when {@code te} is not one or holds none. */
    public static List<?> partsOf(TileEntity te) {
        if (!is(te)) return null;
        try {
            List<?> list = (List<?>) jPartList.invoke(te);
            return list == null || list.isEmpty() ? null : list;
        } catch (Throwable t) {
            return null;
        }
    }

    private static MovingObjectPosition dummyHit(TileEntity te) {
        int x = te != null ? te.xCoord : 0, y = te != null ? te.yCoord : 0, z = te != null ? te.zCoord : 0;
        return new MovingObjectPosition(x, y, z, 0, Vec3.createVectorHelper(x + 0.5, y + 0.5, z + 0.5));
    }

    /** The item stack a player gets when picking this part, or its first drop when pickItem gives nothing. */
    public static ItemStack stackOf(TileEntity te, Object part) {
        if (part == null || !MULTIPART.usable() || !partClass.isInstance(part)) return null;
        try {
            ItemStack picked = (ItemStack) pickItem.invoke(part, dummyHit(te));
            if (picked != null && picked.getItem() != null) return picked;
        } catch (Throwable ignored) {}
        try {
            Object drops = getDrops.invoke(part);
            if (drops instanceof Iterable<?>) {
                for (Object d : (Iterable<?>) drops) {
                    if (d instanceof ItemStack st && st.getItem() != null) return st;
                }
            }
        } catch (Throwable ignored) {}
        return null;
    }

    private static boolean usableName(String name) {
        return name != null && !name.isEmpty() && !name.endsWith(".name") && !name.equals("Unnamed");
    }

    /** Human-readable name of one multipart sub-part. */
    public static String partName(TileEntity te, Object part) {
        ItemStack stack = stackOf(te, part);
        if (stack != null) {
            String display = Names.displayName(stack);
            if (usableName(display)) return display;
        }
        return Reflect.or("multipart", () -> {
            String type = (String) getType.invoke(part);
            return type != null && !type.isEmpty() ? type : "multipart";
        });
    }

    /**
     * Short display name for the whole block cell, built from the distinct part names inside it (up to three, e.g.
     * {@code "State Cell"} or {@code "Red Alloy Wire, Stone Hollow Cover"}); null when {@code te} is not a multipart
     * block or holds no parts.
     */
    public static String name(TileEntity te) {
        List<?> list = partsOf(te);
        if (list == null) return null;
        Set<String> distinct = new LinkedHashSet<>();
        for (Object part : list) {
            String n = partName(te, part);
            if (n != null && !n.isEmpty()) distinct.add(n);
        }
        if (distinct.isEmpty()) return null;
        StringBuilder sb = new StringBuilder();
        int shown = 0;
        for (String n : distinct) {
            if (shown == 3) {
                sb.append(", …");
                break;
            }
            if (shown > 0) sb.append(", ");
            sb.append(n);
            shown++;
        }
        return sb.toString();
    }

    /** Which face ({@code down}..{@code east}) or {@code center} a part occupies, or null for edge/corner strips. */
    public static String partSide(Object part) {
        if (part == null) return null;
        if (Reflect.has(part, "side")) {
            Integer s = Reflect.or(null, () -> ((Number) Reflect.call(part, "side")).intValue());
            if (s != null && s >= 0 && s < 6) return SIDES[s];
        }
        if (slottedClass != null && getSlotMask != null && slottedClass.isInstance(part)) {
            Integer mask = Reflect.or(null, () -> ((Number) getSlotMask.invoke(part)).intValue());
            if (mask != null && mask != 0 && (mask & (mask - 1)) == 0) {
                int slot = Integer.numberOfTrailingZeros(mask);
                if (slot >= 0 && slot < 6) return SIDES[slot];
                if (slot == 6) return "center";
            }
        }
        return null;
    }

    /** The output/front compass direction of a ProjectRed logic gate, or null for any other part. */
    public static String gateFacing(Object part) {
        if (part == null || gateClass == null || gateToAbsolute == null || gateAbsoluteDir == null
            || !gateClass.isInstance(part)) return null;
        return Reflect.or(null, () -> {
            int rot = ((Number) gateToAbsolute.invoke(part, 0)).intValue();
            int dir = ((Number) gateAbsoluteDir.invoke(part, rot)).intValue();
            return dir >= 0 && dir < 6 ? SIDES[dir] : null;
        });
    }

    /** Redstone signal strength (0..15) of a ProjectRed redwire part, or null for any other part. */
    public static Integer redwireSignal(Object part) {
        if (part == null || redwireClass == null || rsLevel == null || !redwireClass.isInstance(part)) return null;
        return Reflect.or(null, () -> ((Number) rsLevel.invoke(part)).intValue());
    }

    /** Structured list of every part in a {@code TileMultipart} for {@code world.block}; null when absent. */
    public static JsonArray partsJson(TileEntity te) {
        List<?> list = partsOf(te);
        if (list == null) return null;
        JsonArray out = new JsonArray();
        for (Object part : list) {
            if (part == null) continue;
            JsonObject o = new JsonObject();
            String type = Reflect.or(null, () -> (String) getType.invoke(part));
            if (type != null && !type.isEmpty()) o.addProperty("type", type);
            ItemStack stack = stackOf(te, part);
            String name = partName(te, part);
            if (stack != null && stack.getItem() != null) {
                J.put(
                    o, "id", Names.itemId(stack.getItem()), "meta", Names.meta(stack),
                    "name", usableName(Names.displayName(stack)) ? Names.displayName(stack) : name);
            } else {
                o.addProperty("name", name);
            }
            String side = partSide(part);
            if (side != null) o.addProperty("side", side);
            String facing = gateFacing(part);
            if (facing != null) o.addProperty("facing", facing);
            Integer signal = redwireSignal(part);
            if (signal != null) o.addProperty("signal", signal);
            out.add(o);
        }
        return out.size() > 0 ? out : null;
    }
}
