package alu.aiplayer.act;

import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.world.World;
import net.minecraft.world.WorldServer;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Motion;
import alu.aiplayer.bridge.BridgeServer;
import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;
import cpw.mods.fml.common.Loader;

/**
 * OpenComputers, used the way a player uses a computer: at its keyboard. A computer is named by the position of its
 * case, of its screen or of its keyboard, and from any of them the body finds the machine, the screen's text and the
 * keyboards on the screen.
 * <p>
 * Looking changes nothing and is read from the server's own objects: the machine's state, the characters on the
 * screen, the files on its disks ({@link #state}, {@link #screen}, {@link #read}, {@link #list}). Everything that
 * changes the computer is what the screen's GUI sends for a player who has it open: key presses, a paste, a file
 * dropped onto it ({@link #input}, {@link #drop}). Those are handed to the screen as that mod's own packet handlers
 * hand them over, as the bot's player, so the mod's rules (a keyboard on the screen, how far the player stands, who
 * may use the computer) all apply. Nothing tells whether the computer took the input: a machine that is off, a full
 * signal queue or a program that is not listening lose it without a word, so the result says what was delivered to
 * the keyboard and no more.
 * <p>
 * The mod is optional. Everything of it is touched only inside {@link Oc}, which is not loaded unless the mod is
 * there.
 */
public final class Computers {

    private Computers() {}

    /** Bytes of a file one read returns at most. */
    public static final int READ_MAX = 65536;
    public static final int READ_DEFAULT = 32768;
    public static final int LIST_MAX = 200;
    public static final int LIST_DEFAULT = 100;

    private static boolean looked;
    private static boolean usable;

    private static synchronized void require() {
        if (!looked) {
            looked = true;
            if (Loader.isModLoaded("OpenComputers")) {
                try {
                    Oc.check();
                    usable = true;
                } catch (Throwable t) {
                    AiPlayerMod.LOG.warn("OpenComputers is installed but not in a form this mod knows; computers are not used", t);
                }
            }
        }
        if (usable) return;
        if (Loader.isModLoaded("OpenComputers")) {
            throw new RpcException("not_installed", "OpenComputers is installed on this server in a version this mod does not know");
        }
        throw new RpcException("not_installed", "OpenComputers is not installed on this server");
    }

    private interface Call {

        JsonObject run();
    }

    private static JsonObject guarded(Call call) {
        require();
        try {
            return call.run();
        } catch (LinkageError e) {
            AiPlayerMod.LOG.warn("OpenComputers is not in the form this mod knows", e);
            throw new RpcException("not_installed", "OpenComputers is installed on this server in a version this mod does not know");
        }
    }

    public static JsonObject state(WorldServer w, int x, int y, int z) {
        return guarded(() -> Oc.state(w, x, y, z));
    }

    public static JsonObject screen(WorldServer w, int x, int y, int z) {
        return guarded(() -> Oc.screen(w, x, y, z));
    }

    public static JsonObject read(WorldServer w, int x, int y, int z, String path, String fs, long offset, int limit) {
        return guarded(() -> Oc.read(w, x, y, z, path, fs, offset, limit));
    }

    public static JsonObject list(WorldServer w, int x, int y, int z, String path, String fs, int offset, int limit) {
        return guarded(() -> Oc.list(w, x, y, z, path, fs, offset, limit));
    }

    /** The longest one wait lasts; a client that waits longer asks again. */
    public static final int WAIT_MAX_MS = 60_000;

    /**
     * Waits for a file of the computer: the answer comes when the file is there (and, with a size of 0 or more,
     * is exactly that many bytes), when the computer stops, restarts or is unloaded, or when the time is up,
     * whichever is first. The computer and the disk are found once, here; each tick's look after that is a few
     * reads of the objects found.
     */
    public static BridgeServer.Later await(WorldServer w, int x, int y, int z, String path, String fs, long size, int timeoutMs) {
        require();
        try {
            Oc.Wait wait = Oc.await(w, x, y, z, path, fs, size, Math.max(0, Math.min(WAIT_MAX_MS, timeoutMs)));
            return () -> {
                try {
                    return wait.poll();
                } catch (LinkageError e) {
                    throw new RpcException("not_installed", "OpenComputers is installed on this server in a version this mod does not know");
                }
            };
        } catch (LinkageError e) {
            AiPlayerMod.LOG.warn("OpenComputers is not in the form this mod knows", e);
            throw new RpcException("not_installed", "OpenComputers is installed on this server in a version this mod does not know");
        }
    }

    public static JsonObject input(Bot bot, int x, int y, int z, String text, String paste, List<String> keys) {
        return guarded(() -> Oc.input(bot, x, y, z, text, paste, keys));
    }

    public static JsonObject drop(Bot bot, int x, int y, int z, String name, String content) {
        return guarded(() -> Oc.drop(bot, x, y, z, name, content));
    }

    /** Everything that names an OpenComputers type. Loaded only when the mod is. */
    private static final class Oc {

        private Oc() {}

