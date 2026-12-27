package alu.aiplayer.act;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import net.minecraft.inventory.Container;
import net.minecraft.item.ItemStack;
import net.minecraft.network.PacketBuffer;
import net.minecraft.tileentity.TileEntity;
import net.minecraftforge.fluids.FluidStack;
import net.minecraftforge.fluids.IFluidContainerItem;
import net.minecraftforge.fluids.IFluidTank;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import cpw.mods.fml.relauncher.Side;
import io.netty.buffer.Unpooled;

import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Reflect;

/**
 * What a screen has besides slots: its switches, numbers, choices, the further panels it can open, its fluid
 * slots, its buttons. A player works these with the mouse; a screen built on ModularUI 2 keeps, on the server,
 * one named handler for each thing a player can change, and this lists those and works them as the player's
 * client would. Nothing here knows what any one screen is for: the names are the screen's own.
 * <p>
 * Reached by reflection; a screen of another kind simply has no controls here.
 */
public final class Controls {

    private Controls() {}

    private static final String PKG = "com.cleanroommc.modularui.";

    private static Class<?> cls(String name) {
        return Reflect.or(null, () -> Class.forName(PKG + name));
    }

    /** ModularUI 2 marks what a thing is by its class or interface; false too when this version lacks that one. */
    private static boolean is(Object o, String... names) {
        for (String name : names) {
            Class<?> c = cls(name);
            if (c != null && c.isInstance(o)) return true;
        }
        return false;
    }

    /** The panels of an open screen and the handlers of each, or null when it is not such a screen. */
    private static Map<String, Object> panels(Container c) {
        if (!is(c, "screen.ModularContainer")) return null;
        return Reflect.or(null, () -> {
            Object manager = Reflect.call(c, "getSyncManager");
            return manager == null ? null : Reflect.field(manager, "panelSyncManagerMap");
        });
    }

    private static Map<String, Object> handlers(Object panel) throws Exception {
        return Reflect.field(panel, "syncHandlers");
    }

    /** [{panel, key, kind, value?, …}] for every control of the open screen; empty for a screen without any. */
    public static JsonArray list(Container c) {
        JsonArray out = new JsonArray();
        Map<String, Object> panels = panels(c);
        if (panels == null) return out;
        for (Map.Entry<String, Object> p : panels.entrySet()) {
            try {
                for (Map.Entry<String, Object> h : handlers(p.getValue()).entrySet()) {
                    JsonObject o = describe(h.getValue());
                    if (o == null) continue;
                    JsonObject j = J.obj("panel", p.getKey(), "key", h.getKey());
                    for (Map.Entry<String, JsonElement> e : o.entrySet()) j.add(e.getKey(), e.getValue());
                    out.add(j);
                    if (out.size() >= 200) return out;
                }
            } catch (Throwable ignored) {}
        }
        return out;
    }

    /** A fluid slot of the open screen that holds real fluid, as it is at this moment. */
    public static final class FluidSlot {

        public final String panel, key;
        /** What its tank holds now (a copy); null when empty. */
        public final FluidStack fluid;
        /** Whether a click with a container on the cursor can take fluid out of it. */
        public final boolean drains;

        FluidSlot(String panel, String key, FluidStack fluid, boolean drains) {
            this.panel = panel;
            this.key = key;
            this.fluid = fluid;
            this.drains = drains;
        }
    }

    /** The fluid slots of the open screen that hold real fluid (settings that only show one are left out). */
    public static List<FluidSlot> fluidSlots(Container c) {
        List<FluidSlot> out = new ArrayList<>();
        Map<String, Object> panels = panels(c);
        if (panels == null) return out;
        for (Map.Entry<String, Object> p : panels.entrySet()) {
            try {
                for (Map.Entry<String, Object> h : handlers(p.getValue()).entrySet()) {
                    Object handler = h.getValue();
                    if (!is(handler, "value.sync.FluidSlotSyncHandler") || (Boolean) Reflect.call(handler, "isPhantom")) continue;
                    FluidStack held = Reflect.<IFluidTank>call(handler, "getFluidTank").getFluid();
                    boolean filled = held != null && held.getFluid() != null && held.amount > 0;
                    out.add(new FluidSlot(p.getKey(), h.getKey(), filled ? held.copy() : null, Reflect.<Boolean>call(handler, "canDrainSlot")));
                }
            } catch (Throwable ignored) {}
        }
        return out;
    }

    /** GregTech's programmed-circuit setting: a ghost slot the player picks a number for. */
    private static boolean isCircuit(Object h) {
        return Reflect.has(h, "getGhostCircuitHandler");
    }

