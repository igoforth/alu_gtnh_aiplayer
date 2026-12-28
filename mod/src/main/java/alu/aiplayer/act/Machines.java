package alu.aiplayer.act;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.inventory.IInventory;
import net.minecraft.inventory.Slot;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.util.IChatComponent;
import net.minecraft.util.StatCollector;
import net.minecraft.world.World;
import net.minecraftforge.common.util.ForgeDirection;
import net.minecraftforge.fluids.FluidStack;
import net.minecraftforge.fluids.FluidTankInfo;
import net.minecraftforge.fluids.IFluidHandler;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.craft.RecipeBook;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;
import alu.aiplayer.util.OptionalMod;
import alu.aiplayer.util.Reflect;
import alu.aiplayer.util.Tally;
import alu.aiplayer.world.WorldQueries;

/**
 * GregTech machines as a player sees them from outside: what kind each is, what recipes it runs, whether it has
 * power and whether it is busy. Read by reflection; without GregTech nothing here matches.
 */
public final class Machines {

    private Machines() {}

    private static final String IMPL = "gregtech.api.metatileentity.implementations.";
    private static Class<?> baseClass, metaClass, basicClass, pipeClass;
    private static Method stackForm;

    private static final OptionalMod GREGTECH = new OptionalMod(
        "GregTech is installed but not in a form this mod knows; machines go unrecognised", () -> {
            baseClass = Reflect.type(
                "gregtech.api.interfaces.tileentity.IGregTechTileEntity", "getMetaTileEntity()", "getProgress()", "getMaxProgress()",
                "isActive()", "isAllowedToWork()", "getStoredEU()", "getInputVoltage()");
            metaClass = Reflect.type("gregtech.api.interfaces.metatileentity.IMetaTileEntity", "getLocalName()");
            basicClass = Reflect.type(
                IMPL + "MTEBasicMachine", "getRecipeMap()", "getInputSlot()", "getOutputSlot()", "mTier", "mInputSlotCount",
                "mOutputItems");
            pipeClass = Reflect.or(null, () -> Class.forName("gregtech.api.metatileentity.MetaPipeEntity"));
            stackForm = Reflect.method(metaClass, "getStackForm", long.class);
            Reflect.type("gregtech.api.recipe.RecipeMap", "unlocalizedName");
        });

    /** The GregTech block inside the tile (machine, pipe, cable), or null when it is not one. */
    public static Object meta(TileEntity te) {
        if (te == null || !GREGTECH.usable() || !baseClass.isInstance(te)) return null;
        return Reflect.or(null, () -> Reflect.call(baseClass, te, "getMetaTileEntity"));
    }

    /** What the block itself, not the machine inside it, answers. */
    private static <T> T base(TileEntity te, String method) throws ReflectiveOperationException {
        return Reflect.call(baseClass, te, method);
    }

    // ---- covers ---------------------------------------------------------------------------------------------------

    public static final String[] SIDES = { "down", "up", "north", "south", "west", "east" };

    /**
     * How a GregTech block just placed turned out, where that is kept outside its meta: the side a machine's front
     * is on ({@code front}), the sides a pipe or cable is connected on ({@code connections}). Null for any other
     * block, and when neither can be read.
     */
    public static JsonObject placedAs(TileEntity te) {
        Object m = meta(te);
        if (m == null) return null;
        JsonObject o = new JsonObject();
        try {
            byte mask = m.getClass()
                .getField("mConnections")
                .getByte(m);
            JsonArray sides = new JsonArray();
            for (int i = 0; i < 6; i++) if ((mask & (1 << i)) != 0) sides.add(J.prim(SIDES[i]));
            o.add("connections", sides);
            return o;
        } catch (Throwable notPipe) {
            // a machine: it has a front and no connections of this kind
        }
        try {
            Object front = te.getClass()
                .getMethod("getFrontFacing")
                .invoke(te);
            int side = front instanceof Enum ? ((Enum<?>) front).ordinal() : -1;
            if (side < 0 || side > 5) return null;
            o.addProperty("front", SIDES[side]);
            return o;
        } catch (Throwable t) {
            return null;
        }
    }

    private static Class<?> coverable;
    private static Method hasCover, coverItem, coverAt;

    private static final OptionalMod COVERS = new OptionalMod(null, () -> {
        Class<?> c = Class.forName("gregtech.api.interfaces.tileentity.ICoverable");
        hasCover = c.getMethod("hasCoverAtSide", ForgeDirection.class);
        coverItem = c.getMethod("getCoverItemAtSide", ForgeDirection.class);
        coverAt = c.getMethod("getCoverAtSide", ForgeDirection.class);
        coverable = c;
    });

    private static boolean takesCovers(TileEntity te) {
        return te != null && COVERS.usable() && coverable.isInstance(te);
    }

    /** Faces that can open this machine without operating a cover. -1: no cover routing needed. */
    public static int machineAccessFaces(TileEntity te) {
        if (!(te instanceof IInventory) || !takesCovers(te)) return -1;
        int faces = 0;
        boolean covered = false;
        for (int side = 0; side < 6; side++) {
            Object dir = ForgeDirection.getOrientation(side);
            try {
                if (!(Boolean) hasCover.invoke(te, dir)) {
                    faces |= 1 << side;
                    continue;
                }
                covered = true;
                // GT calls onCoverRightClick BEFORE isGUIClickable: even asking the cover by clicking it may
                // clear a filter. Only pass through a cover that inherits GT's no-op and permits GUI clicks.
                Object c = coverAt.invoke(te, dir);
                if (c != null && c.getClass().getMethod("onCoverRightClick", EntityPlayer.class,
                    float.class, float.class, float.class).getDeclaringClass().getName().equals("gregtech.common.covers.Cover")
                    && Boolean.TRUE.equals(Reflect.call(c, "isGUIClickable"))) faces |= 1 << side;
            } catch (ReflectiveOperationException e) {
                covered = true; // could not establish that a default click on this face is harmless
            }
        }
        return covered ? faces : -1;
    }