        /** The most screen blocks one screen is made of that are walked (the mod's own limit is 8 by 6). */
        private static final int MAX_PARTS = 64;
        /** How far a player may stand from a keyboard or a screen to use it, squared, as the mod checks it. */
        private static final double USE_RANGE_SQ = 64;

        static void check() {
            // Names every type used below, so that a missing one shows here and not in the middle of a request.
            Class<?>[] used = { li.cil.oc.api.machine.Machine.class, li.cil.oc.api.machine.MachineHost.class,
                li.cil.oc.api.internal.TextBuffer.class, li.cil.oc.api.internal.Keyboard.class,
                li.cil.oc.api.network.Environment.class, li.cil.oc.api.network.EnvironmentHost.class,
                li.cil.oc.api.network.Node.class, li.cil.oc.api.network.Network.class,
                li.cil.oc.api.network.Connector.class, li.cil.oc.api.fs.FileSystem.class, li.cil.oc.api.fs.Handle.class,
                li.cil.oc.api.fs.Label.class, li.cil.oc.api.fs.Mode.class };
            if (used.length == 0) throw new IllegalStateException();
        }

        /** What a position leads to. Any of the three may be missing. */
        private static final class Target {

            String block;
            li.cil.oc.api.machine.Machine machine;
            int[] machineAt;
            li.cil.oc.api.internal.TextBuffer buffer;
            /** The screen's blocks, its origin first; empty for a screen that is no block (a robot's). */
            final List<int[]> parts = new ArrayList<>();
            final List<int[]> keyboards = new ArrayList<>();
            int screens;
        }

        // ------------------------------------------------------------------ finding

        private static final Map<String, Method> METHODS = new java.util.HashMap<>();
        private static final Method NONE;

        static {
            Method none = null;
            try {
                none = Object.class.getMethod("hashCode");
            } catch (NoSuchMethodException e) {
                // Every object has it.
            }
            NONE = none;
        }

        /**
         * A public method without parameters of the mod's own classes, which have no interface for it (the file
         * system behind a disk component, the block a multi-block screen starts at). Null when this build has none.
         */
        private static Object call(Object target, String name) {
            if (target == null) return null;
            String key = target.getClass()
                .getName() + "#" + name;
            Method m = METHODS.get(key);
            if (m == null) {
                try {
                    m = target.getClass()
                        .getMethod(name);
                } catch (NoSuchMethodException | SecurityException e) {
                    m = NONE;
                }
                METHODS.put(key, m);
            }
            if (m == NONE) return null;
            try {
                return m.invoke(target);
            } catch (ReflectiveOperationException | RuntimeException e) {
                return null;
            }
        }

        private static Object setting(String name) {
            try {
                Object settings = Class.forName("li.cil.oc.Settings")
                    .getMethod("get")
                    .invoke(null);
                return call(settings, name);
            } catch (ReflectiveOperationException | RuntimeException | LinkageError e) {
                return null;
            }
        }

        private static int intSetting(String name, int otherwise) {
            Object v = setting(name);
            return v instanceof Number ? ((Number) v).intValue() : otherwise;
        }

        private static li.cil.oc.api.network.Node nodeOf(Object o) {
            if (!(o instanceof li.cil.oc.api.network.Environment)) return null;
            try {
                return ((li.cil.oc.api.network.Environment) o).node();
            } catch (RuntimeException e) {
                return null;
            }
        }

        private static Object hostOf(li.cil.oc.api.network.Node node) {
            return node == null ? null : node.host();
        }

        private static int[] placeOf(Object component) {
            Object host = call(component, "host");
            if (!(host instanceof li.cil.oc.api.network.EnvironmentHost)) return null;
            li.cil.oc.api.network.EnvironmentHost h = (li.cil.oc.api.network.EnvironmentHost) host;
            return new int[] { (int) Math.floor(h.xPosition()), (int) Math.floor(h.yPosition()), (int) Math.floor(h.zPosition()) };
        }

        private static TileEntity tile(World w, int x, int y, int z) {
            return y < 0 || y > 255 || !w.blockExists(x, y, z) ? null : w.getTileEntity(x, y, z);
        }