    private static JsonObject describe(Object h) {
        if (isCircuit(h)) {
            JsonObject o = J.obj("kind", "circuit");
            try {
                int n = Reflect.call(Reflect.call(h, "getGhostCircuitHandler"), "getCircuitConfig");
                o.addProperty("value", Math.max(n, 0));
            } catch (Throwable t) {
                o.addProperty("unreadable", true);
            }
            return J.put(o, "range", "0 (none) or 1-24");
        }
        // A slot that is no slot of the container: the screen itself takes a click on it, with what the cursor holds.
        // A setting keeps a copy of the item there; some screens act on the click instead (a maintenance hatch
        // is repaired by a click on its one such slot with the tool on the cursor).
        if (is(h, PHANTOM_SLOT)) {
            JsonObject o = J.obj("kind", "item");
            try {
                ItemStack shown = Reflect.call(Reflect.call(h, "getSlot"), "getStack");
                if (shown != null && shown.getItem() != null) o.add("item", alu.aiplayer.util.Names.describe(shown));
            } catch (Throwable t) {
                o.addProperty("unreadable", true);
            }
            return o;
        }
        // Item slots are the screen's slots already; the cursor is the bot's own hand.
        if (is(h, "value.sync.ItemSlotSH", "value.sync.CursorSlotSyncHandler")) return null;
        JsonObject o = new JsonObject();
        try {
            if (is(h, "value.sync.PanelSyncHandler")) return J.put(o, "kind", "panel", "open", Reflect.<Boolean>call(h, "isPanelOpen"));
            if (is(h, "value.sync.FluidSlotSyncHandler")) return fluidSlot(o, h);
            if (is(h, "value.sync.InteractionSyncHandler")) return J.put(o, "kind", "button");
            if (is(h, "value.sync.EnumSyncValue")) {
                J.put(o, "kind", "choice", "value", String.valueOf(Reflect.<Object>call(h, "getValue")));
                JsonArray options = new JsonArray();
                Object[] all = Reflect.<Class<?>>call(h, "getEnumClass").getEnumConstants();
                if (all != null) for (Object e : all) if (options.size() < 40) options.add(new JsonPrimitive(String.valueOf(e)));
                o.add("options", options);
            } else if (is(h, "api.value.sync.IBoolSyncValue")) {
                J.put(o, "kind", "switch", "value", Reflect.<Boolean>call(h, "getBoolValue"));
            } else if (is(h, "api.value.sync.IStringSyncValue")) {
                J.put(o, "kind", "text", "value", clip(String.valueOf(Reflect.<Object>call(h, "getStringValue"))));
            } else if (is(h, NUMBERS)) {
                Object v = Reflect.call(h, "getValue");
                J.put(o, "kind", "number", "value", v instanceof Number ? v : String.valueOf(v));
            } else if (is(h, "api.value.sync.IValueSyncHandler")) {
                // Something the screen shows and keeps in step; what it is, is the screen's business.
                return J.put(o,
                    "kind", "value", "value", clip(String.valueOf(Reflect.<Object>call(h, "getValue"))),
                    "type", h.getClass().getSimpleName());
            } else {
                return J.put(o, "kind", "other", "type", h.getClass().getSimpleName());
            }
            // Whether the screen takes a change of this from the player at all.
            if (!Reflect.or(true, () -> Reflect.call(h, "isAllowC2S"))) o.addProperty("readOnly", true);
        } catch (Throwable t) {
            J.put(o, "kind", "other", "type", h.getClass().getSimpleName(), "unreadable", true);
        }
        return o;
    }

    private static final String PHANTOM_SLOT = "value.sync.PhantomItemSlotSH";

    private static final String[] NUMBERS = { "api.value.sync.IIntSyncValue", "api.value.sync.ILongSyncValue",
        "api.value.sync.IDoubleSyncValue", "api.value.sync.IFloatSyncValue", "api.value.sync.IShortSyncValue",
        "api.value.sync.IByteSyncValue" };

    private static JsonObject fluidSlot(JsonObject o, Object h) throws Exception {
        o.addProperty("kind", "fluid");
        FluidStack f = Reflect.call(h, "getValue");
        if (f != null && f.getFluid() != null && f.amount > 0) {
            J.put(o, "fluid", f.getFluid().getName(), "name", f.getLocalizedName(), "amount", f.amount);
        } else {
            o.addProperty("amount", 0);
        }
        try {
            o.addProperty("capacity", Reflect.<IFluidTank>call(h, "getFluidTank").getCapacity());
        } catch (Throwable ignored) {}
        boolean drains = Reflect.call(h, "canDrainSlot");
        J.put(o, "fills", Reflect.<Boolean>call(h, "canFillSlot"), "drains", drains);
        if ((Boolean) Reflect.call(h, "isPhantom")) return J.put(o, "phantom", true);
        if (f == null || !drains) return o;
        ItemStack cursor = Reflect.call(Reflect.call(h, "getSyncManager"), "getCursorItem");
        if (cursor != null && cursor.getItem() instanceof IFluidContainerItem container) {
            // Some item implementations modify even a simulated stack. Never pass the real cursor
            // or the real tank's FluidStack into their probe.
            ItemStack copy = cursor.copy();
            copy.stackSize = 1;
            o.addProperty("cursorFillableMb", container.fill(copy, f.copy(), false));
        }
        return o;
    }