    /** A cover on one face of a machine: the item it is, and what it holds if it is one that holds things. */
    public static final class Cover {

        public int side;
        public ItemStack item;
        /** Whether sneaking and right-clicking that face opens a screen of its own. */
        public boolean screen;
        /** Null when the cover holds nothing; the stacks otherwise (null entries for empty slots). */
        public ItemStack[] holds;
    }

    /** The covers on a block's faces; empty for anything that takes no covers. */
    public static List<Cover> covers(TileEntity te) {
        List<Cover> out = new ArrayList<>();
        if (!takesCovers(te)) return out;
        for (int side = 0; side < 6; side++) {
            try {
                Object dir = ForgeDirection.getOrientation(side);
                if (!(Boolean) hasCover.invoke(te, dir)) continue;
                Cover c = new Cover();
                c.side = side;
                c.item = (ItemStack) coverItem.invoke(te, dir);
                Object cover = coverAt.invoke(te, dir);
                if (cover != null) {
                    c.screen = Reflect.or(false, () -> Reflect.call(cover, "hasCoverGUI"));
                    // A cover that keeps items says so with getItems(): an item handler of some slots. Most hold nothing.
                    try {
                        Object handler = Reflect.call(cover, "getItems");
                        if (handler != null) {
                            int n = Reflect.call(handler, "getSlots");
                            Method get = Reflect.method(handler.getClass(), "getStackInSlot", int.class);
                            c.holds = new ItemStack[Math.max(0, Math.min(n, 512))];
                            for (int i = 0; i < c.holds.length; i++) c.holds[i] = (ItemStack) get.invoke(handler, i);
                        }
                    } catch (Throwable ignored) {}
                }
                if (c.item != null) out.add(c);
            } catch (Throwable ignored) {}
        }
        return out;
    }

    /**
     * The faces of a block that take what a pipe brings, as a mask of sides. A single-block processing machine takes
     * input on every face but its front; its output face is left out too, since what is joined there carries its
     * products off. Any face carrying a cover set to export only with input blocked is left out too, so a pipe
     * behind such a cover is not mistaken for an input feed. Anything else: every face.
     */
    public static int inputFaces(TileEntity te) {
        int faces = 0x3F;
        Object m = meta(te);
        if (m != null && basicClass.isInstance(m)) {
            try {
                Object output = Reflect.call(te, "getFrontFacing"), front = Reflect.field(m, "mMainFacing");
                if (output instanceof Enum<?> e && e.ordinal() < 6) faces &= ~(1 << e.ordinal());
                if (front instanceof Enum<?> e && e.ordinal() < 6) faces &= ~(1 << e.ordinal());
            } catch (Throwable t) {
                // Not known which face is which: every face counts.
            }
        }
        if (takesCovers(te)) {
            for (int side = 0; side < 6; side++) {
                if ((faces & (1 << side)) == 0) continue;
                try {
                    Object dir = ForgeDirection.getOrientation(side);
                    if (!(Boolean) hasCover.invoke(te, dir)) continue;
                    Object cover = coverAt.invoke(te, dir);
                    if (cover != null && blocksInput(cover)) faces &= ~(1 << side);
                } catch (Throwable ignored) {}
            }
        }
        return faces;
    }

    /** Whether a cover moves items or fluids and is set to export only without letting input through. */
    private static boolean blocksInput(Object cover) {
        boolean mover = false;
        for (Class<?> c = cover.getClass(); c != null && c != Object.class; c = c.getSuperclass()) {
            String n = c.getSimpleName();
            if (n.equals("CoverIOBase") || n.equals("CoverArm") || n.contains("Regulator")) {
                mover = true;
                break;
            }
        }
        return mover && lettingIn(cover) == null;
    }

    /**
     * The covers on a block's faces that move things through it and are set so that things can come in: a conveyor,
     * a pump, a robot arm, a fluid regulator. Each {face, id, meta, name, setting}: the setting in the cover's own
     * terms ("import", "export, allow input"). One whose setting cannot be read counts, and says so.
     */
    public static JsonArray feedingCovers(TileEntity te) {
        JsonArray out = new JsonArray();
        if (!takesCovers(te)) return out;
        for (int side = 0; side < 6; side++) {
            try {
                Object dir = ForgeDirection.getOrientation(side);
                if (!(Boolean) hasCover.invoke(te, dir)) continue;
                Object cover = coverAt.invoke(te, dir);
                ItemStack item = (ItemStack) coverItem.invoke(te, dir);
                String setting = cover == null ? null : lettingIn(cover);
                if (setting == null || item == null) continue;
                out.add(J.obj(
                    "face", SIDES[side], "id", Names.itemId(item.getItem()), "meta", item.getItemDamage(),
                    "name", Names.displayName(item), "setting", setting));
            } catch (Throwable ignored) {}
        }
        return out;
    }

    /** How a cover that moves things is set, when that lets things in; null for any other cover or setting. */
    private static String lettingIn(Object cover) {
        boolean io = false;
        String kind = null;
        for (Class<?> c = cover.getClass(); c != null && c != Object.class; c = c.getSuperclass()) {
            String n = c.getSimpleName();
            if (n.equals("CoverIOBase")) io = true;
            else if (kind == null && (n.equals("CoverArm") || n.contains("Regulator"))) kind = n;
        }
        if (io) {
            try {
                // A conveyor or pump: which way it moves things, and whether the other way is allowed through.
                String mode = String.valueOf(Reflect.<Object>call(cover, "getIOMode")).toLowerCase();
                boolean allow = "ALLOW".equals(String.valueOf(Reflect.<Object>call(cover, "getBlockMode")));
                boolean in = mode.equals("import");
                if (!in && !allow) return null;
                return mode + (allow ? in ? ", allow output" : ", allow input" : "");
            } catch (Throwable t) {
                return "not read";
            }
        }
        if (kind == null) return null;
        try {
            if (kind.equals("CoverArm")) {
                // A robot arm lets items in whichever way it moves them.
                return (Boolean) Reflect.call(cover, "isExport") ? "export, lets items in" : "import";
            }
            Method lets = cover.getClass().getMethod("letsFluidIn", net.minecraftforge.fluids.Fluid.class);
            return (Boolean) lets.invoke(cover, new Object[] { null }) ? "lets fluid in" : null;
        } catch (Throwable t) {
            return "not read";
        }
    }