        private static Target resolve(WorldServer w, int x, int y, int z) {
            if (y < 0 || y > 255 || !w.blockExists(x, y, z)) {
                throw RpcException.notFound("the chunk at " + x + "," + y + "," + z + " is not loaded");
            }
            TileEntity te = w.getTileEntity(x, y, z);
            Target t = new Target();
            if (te instanceof li.cil.oc.api.machine.MachineHost) {
                t.block = "computer";
                t.machine = ((li.cil.oc.api.machine.MachineHost) te).machine();
                t.machineAt = new int[] { x, y, z };
                if (t.machine != null) findScreen(w, t);
                return t;
            }
            Object host = hostOf(nodeOf(te));
            if (host instanceof li.cil.oc.api.internal.TextBuffer) {
                t.block = "screen";
                Object origin = call(te, "origin");
                TileEntity first = origin instanceof TileEntity ? (TileEntity) origin : te;
                Object buffer = hostOf(nodeOf(first));
                useScreen(w, t, buffer instanceof li.cil.oc.api.internal.TextBuffer ? (li.cil.oc.api.internal.TextBuffer) buffer
                    : (li.cil.oc.api.internal.TextBuffer) host);
                t.screens = 1;
                findMachine(w, t);
                return t;
            }
            if (host instanceof li.cil.oc.api.internal.Keyboard) {
                t.block = "keyboard";
                for (li.cil.oc.api.network.Node n : nodeOf(te).neighbors()) {
                    if (n.host() instanceof li.cil.oc.api.internal.TextBuffer) {
                        li.cil.oc.api.internal.TextBuffer near = (li.cil.oc.api.internal.TextBuffer) n.host();
                        int[] at = placeOf(near);
                        TileEntity part = at == null ? null : tile(w, at[0], at[1], at[2]);
                        Object origin = call(part, "origin");
                        Object buffer = origin instanceof TileEntity ? hostOf(nodeOf(origin)) : null;
                        useScreen(w, t, buffer instanceof li.cil.oc.api.internal.TextBuffer ? (li.cil.oc.api.internal.TextBuffer) buffer : near);
                        t.screens = 1;
                        break;
                    }
                }
                if (t.buffer == null) {
                    t.keyboards.add(new int[] { x, y, z });
                } else {
                    findMachine(w, t);
                }
                return t;
            }
            throw RpcException.notFound("no computer case, screen or keyboard of OpenComputers at " + x + "," + y + "," + z);
        }

        /** The screen a machine shows on: of those it sees, the first with a keyboard, else the first. */
        private static void findScreen(WorldServer w, Target t) {
            li.cil.oc.api.network.Node node = t.machine.node();
            li.cil.oc.api.network.Network net = node == null ? null : node.network();
            if (net == null) return;
            Target best = null;
            int screens = 0;
            for (Map.Entry<String, String> c : components(t.machine).entrySet()) {
                if (!"screen".equals(c.getValue())) continue;
                Object host = hostOf(net.node(c.getKey()));
                if (!(host instanceof li.cil.oc.api.internal.TextBuffer)) continue;
                screens++;
                Target candidate = new Target();
                useScreen(w, candidate, (li.cil.oc.api.internal.TextBuffer) host);
                if (best == null || (best.keyboards.isEmpty() && !candidate.keyboards.isEmpty())) best = candidate;
            }
            t.screens = screens;
            if (best == null) return;
            t.buffer = best.buffer;
            t.parts.addAll(best.parts);
            t.keyboards.addAll(best.keyboards);
        }

        /** The machine that shows on a screen: one in the screen's network that lists it among its components. */
        private static void findMachine(WorldServer w, Target t) {
            li.cil.oc.api.network.Node node = t.buffer.node();
            if (node == null || node.network() == null) return;
            String address = node.address();
            for (li.cil.oc.api.network.Node n : node.reachableNodes()) {
                if (!(n.host() instanceof li.cil.oc.api.machine.Machine)) continue;
                li.cil.oc.api.machine.Machine m = (li.cil.oc.api.machine.Machine) n.host();
                if (!components(m).containsKey(address)) continue;
                t.machine = m;
                li.cil.oc.api.machine.MachineHost host = m.host();
                if (host != null) {
                    t.machineAt = new int[] { (int) Math.floor(host.xPosition()), (int) Math.floor(host.yPosition()),
                        (int) Math.floor(host.zPosition()) };
                }
                return;
            }
        }

        /** A machine's components, address to name. The machine changes the map from its own thread. */
        private static Map<String, String> components(li.cil.oc.api.machine.Machine m) {
            Map<String, String> live = m.components();
            Map<String, String> out = new TreeMap<>();
            if (live == null) return out;
            for (int attempt = 0; attempt < 3; attempt++) {
                try {
                    synchronized (live) {
                        out.putAll(live);
                    }
                    return out;
                } catch (java.util.ConcurrentModificationException e) {
                    out.clear();
                }
            }
            return out;
        }

        /** Takes a text buffer as the target's screen: its blocks, and the keyboards on them. */
        private static void useScreen(WorldServer w, Target t, li.cil.oc.api.internal.TextBuffer buffer) {
            t.buffer = buffer;
            t.parts.clear();
            t.keyboards.clear();
            int[] at = placeOf(buffer);
            TileEntity first = at == null ? null : tile(w, at[0], at[1], at[2]);
            List<li.cil.oc.api.network.Node> nodes = new ArrayList<>();
            if (first != null && hostOf(nodeOf(first)) instanceof li.cil.oc.api.internal.TextBuffer) {
                // A screen of several blocks: each block has a node of its own, and a keyboard sits on any of them.
                Object origin = call(first, "origin");
                Map<TileEntity, Boolean> seen = new IdentityHashMap<>();
                List<TileEntity> open = new ArrayList<>();
                open.add(first);
                seen.put(first, true);
                for (int i = 0; i < open.size() && open.size() < MAX_PARTS; i++) {
                    TileEntity p = open.get(i);
                    t.parts.add(new int[] { p.xCoord, p.yCoord, p.zCoord });
                    li.cil.oc.api.network.Node n = nodeOf(p);
                    if (n != null) nodes.add(n);
                    if (origin == null) continue;
                    for (int[] d : SIDES) {
                        TileEntity q = tile(w, p.xCoord + d[0], p.yCoord + d[1], p.zCoord + d[2]);
                        if (q == null || seen.containsKey(q) || q.getClass() != first.getClass()) continue;
                        if (call(q, "origin") != origin) continue;
                        seen.put(q, true);
                        open.add(q);
                    }
                }
            } else if (buffer.node() != null) {
                nodes.add(buffer.node());
            }
            for (li.cil.oc.api.network.Node n : nodes) {
                if (n.network() == null) continue;
                for (li.cil.oc.api.network.Node near : n.neighbors()) {
                    if (!(near.host() instanceof li.cil.oc.api.internal.Keyboard)) continue;
                    int[] k = placeOf(near.host());
                    if (k == null) k = at;
                    if (k == null) continue;
                    boolean known = false;
                    for (int[] have : t.keyboards) known |= Arrays.equals(have, k);
                    if (!known) t.keyboards.add(k);
                }
            }
        }