    private static String clip(String s) {
        return s.length() > 200 ? s.substring(0, 200) + "… (" + s.length() + " characters)" : s;
    }

    private static Object find(Container c, String panel, String key) {
        Map<String, Object> panels = panels(c);
        if (panels == null) throw RpcException.badRequest("this screen has no controls of that kind (only its slots can be clicked)");
        Object found = null;
        int matches = 0;
        for (Map.Entry<String, Object> p : panels.entrySet()) {
            if (panel != null && !panel.equals(p.getKey())) continue;
            try {
                for (Map.Entry<String, Object> h : handlers(p.getValue()).entrySet()) {
                    // The full key, or the name before its ":number" when that is unambiguous.
                    String k = h.getKey();
                    if (k.equals(key) || (k.contains(":") && k.substring(0, k.lastIndexOf(':')).equals(key))) {
                        found = h.getValue();
                        matches++;
                    }
                }
            } catch (Throwable ignored) {}
        }
        if (matches == 0) throw RpcException.badRequest("the screen has no control \"" + key + "\"" + (panel != null ? " in panel \"" + panel + "\"" : "") + "; screen.look lists them");
        if (matches > 1) throw RpcException.badRequest("more than one control is called \"" + key + "\": give its full key and its panel");
        return found;
    }

    private static PacketBuffer buffer() {
        return new PacketBuffer(Unpooled.buffer());
    }

    /** A mouse click as ModularUI sends it. */
    private static Object click(int button, boolean shift) throws Exception {
        return Class.forName(PKG + "utils.MouseData")
            .getConstructor(Side.class, int.class, boolean.class, boolean.class, boolean.class)
            .newInstance(Side.SERVER, button, shift, false, false);
    }

    private static void send(Object handler, int id, PacketBuffer buf) throws Exception {
        Reflect.method(handler.getClass(), "readOnServer", int.class, PacketBuffer.class).invoke(handler, id, buf);
    }

    private interface Change {

        void make() throws Throwable;
    }

    /** Hands a change to the screen; what it throws is told as the screen's refusal. */
    private static void tell(Change change) {
        try {
            change.make();
        } catch (RpcException e) {
            throw e;
        } catch (Throwable t) {
            Throwable cause = t.getCause() != null ? t.getCause() : t;
            throw new RpcException("invalid", "the screen did not take that: " + cause);
        }
    }

    private static void assign(Object h, String setter, Class<?> type, Object value) throws Exception {
        Reflect.method(h.getClass(), setter, type, boolean.class, boolean.class).invoke(h, value, true, true);
    }

    /**
     * Presses a control as a click does: a switch flips, a panel opens (or closes when it is open), a button does
     * what it does, a fluid slot takes from or gives to the container on the cursor.
     */
    public static void press(Container c, String panel, String key, int button, boolean shift) {
        Object h = find(c, panel, key);
        tell(() -> {
            if (is(h, "value.sync.PanelSyncHandler")) {
                send(h, (Boolean) Reflect.call(h, "isPanelOpen") ? 2 : 0, buffer());
            } else if (is(h, "value.sync.FluidSlotSyncHandler")) {
                Object click = click(button, shift);
                PacketBuffer buf = buffer();
                Reflect.method(click.getClass(), "writeToPacket", PacketBuffer.class).invoke(click, buf);
                send(h, 1, buf);
            } else if (is(h, PHANTOM_SLOT) && !isCircuit(h)) {
                // What a click on it sends: the click, read on the server against the cursor's item.
                Object click = click(button, shift);
                PacketBuffer buf = buffer();
                Reflect.method(click.getClass(), "writeToPacket", PacketBuffer.class).invoke(click, buf);
                send(h, Reflect.<Integer>constant(cls(PHANTOM_SLOT), "SYNC_CLICK"), buf);
            } else if (is(h, "value.sync.InteractionSyncHandler")) {
                boolean did = false;
                for (String action : new String[] { "mousePressed", "mouseReleased", "mouseTapped" }) {
                    Object a = Reflect.field(h, action);
                    if (a != null) did |= run(a, click(button, shift));
                }
                if (!did) throw RpcException.badRequest("that button does nothing on the server when clicked");
            } else if (is(h, "api.value.sync.IBoolSyncValue")) {
                requireWritable(h, key);
                assign(h, "setBoolValue", boolean.class, !(Boolean) Reflect.call(h, "getBoolValue"));
            } else {
                throw RpcException.badRequest("\"" + key + "\" is not something a click works; set its value instead");
            }
        });
    }