    /**
     * What a block says about itself to a scanner: the lines a player reads off a portable scanner held to it.
     * Machines that give such information write them themselves, so nothing is known here about any kind.
     */
    public static JsonArray says(TileEntity te) {
        JsonArray out = new JsonArray();
        if (te == null) return out;
        try {
            Class<?> info = Class.forName("gregtech.api.interfaces.tileentity.IGregTechDeviceInformation");
            if (!info.isInstance(te) || !(Boolean) Reflect.call(info, te, "isGivingInformation")) return out;
            String[] lines = Reflect.call(info, te, "getInfoData");
            if (lines == null) return out;
            Method toComponent = Reflect.or(null, () -> Reflect.method(info, "toComponent", String.class));
            for (String line : lines) {
                if (line == null) continue;
                String text = line;
                // Lines may carry a translation key in place of text; the game turns it into words.
                if (toComponent != null) {
                    try {
                        Object c = toComponent.invoke(null, line);
                        if (c instanceof IChatComponent said) text = said.getUnformattedText();
                    } catch (Throwable ignored) {}
                }
                // (The game's own stripping of colour codes exists on the client only.)
                String plain = plain(text);
                if (!plain.isEmpty() && out.size() < 60) out.add(J.prim(plain));
            }
        } catch (Throwable ignored) {}
        return out;
    }

    private static String plain(String text) {
        return text.replaceAll("\u00a7.", "").trim();
    }

    /** What a block's tanks hold, for anything that handles fluids: [{fluid, name, amount, capacity}]. */
    public static JsonArray tanks(TileEntity te) {
        JsonArray out = new JsonArray();
        if (!(te instanceof IFluidHandler handler)) return out;
        Set<String> seen = new HashSet<>();
        try {
            // A machine may answer differently for each face; asked from every side, each tank is listed once.
            for (int side = 6; side >= 0; side--) {
                FluidTankInfo[] info = handler.getTankInfo(ForgeDirection.getOrientation(side));
                if (info == null) continue;
                for (int i = 0; i < info.length; i++) {
                    FluidTankInfo t = info[i];
                    if (t == null) continue;
                    FluidStack f = t.fluid;
                    String key = i + "|" + (f == null ? "" : f.getFluid().getName() + "|" + f.amount) + "|" + t.capacity;
                    if (!seen.add(key)) continue;
                    out.add(tank(f, t.capacity));
                }
            }
        } catch (Throwable ignored) {}
        return out;
    }

    /** One tank as {fluid, name, amount, capacity}; an empty one has only amount 0 and its capacity. */
    public static JsonObject tank(FluidStack f, int capacity) {
        JsonObject o = new JsonObject();
        if (f == null || f.getFluid() == null || f.amount <= 0) return J.put(o, "amount", 0, "capacity", capacity);
        return J.put(o, "fluid", f.getFluid().getName(), "name", f.getLocalizedName(), "amount", f.amount, "capacity", capacity);
    }

    /** Whether the block is a GregTech machine, pipe, cable or the like. */
    public static boolean isGregTech(TileEntity te) {
        return meta(te) != null;
    }

    /** Whether the block is a GregTech pipe, cable or frame rather than a machine or container. */
    public static boolean isPipe(TileEntity te) {
        Object m = meta(te);
        return m != null && pipeClass != null && pipeClass.isInstance(m);
    }

    /** Whether it is one of the single-block processing machines: a few input slots, a few output slots. */
    public static boolean isProcessor(TileEntity te) {
        Object m = meta(te);
        return m != null && basicClass.isInstance(m);
    }

    /** The name a player reads on the machine, or null if this is not a GregTech block. */
    public static String name(TileEntity te) {
        Object m = meta(te);
        if (m == null) return null;
        // The item's name is the one players know; pipes and cables have no other.
        ItemStack item = item(te);
        if (item != null) {
            try {
                String shown = item.getDisplayName();
                if (shown != null && !shown.isEmpty() && !shown.endsWith(".name")) return shown;
            } catch (Throwable ignored) {}
        }
        return Reflect.or(null, () -> Reflect.call(metaClass, m, "getLocalName"));
    }

    /** The block as an item, which is how recipe pages and inventories name it; null if this is not GregTech. */
    public static ItemStack item(TileEntity te) {
        Object m = meta(te);
        return m == null ? null : Reflect.or(null, () -> (ItemStack) stackForm.invoke(m, 1L));
    }

    /** "item pipe" or "fluid pipe" for GregTech pipes, null for everything else (cables included). */
    public static String pipeKind(TileEntity te) {
        Object m = meta(te);
        if (m == null) return null;
        String c = m.getClass().getSimpleName();
        if (c.contains("ItemPipe")) return "item pipe";
        if (c.contains("Fluid") && c.contains("Pipe")) return "fluid pipe";
        return null;
    }

    /** For a processing machine, the inventory slots that take input: {first, count}; null otherwise. */
    public static int[] inputSlots(TileEntity te) {
        return slotRange(te, true);
    }

    /** For a processing machine, the inventory slots its products appear in: {first, count}; null otherwise. */
    public static int[] outputSlots(TileEntity te) {
        return slotRange(te, false);
    }

    private static int[] slotRange(TileEntity te, boolean input) {
        Object m = meta(te);
        if (m == null) return null;
        int[] port = portSlots(te, m, input);
        if (port != null || !basicClass.isInstance(m)) return port;
        return Reflect.or(null, () -> input
            ? new int[] { Reflect.call(basicClass, m, "getInputSlot"), Reflect.field(m, "mInputSlotCount") }
            : new int[] { Reflect.call(basicClass, m, "getOutputSlot"), Reflect.<Object[]>field(m, "mOutputItems").length });
    }