        private static final int[][] SIDES = { { 0, -1, 0 }, { 0, 1, 0 }, { 0, 0, -1 }, { 0, 0, 1 }, { -1, 0, 0 }, { 1, 0, 0 } };

        // ------------------------------------------------------------------ looking

        private static void machineFacts(JsonObject o, Target t) {
            o.addProperty("block", t.block);
            li.cil.oc.api.machine.Machine m = t.machine;
            o.addProperty("computer", m != null);
            if (m == null) {
                o.addProperty("running", false);
                return;
            }
            if (t.machineAt != null) o.add("at", J.pos(t.machineAt[0], t.machineAt[1], t.machineAt[2]));
            boolean running = m.isRunning();
            o.addProperty("running", running);
            if (running && m.isPaused()) o.addProperty("paused", true);
            String error = m.lastError();
            if (error != null && !error.isEmpty()) o.addProperty("error", error);
            if (running) o.addProperty("uptime", J.round(m.upTime()));
        }

        static JsonObject state(WorldServer w, int x, int y, int z) {
            Target t = resolve(w, x, y, z);
            JsonObject o = new JsonObject();
            machineFacts(o, t);
            li.cil.oc.api.machine.Machine m = t.machine;
            if (m != null) {
                JsonArray components = new JsonArray();
                for (Map.Entry<String, String> c : components(m).entrySet()) {
                    JsonObject e = new JsonObject();
                    e.addProperty("name", c.getValue());
                    e.addProperty("address", c.getKey());
                    components.add(e);
                }
                o.add("components", components);
                if (m.node() instanceof li.cil.oc.api.network.Connector) {
                    li.cil.oc.api.network.Connector power = (li.cil.oc.api.network.Connector) m.node();
                    JsonObject e = new JsonObject();
                    e.addProperty("stored", J.round(power.globalBuffer()));
                    e.addProperty("capacity", J.round(power.globalBufferSize()));
                    o.add("energy", e);
                }
                String[] users = m.users();
                if (users != null && users.length > 0) {
                    JsonArray a = new JsonArray();
                    for (String u : users) a.add(J.prim(u));
                    o.add("users", a);
                }
                JsonArray disks = new JsonArray();
                for (Disk d : disks(m)) {
                    JsonObject e = new JsonObject();
                    e.addProperty("address", d.address);
                    if (d.label != null) e.addProperty("label", d.label);
                    synchronized (d.fs) {
                        e.addProperty("readOnly", d.fs.isReadOnly());
                        e.addProperty("used", d.fs.spaceUsed());
                        e.addProperty("total", d.fs.spaceTotal());
                    }
                    if (d.mount != null) e.addProperty("mount", d.mount);
                    if (d.root) e.addProperty("root", true);
                    disks.add(e);
                }
                o.add("filesystems", disks);
            }
            if (t.buffer != null) o.add("screen", screenFacts(t));
            if (t.screens > 1) o.addProperty("screens", t.screens);
            return o;
        }

        private static JsonObject screenFacts(Target t) {
            JsonObject s = new JsonObject();
            if (!t.parts.isEmpty()) {
                int[] at = t.parts.get(0);
                s.addProperty("x", at[0]);
                s.addProperty("y", at[1]);
                s.addProperty("z", at[2]);
                if (t.parts.size() > 1) s.addProperty("blocks", t.parts.size());
            }
            s.addProperty("width", t.buffer.getViewportWidth());
            s.addProperty("height", t.buffer.getViewportHeight());
            s.addProperty("on", t.buffer.getPowerState());
            s.addProperty("keyboard", !t.keyboards.isEmpty());
            if (!t.keyboards.isEmpty()) {
                JsonArray a = new JsonArray();
                for (int[] k : t.keyboards) a.add(J.pos(k[0], k[1], k[2]));
                s.add("keyboards", a);
            }
            return s;
        }