    /** Runs a button's action, an object with one method of its own that takes the click. */
    private static boolean run(Object action, Object click) throws Exception {
        for (Method method : action.getClass().getMethods()) {
            Class<?>[] takes = method.getParameterTypes();
            if (takes.length != 1 || !takes[0].isInstance(click) || method.getDeclaringClass() == Object.class) continue;
            method.setAccessible(true);
            method.invoke(action, click);
            return true;
        }
        return false;
    }

    private static void requireWritable(Object h, String key) throws Exception {
        try {
            if (!(Boolean) Reflect.call(h, "isAllowC2S")) {
                throw RpcException.denied("the screen only shows \"" + key + "\"; it does not take a change of it from a player");
            }
        } catch (NoSuchMethodException ignored) {}
    }

    /** Only a circuit control bound to this exact machine/bus, on the screen the player actually opened. */
    public static boolean selectMachineCircuit(Container c, TileEntity target, int number) {
        Map<String, Object> panels = panels(c);
        if (panels == null || target == null) return false;
        try {
            for (Object panel : panels.values()) for (Object h : handlers(panel).values()) {
                if (!isCircuit(h) || Reflect.call(Reflect.field(h, "mte"), "getBaseMetaTileEntity") != target) continue;
                pickCircuit(h, number);
                return Machines.circuit(target) == number;
            }
        } catch (Exception ignored) {}
        return false;
    }

    private static void pickCircuit(Object handler, int number) throws Exception {
        if (number < 0 || number > 24) throw RpcException.badRequest("a programmed circuit is 0 (none) or 1-24");
        // What picking a circuit in its little window sends: the number, or -1 for none.
        PacketBuffer buf = buffer();
        buf.writeShort(number == 0 ? -1 : number);
        send(handler, 10, buf);
    }

    /** The setters of the values that are not choices or switches, by the interface that has them. */
    private interface Setter {

        void set(Object h, JsonPrimitive v) throws Exception;
    }

    private static final Map<String, Setter> SETTERS = new LinkedHashMap<>();

    static {
        SETTERS.put("api.value.sync.IStringSyncValue", (h, v) -> assign(h, "setStringValue", String.class, v.getAsString()));
        SETTERS.put("api.value.sync.IIntSyncValue", (h, v) -> assign(h, "setIntValue", int.class, v.getAsInt()));
        SETTERS.put("api.value.sync.ILongSyncValue", (h, v) -> assign(h, "setLongValue", long.class, v.getAsLong()));
        SETTERS.put("api.value.sync.IDoubleSyncValue", (h, v) -> assign(h, "setDoubleValue", double.class, v.getAsDouble()));
        SETTERS.put("api.value.sync.IFloatSyncValue", (h, v) -> assign(h, "setFloatValue", float.class, v.getAsFloat()));
    }

    /** Sets a switch, number, text or choice to a value, as typing or picking it does. */
    public static void set(Container c, String panel, String key, JsonElement value) {
        Object h = find(c, panel, key);
        if (value == null || !value.isJsonPrimitive()) throw RpcException.badRequest("value must be true/false, a number or a text");
        JsonPrimitive v = value.getAsJsonPrimitive();
        tell(() -> {
            if (isCircuit(h)) {
                int n = v.isNumber() ? v.getAsInt() : "none".equalsIgnoreCase(v.getAsString()) ? 0 : Integer.parseInt(v.getAsString().trim());
                pickCircuit(h, n);
                return;
            }
            requireWritable(h, key);
            if (is(h, "value.sync.EnumSyncValue")) {
                Object[] all = Reflect.<Class<?>>call(h, "getEnumClass").getEnumConstants();
                Object pick = null;
                for (Object e : all) if (String.valueOf(e).equalsIgnoreCase(v.getAsString()) || ((Enum<?>) e).name().equalsIgnoreCase(v.getAsString())) pick = e;
                if (pick == null && v.isNumber() && v.getAsInt() >= 0 && v.getAsInt() < all.length) pick = all[v.getAsInt()];
                if (pick == null) throw RpcException.badRequest("\"" + key + "\" is one of: " + Arrays.toString(all));
                assign(h, "setValue", Object.class, pick);
                return;
            }
            if (is(h, "api.value.sync.IBoolSyncValue")) {
                boolean b = v.isBoolean() ? v.getAsBoolean() : v.isNumber() ? v.getAsInt() != 0 : Boolean.parseBoolean(v.getAsString());
                assign(h, "setBoolValue", boolean.class, b);
                return;
            }
            for (Map.Entry<String, Setter> s : SETTERS.entrySet()) {
                if (!is(h, s.getKey())) continue;
                s.getValue().set(h, v);
                return;
            }
            throw RpcException.badRequest("\"" + key + "\" is not a value that can be set; press it, or look at what kind it is");
        });
    }
}