    /**
     * What a slot of a GregTech machine or bus is for, by its index in the machine's inventory: "input" (where a
     * recipe's ingredients go), "output" (where products appear), "special" (the one extra slot some machines read,
     * such as a mold or a data stick), "circuit" (the programmed-circuit setting), "battery" (a battery that powers
     * the machine, or that it charges); null when it is none of these.
     */
    public static String slotRole(TileEntity te, int index) {
        Object m = meta(te);
        if (m == null) return null;
        int[] in = inputSlots(te), out = outputSlots(te);
        boolean bus = in != null && out != null && in[0] == out[0] && in[1] == out[1];
        if (bus && within(in, index)) return portKind(te) != null && portKind(te).startsWith("output") ? "output" : "input";
        if (!bus && within(in, index)) return "input";
        if (!bus && within(out, index)) return "output";
        try {
            if (basicClass.isInstance(m)) {
                if (index == (Integer) Reflect.call(m, "getSpecialSlotIndex")) return "special";
                if (index == (Integer) Reflect.call(m, "getCircuitSlot")) return "circuit";
                if (index == (Integer) Reflect.call(m, "rechargerSlotStartIndex")) return "battery";
            }
        } catch (Throwable ignored) {}
        return null;
    }

    private static boolean within(int[] range, int index) {
        return range != null && index >= range[0] && index < range[0] + range[1];
    }

    /**
     * Whether a slot of an open screen is one of the machine's own: its item handler is the machine's inventory.
     * A cover's slots, shown on the same screen, belong to the cover.
     */
    public static boolean ownSlot(TileEntity te, Slot slot) {
        Object m = meta(te);
        if (m == null) return false;
        try {
            Object own = Reflect.call(m, "getInventoryHandler"), handler = Reflect.call(slot, "getItemHandler");
            return own != null && handler == own;
        } catch (Throwable t) {
            // A screen not built from item handlers: its slots are the block's inventory, as for a plain chest.
            return slot.inventory == te;
        }
    }

    /**
     * What a GregTech machine set out to make when it started the recipe it is running: the products it will put
     * out (single-block machines and multiblocks keep them from the start). Empty when it is idle or cannot be read.
     */
    public static JsonArray making(TileEntity te) {
        JsonArray out = new JsonArray();
        Object m = meta(te);
        if (m == null) return out;
        try {
            Object[] items = Reflect.field(m, "mOutputItems");
            if (items == null) return out;
            for (Object o : items) {
                if (!(o instanceof ItemStack s)) continue;
                if (s.getItem() == null || s.stackSize <= 0) continue;
                out.add(Names.describe(s));
            }
        } catch (Throwable ignored) {}
        return out;
    }

    /** Pending products of the running recipe, not the liquid already stored in the machine's tanks. */
    public static FluidStack[] recipeFluids(TileEntity te) {
        Object m = meta(te);
        if (m != null) try {
            if (basicClass.isInstance(m)) {
                FluidStack f = Reflect.field(m, "mOutputFluid");
                if (f != null) return new FluidStack[] { f };
            } else {
                return Reflect.field(m, "mOutputFluids");
            }
        } catch (ReflectiveOperationException ignored) {}
        return null;
    }

    public static boolean isActive(TileEntity te) {
        return meta(te) != null && Reflect.or(false, () -> base(te, "isActive"));
    }

    /** How far into its recipe it is, in ticks (negative while it waits after running out of power); 0 if unreadable. */
    public static int progress(TileEntity te) {
        return meta(te) == null ? 0 : Reflect.or(0, () -> base(te, "getProgress"));
    }

    /** How long the recipe it is running takes, in ticks; 0 when it runs none (or this cannot be read). */
    public static int maxProgress(TileEntity te) {
        return meta(te) == null ? 0 : Reflect.or(0, () -> base(te, "getMaxProgress"));
    }

    /** Whether it may work: false once it has been switched off, or has shut itself down (a multiblock losing power). */
    public static boolean allowedToWork(TileEntity te) {
        return meta(te) != null && Reflect.or(false, () -> base(te, "isAllowedToWork"));
    }

    /** Stored electrical energy of a GregTech block, in EU; 0 when none or unreadable. */
    public static long storedEU(TileEntity te) {
        return meta(te) == null ? 0L : Reflect.or(0L, () -> base(te, "getStoredEU"));
    }

    /** Whether a single-block processing machine runs on steam rather than electricity. */
    public static boolean isSteamPowered(TileEntity te) {
        Object m = meta(te);
        return m != null && basicClass.isInstance(m) && Reflect.or(false, () -> Reflect.call(m, "isSteampowered"));
    }

    /** Steam stored inside a single-block steam machine, in mB (GT's internal steam unit is 2 mB); 0 if unreadable. */
    public static long storedSteam(TileEntity te) {
        if (!isSteamPowered(te)) return 0L;
        return Reflect.or(0L, () -> ((Number) Reflect.call(te, "getStoredSteam")).longValue() * 2L);
    }

    /**
     * Whether a single-block machine holds enough EU or steam to check for its next recipe, read without calling
     * {@code isUniversalEnergyStored} (which mutates GT's internal energy flag).
     */
    public static boolean hasEnoughEnergyToStart(TileEntity te) {
        Object m = meta(te);
        if (m == null || !basicClass.isInstance(m)) return true;
        return Reflect.or(true, () -> {
            long stored = ((Number) Reflect.call(te, "getUniversalEnergyStored")).longValue();
            long min = ((Number) Reflect.call(m, "getMinimumStoredEU")).longValue();
            return stored >= min / 2L;
        });
    }