        static JsonObject screen(WorldServer w, int x, int y, int z) {
            Target t = resolve(w, x, y, z);
            JsonObject o = new JsonObject();
            machineFacts(o, t);
            if (t.buffer == null) {
                o.addProperty("hasScreen", false);
                return o;
            }
            o.addProperty("hasScreen", true);
            JsonObject facts = screenFacts(t);
            o.addProperty("on", facts.get("on")
                .getAsBoolean());
            o.addProperty("keyboard", !t.keyboards.isEmpty());
            // A program changes the resolution from its own thread: a row read across that moment may not exist.
            List<String> lines = null;
            int width = 0, height = 0;
            for (int attempt = 0; attempt < 4 && lines == null; attempt++) {
                width = t.buffer.getViewportWidth();
                height = t.buffer.getViewportHeight();
                try {
                    lines = rows(t.buffer, width, height);
                } catch (RuntimeException e) {
                    lines = null;
                }
            }
            o.addProperty("width", width);
            o.addProperty("height", height);
            if (lines == null) {
                o.addProperty("unreadable", true);
                lines = new ArrayList<>();
            }
            while (!lines.isEmpty() && lines.get(lines.size() - 1)
                .isEmpty()) lines.remove(lines.size() - 1);
            JsonArray a = new JsonArray();
            for (String line : lines) a.add(J.prim(line));
            o.add("lines", a);
            return o;
        }

        private static List<String> rows(li.cil.oc.api.internal.TextBuffer buffer, int width, int height) {
            List<String> lines = new ArrayList<>(height);
            StringBuilder sb = new StringBuilder(width);
            for (int row = 0; row < height; row++) {
                sb.setLength(0);
                for (int col = 0; col < width; col++) {
                    char c = buffer.get(col, row);
                    sb.append(c < ' ' ? ' ' : c);
                }
                int end = sb.length();
                while (end > 0 && sb.charAt(end - 1) == ' ') end--;
                lines.add(sb.substring(0, end));
            }
            return lines;
        }

        // ------------------------------------------------------------------ files

        /** One file system a machine sees. */
        private static final class Disk {

            String address;
            li.cil.oc.api.fs.FileSystem fs;
            String label;
            /** Where OpenOS mounts it besides the root, as far as can be told; null when it cannot. */
            String mount;
            boolean root;
        }

        private static List<Disk> disks(li.cil.oc.api.machine.Machine m) {
            List<Disk> out = new ArrayList<>();
            li.cil.oc.api.network.Node node = m.node();
            li.cil.oc.api.network.Network net = node == null ? null : node.network();
            if (net == null) return out;
            String tmp = m.tmpAddress();
            String boot = null;
            Map<String, String> components = components(m);
            for (Map.Entry<String, String> c : components.entrySet()) {
                if ("eeprom".equals(c.getValue())) {
                    // The BIOS keeps the address of the disk it booted from in the EEPROM's data.
                    Object data = call(hostOf(net.node(c.getKey())), "volatileData");
                    if (data instanceof byte[]) boot = new String((byte[]) data, StandardCharsets.UTF_8).trim();
                }
            }
            for (Map.Entry<String, String> c : components.entrySet()) {
                if (!"filesystem".equals(c.getValue())) continue;
                Object host = hostOf(net.node(c.getKey()));
                Object fs = call(host, "fileSystem");
                if (!(fs instanceof li.cil.oc.api.fs.FileSystem)) continue;
                Disk d = new Disk();
                d.address = c.getKey();
                d.fs = (li.cil.oc.api.fs.FileSystem) fs;
                Object label = call(host, "label");
                if (label instanceof li.cil.oc.api.fs.Label) d.label = ((li.cil.oc.api.fs.Label) label).getLabel();
                out.add(d);
            }
            List<Disk> real = new ArrayList<>();
            for (Disk d : out) {
                if (d.address.equals(tmp)) {
                    d.mount = "/tmp";
                } else {
                    real.add(d);
                }
            }
            for (Disk d : real) {
                // OpenOS mounts each disk under /mnt by the first three characters of its address, more when two
                // disks share them; which of two such disks got the short name is not known here.
                String name = d.address.length() >= 3 ? d.address.substring(0, 3) : d.address;
                boolean shared = false;
                for (Disk other : real) shared |= other != d && other.address.startsWith(name);
                if (!shared) d.mount = "/mnt/" + name;
                d.root = d.address.equals(boot);
            }
            boolean known = false;
            for (Disk d : real) known |= d.root;
            if (!known && real.size() == 1) real.get(0).root = true;
            return out;
        }