    /** Whether a single-block steam machine finished a round and cannot vent steam because its exhaust face is blocked. */
    public static boolean ventBlocked(TileEntity te) {
        Object m = meta(te);
        return m != null && basicClass.isInstance(m) && Reflect.or(false, () -> Reflect.call(m, "needsSteamVenting"));
    }

    /** A GregTech block's output (or steam exhaust) face name, or null when unknown. */
    public static String outputSide(TileEntity te) {
        if (meta(te) == null) return null;
        return Reflect.or(null, () -> {
            Object front = Reflect.call(te, "getFrontFacing");
            int side = front instanceof Enum ? ((Enum<?>) front).ordinal() : -1;
            return side >= 0 && side < SIDES.length ? SIDES[side] : null;
        });
    }

    /** Whether the machine shut itself down (e.g. a multiblock losing power), as opposed to a manual switch-off. */
    public static boolean wasShutdown(TileEntity te) {
        return meta(te) != null && !allowedToWork(te) && Reflect.or(false, () -> Reflect.call(te, "wasShutdown"));
    }

    private static Object rawShutdownReason(TileEntity te) {
        return meta(te) != null && !allowedToWork(te)
            ? Reflect.or(null, () -> Reflect.call(te, "getLastShutDownReason"))
            : null;
    }

    /** The localized reason a machine shut itself down, stripped of formatting codes; null when none is recorded. */
    public static String shutdownReason(TileEntity te) {
        Object reason = rawShutdownReason(te);
        if (reason == null) return null;
        String text = Reflect.or(null, () -> {
            Object raw = Reflect.call(reason, "getDisplayString");
            return raw == null ? null : plain(String.valueOf(raw));
        });
        if (text != null && !text.isEmpty() && !text.startsWith("GT5U.")) return text;
        if (wasShutdown(te) && Reflect.or(false, () -> Reflect.call(reason, "wasCritical"))) return "Critical shutdown";
        return null;
    }

    /**
     * Whether the machine is in a GregTech powerfail state: a single-block machine stuttering from insufficient EU or
     * steam (distinct from a blocked steam vent), or a multiblock that shut itself down due to {@code power_loss}.
     */
    public static boolean powerfail(TileEntity te) {
        Object m = meta(te);
        if (m == null) return false;
        if (basicClass.isInstance(m)) {
            return !ventBlocked(te) && Reflect.or(false, () -> Reflect.call(m, "isStuttering"));
        }
        if (isMultiblock(te)) {
            Object reason = rawShutdownReason(te);
            return wasShutdown(te) && reason != null
                && "power_loss".equals(Reflect.or(null, () -> Reflect.call(reason, "getKey")));
        }
        return false;
    }

    /**
     * Why a machine cannot start or continue processing right now, when a concrete fault is visible on the block
     * itself; null when no machine fault is apparent (e.g. a recipe mismatch or normal leftover surplus).
     */
    public static String stallReason(TileEntity te) {
        Object m = meta(te);
        if (m == null) return null;
        if (isMultiblock(te)) {
            String why = idleReason(te);
            if (why != null) return why;
            if (!allowedToWork(te)) return wasShutdown(te) ? "the machine shut itself down" : "the machine is switched off";
            return null;
        }
        if (basicClass.isInstance(m)) {
            if (ventBlocked(te)) {
                String side = outputSide(te);
                return "cannot vent steam" + (side != null ? " (exhaust on " + side + " face is blocked)" : "");
            }
            if (powerfail(te)) return isSteamPowered(te) ? "stalled due to insufficient steam" : "stalled due to insufficient power";
            if (!allowedToWork(te)) return "the machine is switched off";
            if (!hasEnoughEnergyToStart(te)) {
                return isSteamPowered(te)
                    ? "not enough steam stored to start (" + storedSteam(te) + " mB stored)"
                    : "not enough power stored to start (" + storedEU(te) + " EU stored)";
            }
        }
        return null;
    }

    /**
     * Something that stays the same while the machine runs one recipe and is another object for the next: the first
     * product it keeps for that recipe (a fresh copy every time it starts one). Null when it keeps none.
     */
    public static Object recipeToken(TileEntity te) {
        Object m = meta(te);
        if (m == null) return null;
        try {
            Object[] items = Reflect.field(m, "mOutputItems");
            if (items != null) for (Object o : items) if (o != null) return o;
        } catch (Throwable ignored) {}
        FluidStack[] fluids = recipeFluids(te);
        if (fluids != null) for (FluidStack f : fluids) if (f != null) return f;
        return null;
    }

    /**
     * A single-block machine's auto-output, as its screen's two switches set it: whether it pushes the items and the
     * fluids it makes out of its output face by itself, which face that is and what stands against it. Null for
     * anything else, and when both switches are off.
     */
    public static JsonObject autoOutput(TileEntity te) {
        Object m = meta(te);
        if (m == null || !basicClass.isInstance(m)) return null;
        try {
            boolean items = Reflect.call(m, "doesAutoOutput");
            boolean fluids = Reflect.call(m, "doesAutoOutputFluids");
            if (!items && !fluids) return null;
            JsonObject o = J.obj("items", items, "fluids", fluids);
            Object front = Reflect.call(te, "getFrontFacing"), main = Reflect.field(m, "mMainFacing");
            int side = front instanceof Enum ? ((Enum<?>) front).ordinal() : -1;
            if (side < 0 || side > 5) return o;
            // The machine pushes nothing while its output face is the face it shows its front on.
            if (front == main) return J.put(o, "outputFaceIsFront", true);
            o.addProperty("side", SIDES[side]);
            ForgeDirection d = ForgeDirection.getOrientation(side);
            int x = te.xCoord + d.offsetX, y = te.yCoord + d.offsetY, z = te.zCoord + d.offsetZ;
            World w = te.getWorldObj();
            if (w != null && w.blockExists(x, y, z) && !w.isAirBlock(x, y, z)) {
                String name = name(w.getTileEntity(x, y, z));
                o.add("to", J.put(
                    J.pos(x, y, z),
                    "name", name != null ? name : WorldQueries.blockName(w.getBlock(x, y, z), w.getBlockMetadata(x, y, z))));
            }
            return o;
        } catch (Throwable t) {
            return null;
        }
    }