        /** The file system a path of the computer is on, and the path inside it. */
        private static Object[] locate(Target t, String path, String fsAddress) {
            if (t.machine == null) throw RpcException.notFound("no computer is connected to this " + t.block + "; there are no files to read");
            List<String> segments;
            try {
                segments = ComputerKeys.segments(path);
            } catch (IllegalArgumentException e) {
                throw RpcException.badRequest(e.getMessage());
            }
            List<Disk> disks = disks(t.machine);
            if (disks.isEmpty()) throw RpcException.notFound("the computer sees no file system (is it switched on, with a disk in it?)");
            Disk on = null;
            String first = segments.isEmpty() ? "" : segments.get(0);
            if (fsAddress != null && !fsAddress.isEmpty()) {
                for (Disk d : disks) {
                    if (!d.address.startsWith(fsAddress)) continue;
                    if (on != null) throw RpcException.badRequest("more than one file system's address starts with " + fsAddress);
                    on = d;
                }
                if (on == null) throw RpcException.notFound("the computer sees no file system whose address starts with " + fsAddress);
            } else if (first.equals("tmp")) {
                for (Disk d : disks) if ("/tmp".equals(d.mount)) on = d;
                if (on == null) throw RpcException.notFound("the computer has no temporary file system");
                segments = segments.subList(1, segments.size());
            } else if (first.equals("mnt") && segments.size() >= 2) {
                String name = segments.get(1);
                if (name.length() >= 3) {
                    for (Disk d : disks) {
                        if ("/tmp".equals(d.mount) || !d.address.startsWith(name)) continue;
                        if (on != null) {
                            throw RpcException.badRequest("more than one file system's address starts with " + name + "; give fs with more of the address");
                        }
                        on = d;
                    }
                }
                if (on == null) throw RpcException.notFound("no file system of the computer is mounted at /mnt/" + name);
                segments = segments.subList(2, segments.size());
            } else if (first.equals("dev") || first.equals("mnt")) {
                throw RpcException
                    .notFound("/" + first + " is made up by the running system and is on no disk; computer.state lists the file systems");
            } else {
                for (Disk d : disks) if (d.root) on = d;
                if (on == null) {
                    throw RpcException
                        .notFound("which file system is / cannot be told (the EEPROM names none of them); give fs, an address from computer.state");
                }
            }
            return new Object[] { on, String.join("/", segments) };
        }

        static JsonObject read(WorldServer w, int x, int y, int z, String path, String fsAddress, long offset, int limit) {
            Target t = resolve(w, x, y, z);
            Object[] where = locate(t, path, fsAddress);
            Disk disk = (Disk) where[0];
            String inside = (String) where[1];
            int want = Math.max(1, Math.min(READ_MAX, limit));
            long from = Math.max(0, offset);
            JsonObject o = new JsonObject();
            o.addProperty("path", path);
            o.addProperty("fs", disk.address);
            byte[] bytes = new byte[want];
            int got = 0;
            long size;
            synchronized (disk.fs) {
                if (!disk.fs.exists(inside)) throw RpcException.notFound("no such file on the computer: " + path);
                if (disk.fs.isDirectory(inside)) throw RpcException.badRequest(path + " is a directory; computer.list lists it");
                size = disk.fs.size(inside);
                if (from < size) {
                    li.cil.oc.api.fs.Handle handle = null;
                    try {
                        handle = disk.fs.getHandle(disk.fs.open(inside, li.cil.oc.api.fs.Mode.Read));
                        if (handle == null) throw new java.io.IOException("the file could not be opened");
                        if (from > 0) handle.seek(from);
                        while (got < want) {
                            // read() fills the array it is given from its start.
                            byte[] part = new byte[want - got];
                            int n = handle.read(part);
                            if (n <= 0) break;
                            System.arraycopy(part, 0, bytes, got, n);
                            got += n;
                        }
                    } catch (java.io.IOException e) {
                        throw new RpcException("io_error", "the file could not be read: " + e.getMessage());
                    } finally {
                        if (handle != null) handle.close();
                    }
                }
            }
            boolean atEnd = from + got >= size;
            int whole = atEnd ? got : ComputerKeys.wholeCharacters(bytes, got);
            if (whole == 0 && got > 0) whole = got;
            String text;
            boolean valid = true;
            try {
                text = StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(bytes, 0, whole))
                    .toString();
            } catch (CharacterCodingException e) {
                valid = false;
                text = new String(bytes, 0, whole, StandardCharsets.UTF_8);
            }
            o.addProperty("size", size);
            o.addProperty("offset", from);
            o.addProperty("bytes", whole);
            o.addProperty("text", text);
            if (!valid) o.addProperty("utf8", false);
            boolean eof = from + whole >= size;
            o.addProperty("eof", eof);
            if (!eof) o.addProperty("next", from + whole);
            return o;
        }

        static JsonObject list(WorldServer w, int x, int y, int z, String path, String fsAddress, int offset, int limit) {
            Target t = resolve(w, x, y, z);
            Object[] where = locate(t, path, fsAddress);
            Disk disk = (Disk) where[0];
            String inside = (String) where[1];
            int want = Math.max(1, Math.min(LIST_MAX, limit));
            int from = Math.max(0, offset);
            JsonObject o = new JsonObject();
            o.addProperty("path", path);
            o.addProperty("fs", disk.address);
            JsonArray entries = new JsonArray();
            synchronized (disk.fs) {
                if (!disk.fs.exists(inside)) throw RpcException.notFound("no such directory on the computer: " + path);
                if (!disk.fs.isDirectory(inside)) throw RpcException.badRequest(path + " is a file; computer.read reads it");
                String[] names;
                try {
                    names = disk.fs.list(inside);
                } catch (RuntimeException e) {
                    names = null;
                }
                if (names == null) names = new String[0];
                Arrays.sort(names);
                o.addProperty("total", names.length);
                o.addProperty("offset", from);
                for (int i = from; i < names.length && i < from + want; i++) {
                    String name = names[i];
                    boolean dir = name.endsWith("/");
                    if (dir) name = name.substring(0, name.length() - 1);
                    String child = inside.isEmpty() ? name : inside + "/" + name;
                    JsonObject e = new JsonObject();
                    e.addProperty("name", name);
                    if (dir) {
                        e.addProperty("dir", true);
                    } else {
                        e.addProperty("size", disk.fs.size(child));
                    }
                    entries.add(e);
                }
                o.addProperty("more", Math.max(0, names.length - from - entries.size()));
            }
            o.add("entries", entries);
            return o;
        }