    /**
     * Whether it is running a recipe right now: active and with a recipe's length set. The active flag alone lingers
     * a moment after a recipe ends, so a machine that just finished one looks busy before it has started the next.
     */
    public static boolean working(TileEntity te) {
        return isActive(te) && maxProgress(te) > 0;
    }

    public static JsonObject describe(TileEntity te) {
        JsonObject o = describeMachine(te);
        if (o != null) attachments(o, te);
        return o;
    }

    /** What is on and in a block besides its item slots: the covers on its faces and what its tanks hold. */
    public static void attachments(JsonObject o, TileEntity te) {
        JsonArray covers = coversJson(te, 60);
        if (covers.size() > 0) o.add("covers", covers);
        JsonArray tanks = tanks(te);
        if (tanks.size() > 0) o.add("tanks", tanks);
    }

    /** The covers as data: [{side, id, meta, name, screen?, slots?, usedSlots?, items?, moreKinds?}]. */
    public static JsonArray coversJson(TileEntity te, int kinds) {
        JsonArray out = new JsonArray();
        for (Cover c : covers(te)) {
            JsonObject j = J.obj(
                "side", SIDES[c.side], "id", Names.itemId(c.item.getItem()), "meta", c.item.getItemDamage(),
                "name", Names.displayName(c.item));
            if (c.screen) j.addProperty("screen", true);
            if (c.holds != null) {
                Tally held = new Tally();
                int used = 0;
                for (ItemStack st : c.holds) {
                    if (st == null || st.stackSize <= 0) continue;
                    used++;
                    held.add(st, st.stackSize);
                }
                J.put(j, "slots", c.holds.length, "usedSlots", used);
                held.list(j, kinds);
            }
            out.add(j);
        }
        return out;
    }

    private static JsonObject describeMachine(TileEntity te) {
        Object m = meta(te);
        if (m == null) return null;
        if (isMultiblock(te)) return describeMultiblock(te, m);
        JsonObject o = J.pos(te.xCoord, te.yCoord, te.zCoord);
        try {
            named(o, te);
            if (basicClass.isInstance(m)) {
                recipes(o, Reflect.call(basicClass, m, "getRecipeMap"));
                int circuit = circuit(te);
                if (circuit > 0) o.addProperty("circuit", circuit);
                int t = Reflect.<Byte>field(m, "mTier");
                long volts = 8L << (2 * t);
                o.addProperty("tier", RecipeBook.tier((int) Math.min(Integer.MAX_VALUE, volts)));
                o.addProperty("inputSlots", (Integer) Reflect.field(m, "mInputSlotCount"));
                try {
                    o.addProperty("outputSlots", Reflect.<Object[]>field(m, "mOutputItems").length);
                } catch (Throwable ignored) {}
            }
            if (running(o, te) > 0) {
                try {
                    o.addProperty("currentEUt", Reflect.<Number>field(m, "mEUt").longValue());
                } catch (Throwable ignored) {}
            }
            o.addProperty("storedEU", (Long) base(te, "getStoredEU"));
            o.addProperty("inputVoltage", (Long) base(te, "getInputVoltage"));
            if (isSteamPowered(te)) {
                o.addProperty("steam", true);
                o.addProperty("storedSteam", storedSteam(te));
            }
            if (ventBlocked(te)) {
                o.addProperty("ventBlocked", true);
                String side = outputSide(te);
                if (side != null) o.addProperty("ventSide", side);
            }
            if (powerfail(te)) o.addProperty("powerfail", true);
            if (!(Boolean) base(te, "isAllowedToWork")) {
                o.addProperty("switchedOff", true);
                String down = shutdownReason(te);
                if (down != null) o.addProperty("shutdownReason", down);
            }
            JsonObject auto = autoOutput(te);
            if (auto != null) o.add("autoOutput", auto);
        } catch (Throwable t) {
            o.addProperty("unreadable", true);
        }
        return o;
    }

    private static void named(JsonObject o, TileEntity te) {
        o.addProperty("name", name(te));
        ItemStack item = item(te);
        // Recipe pages list the machines that run them as items; this is the same pair.
        if (item != null && item.getItem() != null) J.put(o, "id", Names.itemId(item.getItem()), "meta", item.getItemDamage());
    }

    private static void recipes(JsonObject o, Object map) throws ReflectiveOperationException {
        if (map == null) return;
        String raw = Reflect.field(map, "unlocalizedName"), shown = StatCollector.translateToLocal(raw);
        J.put(o, "recipes", shown == null || shown.isEmpty() || shown.equals(raw) ? raw : shown, "recipeKey", raw);
    }

    /** Whether it is at work and how far; returns the length of the recipe it runs. */
    private static int running(JsonObject o, TileEntity te) throws ReflectiveOperationException {
        o.addProperty("active", (Boolean) base(te, "isActive"));
        int max = base(te, "getMaxProgress");
        if (max > 0) J.put(o, "progress", base(te, "getProgress"), "maxProgress", max);
        return max;
    }

    // ---- multiblock machines --------------------------------------------------------------------------------

    private static Class<?> multiClass, inBusClass, outBusClass, inHatchClass, outHatchClass, circuitClass, tankClass, metaBase;
    private static Method makeCircuit;