        // ------------------------------------------------------------------ waiting

        /** One wait for a file, asked every tick until it has its answer. */
        static final class Wait {

            private final WorldServer world;
            private final int dim;
            private final li.cil.oc.api.machine.Machine machine;
            private final Disk disk;
            private final String inside;
            private final long size;
            private final long timeoutMs;
            private final long started = System.nanoTime();
            private double upTime;

            Wait(WorldServer world, li.cil.oc.api.machine.Machine machine, Disk disk, String inside, long size, long timeoutMs) {
                this.world = world;
                this.dim = world.provider.dimensionId;
                this.machine = machine;
                this.disk = disk;
                this.inside = inside;
                this.size = size;
                this.timeoutMs = timeoutMs;
                this.upTime = machine.upTime();
            }

            /** The answer, or null while nothing has happened and there is time left. */
            JsonObject poll() {
                long waited = (System.nanoTime() - started) / 1_000_000L;
                // A computer whose chunk is unloaded stands still with its files; the objects held here are then
                // no longer the ones it goes on with.
                li.cil.oc.api.machine.MachineHost host = machine.host();
                if (net.minecraftforge.common.DimensionManager.getWorld(dim) != world || (host != null && !world
                    .blockExists((int) Math.floor(host.xPosition()), (int) Math.floor(host.yPosition()), (int) Math.floor(host.zPosition())))) {
                    return answer("unloaded", waited, false, -1);
                }
                double up = machine.upTime();
                if (!machine.isRunning() || up < upTime) return answer("stopped", waited, machine.isRunning(), -1);
                upTime = up;
                long have = -1;
                synchronized (disk.fs) {
                    if (disk.fs.exists(inside) && !disk.fs.isDirectory(inside)) have = disk.fs.size(inside);
                }
                if (have >= 0 && (size < 0 || have == size)) return answer("found", waited, true, have);
                return waited >= timeoutMs ? answer("timeout", waited, true, have) : null;
            }

            private JsonObject answer(String reason, long waited, boolean running, long have) {
                JsonObject o = new JsonObject();
                o.addProperty("reason", reason);
                o.addProperty("waited", waited);
                if (!"unloaded".equals(reason)) {
                    o.addProperty("running", running);
                    String error = machine.lastError();
                    if (error != null && !error.isEmpty()) o.addProperty("error", error);
                }
                if (have >= 0) o.addProperty("size", have);
                return o;
            }
        }

        static Wait await(WorldServer w, int x, int y, int z, String path, String fsAddress, long size, long timeoutMs) {
            Target t = resolve(w, x, y, z);
            Object[] where = locate(t, path, fsAddress);
            return new Wait(w, t.machine, (Disk) where[0], (String) where[1], size, timeoutMs);
        }

        // ------------------------------------------------------------------ acting

        private static double distanceSq(EntityPlayerMP p, int[] at) {
            // As the mod measures it: from the player's feet to the middle of the block.
            return p.getDistanceSq(at[0] + 0.5, at[1] + 0.5, at[2] + 0.5);
        }

        /**
         * What has to hold before a player can send anything to a computer: its screen opens only with a keyboard
         * on it and from within arm's reach, the keyboard and the screen take input only from close by, and a
         * computer with a list of users only from them.
         */
        private static Target usable(Bot bot, int x, int y, int z) {
            EntityPlayerMP p = bot.player();
            if (!bot.tasks.idle()) throw new RpcException("busy", "a task is running; a computer is used while the bot is idle");
            Target t = resolve(bot.world(), x, y, z);
            if (t.buffer == null) {
                throw new RpcException("no_screen", t.machine == null ? "this keyboard is on no screen" : "the computer has no screen connected");
            }
            if (t.keyboards.isEmpty()) {
                throw new RpcException("no_keyboard", "no keyboard is attached to the screen; without one the screen takes no input");
            }
            List<int[]> touch = new ArrayList<>(t.parts);
            touch.addAll(t.keyboards);
            boolean reach = false;
            int[] nearest = touch.get(0);
            for (int[] at : touch) {
                reach |= p.worldObj.blockExists(at[0], at[1], at[2]) && Reach.canReach(p, at[0], at[1], at[2]);
                if (distanceSq(p, at) < distanceSq(p, nearest)) nearest = at;
            }
            boolean keyboardNear = false;
            for (int[] k : t.keyboards) keyboardNear |= distanceSq(p, k) <= USE_RANGE_SQ;
            boolean screenNear = t.parts.isEmpty();
            for (int[] s : t.parts) screenNear |= distanceSq(p, s) <= USE_RANGE_SQ;
            if (!reach || !keyboardNear || !screenNear) {
                int[] k = t.keyboards.get(0);
                throw new RpcException(
                    "out_of_reach",
                    "the computer's screen and keyboard are out of reach; go next to the keyboard at " + k[0] + "," + k[1] + "," + k[2] + " first");
            }
            if (t.machine == null || !t.machine.isRunning()) {
                String error = t.machine == null ? null : t.machine.lastError();
                throw new RpcException(
                    "not_running",
                    (t.machine == null ? "no computer is connected to this screen" : "the computer is switched off")
                        + (error == null || error.isEmpty() ? "" : " (its last error: " + error + ")")
                        + "; nothing was sent, since a computer that is not running takes no input");
            }
            if (!t.machine.canInteract(p.getCommandSenderName())) {
                throw RpcException.denied("the computer has a list of users and " + p.getCommandSenderName() + " is not on it; nothing was sent");
            }
            if (p.openContainer != p.inventoryContainer) bot.conn()
                .closeWindow();
            Motion.face(p, nearest[0] + 0.5, nearest[1] + 0.5, nearest[2] + 0.5);
            return t;
        }

        static JsonObject input(Bot bot, int x, int y, int z, String text, String paste, List<String> keys) {
            boolean hasText = text != null && !text.isEmpty();
            boolean hasPaste = paste != null && !paste.isEmpty();
            boolean hasKeys = keys != null && !keys.isEmpty();
            if (!hasText && !hasPaste && !hasKeys) throw RpcException.badRequest("give text, paste or keys");
            List<ComputerKeys.Stroke> typed = new ArrayList<>();
            List<ComputerKeys.Stroke> pressed = new ArrayList<>();
            try {
                if (hasText) typed = ComputerKeys.type(text);
                if (hasKeys) for (String key : keys) pressed.addAll(ComputerKeys.chord(key));
            } catch (IllegalArgumentException e) {
                throw RpcException.badRequest(e.getMessage());
            }
            int queue = intSetting("maxSignalQueueSize", 256);
            int signals = typed.size() + pressed.size();
            int pasteSignals = 0;
            if (hasPaste) {
                int most = intSetting("maxClipboardLength", 65536);
                if (paste.length() > most) throw RpcException.tooLarge("a paste carries at most " + most + " characters; this one has " + paste.length());
                if (Boolean.TRUE.equals(setting("enableClipboardBatching"))) {
                    int batch = Math.max(1, intSetting("clipboardBatchSize", 256));
                    pasteSignals = (paste.length() + batch - 1) / batch;
                } else {
                    // One signal for each line, as the keyboard splits it.
                    pasteSignals = 1;
                    for (int i = 0; i < paste.length() - 1; i++) if (paste.charAt(i) == '\n') pasteSignals++;
                }
                signals += pasteSignals;
            }
            if (signals > queue) {
                throw RpcException.tooLarge(
                    "this is " + signals + " signals (one for each key going down or up and for each pasted line) and the computer queues at most "
                        + queue + ", dropping the rest unseen; send less at a time");
            }
            Target t = usable(bot, x, y, z);
            EntityPlayerMP p = bot.player();
            for (ComputerKeys.Stroke s : typed) send(t.buffer, s, p);
            if (hasPaste) t.buffer.clipboard(paste, p);
            for (ComputerKeys.Stroke s : pressed) send(t.buffer, s, p);
            JsonObject o = new JsonObject();
            JsonObject sent = new JsonObject();
            if (hasText) sent.addProperty("text", text.length());
            if (hasPaste) {
                sent.addProperty("paste", paste.length());
                sent.addProperty("pasteSignals", pasteSignals);
            }
            if (hasKeys) {
                JsonArray a = new JsonArray();
                for (String key : keys) a.add(J.prim(key));
                sent.add("keys", a);
            }
            o.add("sent", sent);
            o.addProperty("signals", signals);
            o.addProperty("queue", queue);
            return o;
        }

        private static void send(li.cil.oc.api.internal.TextBuffer buffer, ComputerKeys.Stroke s, EntityPlayerMP p) {
            if (s.down) {
                buffer.keyDown(s.character, s.code, p);
            } else {
                buffer.keyUp(s.character, s.code, p);
            }
        }

        static JsonObject drop(Bot bot, int x, int y, int z, String name, String content) {
            String problem = ComputerKeys.dropNameProblem(name, intSetting("maxDropFileNameLength", 128));
            if (problem != null) throw RpcException.badRequest(problem);
            byte[] bytes = (content == null ? "" : content).getBytes(StandardCharsets.UTF_8);
            int most = intSetting("maxDropFileSize", 65536);
            if (bytes.length > most) throw RpcException.tooLarge("a dropped file carries at most " + most + " bytes; this one has " + bytes.length);
            Target t = usable(bot, x, y, z);
            t.buffer.dropFile(name, bytes, bot.player());
            JsonObject o = new JsonObject();
            o.addProperty("name", name);
            o.addProperty("bytes", bytes.length);
            return o;
        }
    }
}