    private static final OptionalMod MULTIBLOCKS = new OptionalMod(
        "GregTech's multiblock machines are not in a form this mod knows; they go unused", true, () -> {
            multiClass = Reflect.type(
                IMPL + "MTEMultiBlockBase", "mInputBusses", "mOutputBusses", "mInputHatches", "mOutputHatches", "mMachine",
                "getRecipeMap()", "getIdealStatus()", "getRepairStatus()", "getMaxInputVoltage()", "getCheckRecipeResult()");
            inBusClass = Class.forName(IMPL + "MTEHatchInputBus");
            outBusClass = Class.forName(IMPL + "MTEHatchOutputBus");
            inHatchClass = Class.forName(IMPL + "MTEHatchInput");
            outHatchClass = Class.forName(IMPL + "MTEHatchOutput");
            tankClass = Reflect.type(IMPL + "MTEBasicTank", "getInputSlot()", "getOutputSlot()", "getFluid()", "getCapacity()");
            circuitClass = Reflect
                .type("gregtech.api.interfaces.IConfigurationCircuitSupport", "getCircuitSlot()", "allowSelectCircuit()");
            metaBase = Reflect.type("gregtech.api.metatileentity.MetaTileEntity", "getBaseMetaTileEntity()");
            makeCircuit = Class.forName("gregtech.api.util.GTUtility").getMethod("getIntegratedCircuit", int.class);
        });

    private static boolean multi() {
        return GREGTECH.usable() && MULTIBLOCKS.usable();
    }

    /** Whether the block is the controller of a multiblock machine. */
    public static boolean isMultiblock(TileEntity te) {
        Object m = meta(te);
        return m != null && multi() && multiClass.isInstance(m);
    }

    /** Anything {@code process} can run: a single-block processing machine or a multiblock's controller. */
    public static boolean isRunnable(TileEntity te) {
        return isProcessor(te) || isMultiblock(te);
    }

    /** Whether a single-block machine's output tank or a multiblock output hatch currently holds fluid. */
    public static boolean holdsOutputFluid(TileEntity te) {
        Object m = meta(te);
        if (m == null) return false;
        try {
            if (basicClass.isInstance(m)) {
                return Reflect.<Object>call(m, "getDrainableStack") instanceof FluidStack f && f.amount > 0;
            }
            if (multi() && outHatchClass.isInstance(m)) {
                return Reflect.<Object>call(tankClass, m, "getFluid") instanceof FluidStack f && f.amount > 0;
            }
        } catch (Throwable ignored) {}
        return false;
    }

    /** "input bus", "output bus", "input hatch" or "output hatch" for those parts of a multiblock; else null. */
    public static String portKind(TileEntity te) {
        Object m = meta(te);
        if (m == null || !multi()) return null;
        if (inBusClass.isInstance(m)) return "input bus";
        if (outBusClass.isInstance(m)) return "output bus";
        if (inHatchClass.isInstance(m)) return "input hatch";
        if (outHatchClass.isInstance(m)) return "output hatch";
        return null;
    }

    /**
     * The slots of a bus or hatch that a hand reaches: all of a bus but its circuit slot; of a hatch, the slot
     * a cell goes in (to be emptied or filled) and the slot it comes out of.
     */
    private static int[] portSlots(TileEntity te, Object m, boolean putting) {
        if (!multi() || !(te instanceof IInventory inv)) return null;
        try {
            int size = inv.getSizeInventory();
            if (inBusClass.isInstance(m)) {
                int c = Reflect.call(circuitClass, m, "getCircuitSlot");
                return new int[] { 0, c > 0 && c < size ? c : size };
            }
            if (outBusClass.isInstance(m)) return new int[] { 0, size };
            if (inHatchClass.isInstance(m) || outHatchClass.isInstance(m)) {
                return new int[] { Reflect.call(tankClass, m, putting ? "getInputSlot" : "getOutputSlot"), 1 };
            }
        } catch (Throwable ignored) {}
        return null;
    }

    /** The buses or hatches of one kind that a formed multiblock has found for itself. */
    public static List<TileEntity> ports(TileEntity controller, String kind) {
        return parts(controller, kind);
    }

    /** All the buses and hatches of a formed multiblock, of the four kinds {@link #portKind} names. */
    public static List<TileEntity> ports(TileEntity controller) {
        return parts(controller, null);
    }

    /** The parts of one kind, or with no kind given of any of the four. */
    private static List<TileEntity> parts(TileEntity controller, String kind) {
        List<TileEntity> out = new ArrayList<>();
        Object m = meta(controller);
        if (m == null || !isMultiblock(controller)) return out;
        // Every list of parts the controller keeps, whatever it is called: steam machines and add-ons keep their
        // buses in lists of their own, and a part is known by what it is, not by which list it sits in.
        Set<TileEntity> seen = new HashSet<>();
        for (Class<?> c = m.getClass(); c != null && c != Object.class; c = c.getSuperclass()) {
            for (Field f : c.getDeclaredFields()) {
                if (Modifier.isStatic(f.getModifiers()) || !Collection.class.isAssignableFrom(f.getType())) continue;
                try {
                    f.setAccessible(true);
                    if (!(f.get(m) instanceof Collection<?> parts)) continue;
                    for (Object part : new ArrayList<Object>(parts)) {
                        if (!metaBase.isInstance(part)) continue;
                        if (!(Reflect.call(metaBase, part, "getBaseMetaTileEntity") instanceof TileEntity te) || te.isInvalid()) continue;
                        String its = portKind(te);
                        if (its != null && (kind == null || kind.equals(its)) && seen.add(te)) out.add(te);
                    }
                } catch (Throwable ignored) {}
            }
        }
        return out;
    }

    /** The programmed-circuit setting of a machine or input bus: 0 for none, -1 if it has no such setting. */
    public static int circuit(TileEntity te) {
        Object m = meta(te);
        if (m == null || !multi() || !circuitClass.isInstance(m) || !(te instanceof IInventory inv)) return -1;
        try {
            if (!(Boolean) Reflect.call(circuitClass, m, "allowSelectCircuit")) return -1;
            ItemStack s = inv.getStackInSlot(Reflect.call(circuitClass, m, "getCircuitSlot"));
            return s == null ? 0 : s.getItemDamage();
        } catch (Throwable t) {
            return -1;
        }
    }

    /**
     * Sets the programmed circuit, as clicking the circuit slot of the machine's screen does: no item is used up.
     * 0 clears it. False if this block has no such setting.
     */
    public static boolean setCircuit(TileEntity te, int number) {
        Object m = meta(te);
        if (circuit(te) < 0) return false;
        try {
            ItemStack s = number <= 0 ? null : (ItemStack) makeCircuit.invoke(null, number);
            if (number > 0 && s == null) return false;
            ((IInventory) te).setInventorySlotContents(Reflect.call(circuitClass, m, "getCircuitSlot"), s);
            te.markDirty();
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    /** Why a multiblock is not working, in the words its own screen uses; null when it has no complaint. */
    public static String idleReason(TileEntity te) {
        Object m = meta(te);
        if (m == null || !isMultiblock(te)) return null;
        try {
            if (!(Boolean) Reflect.field(m, "mMachine")) return "the structure is incomplete";
            int broken = (Integer) Reflect.call(multiClass, m, "getIdealStatus") - (Integer) Reflect.call(multiClass, m, "getRepairStatus");
            String down = shutdownReason(te);
            Object result = Reflect.call(multiClass, m, "getCheckRecipeResult");
            String said = null;
            if (result != null && !(Boolean) Reflect.call(result, "wasSuccessful")) {
                Object text = Reflect.or(null, () -> Reflect.call(result, "getDisplayString"));
                if (text != null) said = plain(String.valueOf(text));
            }
            List<String> parts = new ArrayList<>();
            if (down != null) {
                String lower = down.toLowerCase(java.util.Locale.ROOT);
                if (!lower.contains("incomplete structure") && !(broken > 0 && lower.contains("machine damage"))) {
                    parts.add(down);
                }
            }
            if (said != null && !said.isEmpty()) parts.add(said);
            if (broken > 0) parts.add(broken + " maintenance problem(s) need fixing");
            return parts.isEmpty() ? null : String.join("; ", parts);
        } catch (Throwable t) {
            return null;
        }
    }

    /** The kinds of ports, each with the field a controller's description lists them under. */
    private static final String[][] PORTS = { { "input bus", "inputBuses" }, { "output bus", "outputBuses" },
        { "input hatch", "inputHatches" }, { "output hatch", "outputHatches" } };

    private static JsonObject describeMultiblock(TileEntity te, Object m) {
        JsonObject o = J.pos(te.xCoord, te.yCoord, te.zCoord);
        try {
            named(o, te);
            boolean whole = Reflect.field(m, "mMachine");
            J.put(o, "kind", "multiblock", "formed", whole);
            recipes(o, Reflect.call(multiClass, m, "getRecipeMap"));
            if (whole) {
                long volts = Reflect.call(multiClass, m, "getMaxInputVoltage");
                J.put(o, "inputVoltage", volts, "tier", RecipeBook.tier((int) Math.min(Integer.MAX_VALUE, Math.max(1, volts))));
                Integer heat = heat(m);
                if (heat != null && heat > 0) o.addProperty("heat", heat);
            }
            running(o, te);
            if (powerfail(te)) o.addProperty("powerfail", true);
            if (!(Boolean) base(te, "isAllowedToWork")) {
                o.addProperty("switchedOff", true);
                String down = shutdownReason(te);
                if (down != null) o.addProperty("shutdownReason", down);
            }
            String why = isActive(te) ? null : idleReason(te);
            if (why != null) o.addProperty("idleReason", why);
            for (String[] kind : PORTS) {
                JsonArray list = new JsonArray();
                for (TileEntity part : ports(te, kind[0])) list.add(describePort(part));
                o.add(kind[1], list);
            }
        } catch (Throwable t) {
            o.addProperty("unreadable", true);
        }
        return o;
    }

    /** A bus or hatch: where it is, how full, and for a hatch what fluid is in it. */
    public static JsonObject describePort(TileEntity part) {
        JsonObject o = J.pos(part.xCoord, part.yCoord, part.zCoord);
        Object m = meta(part);
        try {
            o.addProperty("name", name(part));
            String kind = portKind(part);
            if (kind != null) o.addProperty("kind", kind);
            if (kind != null && kind.endsWith("bus")) {
                IInventory inv = (IInventory) part;
                int[] range = portSlots(part, m, true);
                int used = 0;
                for (int i = 0; i < range[1]; i++) if (inv.getStackInSlot(range[0] + i) != null) used++;
                J.put(o, "slots", range[1], "usedSlots", used);
                int circuit = circuit(part);
                if (circuit > 0) o.addProperty("circuit", circuit);
                if (kind.startsWith("output")) {
                    JsonArray on = new JsonArray();
                    for (TileEntity next : WorldQueries.passesTo(part.getWorldObj(), part)) {
                        on.add(J.put(J.pos(next.xCoord, next.yCoord, next.zCoord),
                            "name", WorldQueries.blockName(next.getBlockType(), next.getBlockMetadata())));
                    }
                    if (on.size() > 0) o.add("passesTo", on);
                }
            } else if (kind != null) {
                FluidStack f = Reflect.call(tankClass, m, "getFluid");
                o.addProperty("capacity", (Integer) Reflect.call(tankClass, m, "getCapacity"));
                if (f != null && f.amount > 0 && f.getFluid() != null) {
                    J.put(o, "fluid", f.getFluid().getName(), "fluidName", f.getLocalizedName(), "amount", f.amount);
                }
            }
        } catch (Throwable t) {
            o.addProperty("unreadable", true);
        }
        try {
            JsonArray attached = WorldQueries.attached(part.getWorldObj(), part);
            if (attached.size() > 0) o.add("attached", attached);
        } catch (Throwable ignored) {}
        return o;
    }

    /** The coil heat of a blast furnace and its relatives, which decides which of their recipes they can run. */
    private static Integer heat(Object m) {
        return Reflect.or(null, () -> {
            Object v = Reflect.field(m, "mHeatingCapacity");
            if (v == null || v instanceof Integer) return (Integer) v;
            return Reflect.<Object>call(v, "getHeat") instanceof Number heat ? heat.intValue() : null;
        });
    }
}
