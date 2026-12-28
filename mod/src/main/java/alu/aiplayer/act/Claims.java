package alu.aiplayer.act;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;

import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.inventory.IInventory;
import net.minecraft.item.Item;
import net.minecraft.item.ItemStack;
import net.minecraft.server.MinecraftServer;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.world.World;
import net.minecraft.world.WorldServer;
import net.minecraft.world.chunk.Chunk;
import net.minecraftforge.common.DimensionManager;

import com.google.gson.JsonObject;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.BotManager;
import alu.aiplayer.queue.BlockQueue;
import alu.aiplayer.queue.BlockQueue.Key;
import alu.aiplayer.util.J;

/**
 * The server's one {@link BlockQueue}, and what ties it to the game: which block a claim on a bus or hatch belongs
 * to, which players have which block's screen open, which bots hold a screen they opened while idle, and what the
 * machines with a batch left in them are doing.
 * <p>
 * It changes nothing in the world and refuses nobody: it is where a bot learns that it is not its turn.
 */
public final class Claims {

    private Claims() {}

    /** How long after a click a screen may take to appear and still be that block's. */
    private static final int OPENS_WITHIN = 10;
    /** How long a bot's screen may take to appear before the bot is taken not to have one. */
    private static final int SCREEN_GRACE = 40;
    /** How often the machines with a batch left in them are looked at, in ticks. */
    private static final int WATCH_EVERY = 20;

    private static BlockQueue queue = new BlockQueue();
    private static long now;

    /** The block whose screen a bot opened while idle, and when. */
    private static final Map<String, long[]> BOT_SCREENS = new HashMap<>();
    private static final Map<String, Key> BOT_SCREEN_KEYS = new HashMap<>();
    /** The block each player last right-clicked: {dim, x, y, z, tick}. */
    private static final Map<String, long[]> CLICKS = new HashMap<>();
    /** The block whose screen each player has open; {@link #NO_BLOCK} for a screen that is no block's. */
    private static final Map<String, Key> PLAYER_SCREENS = new HashMap<>();
    private static final Key NO_BLOCK = new Key(Integer.MIN_VALUE, 0, 0, 0);
    /** What a machine this mod cannot read held when it was last looked at, to tell whether it is working. */
    private static final Map<Key, Long> PRINTS = new HashMap<>();

    /** A new server run starts with nobody at anything. */
    public static void reset() {
        queue = new BlockQueue();
        now = 0;
        BOT_SCREENS.clear();
        BOT_SCREEN_KEYS.clear();
        CLICKS.clear();
        PLAYER_SCREENS.clear();
        PRINTS.clear();
    }

    public static BlockQueue queue() {
        return queue;
    }

    /** The server's tick count, as the queue is told the time. */
    public static long now() {
        return now;
    }

    // ---- which block a claim is kept at -----------------------------------------------------------------------

    /**
     * The block a claim on this one is kept at: for a bus or hatch of a multiblock its controller, anything else
     * itself. A controller met here is asked for its buses and hatches, so that they stand for it from then on.
     */
    public static Key key(World w, int x, int y, int z) {
        Key k = new Key(w.provider.dimensionId, x, y, z);
        if (!w.blockExists(x, y, z)) return queue.of(k);
        TileEntity te = w.getTileEntity(x, y, z);
        try {
            if (Machines.isMultiblock(te)) {
                cover(k, te);
            } else if (Machines.portKind(te) != null) {
                Key known = queue.isPart(k) ? queue.of(k) : null;
                TileEntity controller = known == null || !w.blockExists(known.x, known.y, known.z) ? null : w.getTileEntity(known.x, known.y, known.z);
                if (controller != null && Machines.isMultiblock(controller)) cover(known, controller);
                else coverNear(w, te);
            }
        } catch (Throwable t) {
            // A multiblock that cannot be read is used block by block.
        }
        return queue.of(k);
    }

    private static void cover(Key controller, TileEntity te) {
        List<Key> its = new ArrayList<>();
        for (TileEntity port : Machines.ports(te)) its.add(new Key(controller.dim, port.xCoord, port.yCoord, port.zCoord));
        queue.cover(controller, its);
    }

    /** Asks the controllers in the chunks around a bus or hatch for their parts: one of them may own it. */
    private static void coverNear(World w, TileEntity part) {
        int cx = part.xCoord >> 4, cz = part.zCoord >> 4;
        for (int dx = -1; dx <= 1; dx++) for (int dz = -1; dz <= 1; dz++) {
            if (!w.getChunkProvider().chunkExists(cx + dx, cz + dz)) continue;
            Chunk chunk = w.getChunkFromChunkCoords(cx + dx, cz + dz);
            for (Object o : new ArrayList<Object>(chunk.chunkTileEntityMap.values())) {
                if (o instanceof TileEntity te && !te.isInvalid() && Machines.isMultiblock(te)) {
                    cover(new Key(w.provider.dimensionId, te.xCoord, te.yCoord, te.zCoord), te);
                }
            }
        }
    }

    // ---- reading it -------------------------------------------------------------------------------------------

    /** Who holds the block and who waits, as {@link BlockQueue#view} gives it; null when nobody does. */
    public static JsonObject view(World w, int x, int y, int z) {
        return queue.view(key(w, x, y, z), now);
    }

    /** The same for a block already known not to be a part of a multiblock: no controller is looked for. */
    public static JsonObject viewAt(World w, int x, int y, int z) {
        return queue.view(new Key(w.provider.dimensionId, x, y, z), now);
    }

    // ---- bots with a screen open while idle -------------------------------------------------------------------

    /** The bot opened this block's screen with no task running: it holds the block until the screen closes. */
    public static void screenOpened(Bot bot, Key k) {
        screenClosed(bot);
        BOT_SCREEN_KEYS.put(bot.name, k);
        BOT_SCREENS.put(bot.name, new long[] { now });
    }

    /** The bot's screen closed, or it never opened. */
    public static void screenClosed(Bot bot) {
        BOT_SCREENS.remove(bot.name);
        Key k = BOT_SCREEN_KEYS.remove(bot.name);
        if (k == null) return;
        queue.leave(k, bot.name);
        settle(k);
    }

    /** A task of the bot ended: it is at none of the blocks it worked, and waits for none. */
    public static void taskEnded(Bot bot) {
        bot.turn = null;
        queue.leaveAll(bot.name, Turn.TASK);
    }

    /** The bot died, logged out or lost its brain: everything it held or waited for is free. */
    public static void gone(String bot) {
        BOT_SCREENS.remove(bot);
        BOT_SCREEN_KEYS.remove(bot);
        queue.drop(bot);
    }

    public static void renamed(String was, String name) {
        queue.rename(was, name);
        long[] since = BOT_SCREENS.remove(was);
        Key k = BOT_SCREEN_KEYS.remove(was);
        if (since != null && k != null) {
            BOT_SCREENS.put(name, since);
            BOT_SCREEN_KEYS.put(name, k);
        }
    }

    // ---- players ----------------------------------------------------------------------------------------------

    /** A player right-clicked a block: a screen that opens right after is that block's. */
    public static void playerClicked(EntityPlayer p, int x, int y, int z) {
        // Sneaking with something in hand uses the thing, not the block.
        if (p.isSneaking() && p.getCurrentEquippedItem() != null) return;
        CLICKS.put(p.getCommandSenderName(), new long[] { p.dimension, x, y, z, now });
    }

    private static void tickPlayers(BotManager bots) {
        Set<String> online = new HashSet<>();
        for (Object o : MinecraftServer.getServer().getConfigurationManager().playerEntityList) {
            EntityPlayerMP p = (EntityPlayerMP) o;
            if (bots.isBot(p)) continue;
            String name = p.getCommandSenderName();
            online.add(name);
            boolean open = p.openContainer != null && p.openContainer != p.inventoryContainer;
            if (open && !PLAYER_SCREENS.containsKey(name)) {
                long[] click = CLICKS.get(name);
                Key k = NO_BLOCK;
                if (click != null && click[0] == p.dimension && now - click[4] <= OPENS_WITHIN) {
                    k = key(p.worldObj, (int) click[1], (int) click[2], (int) click[3]);
                    queue.playerOpened(k, name, now);
                }
                PLAYER_SCREENS.put(name, k);
            } else if (!open && PLAYER_SCREENS.containsKey(name)) {
                playerClosed(name);
            }
        }
        if (PLAYER_SCREENS.size() > online.size() || !online.containsAll(PLAYER_SCREENS.keySet())) {
            for (String name : new ArrayList<>(PLAYER_SCREENS.keySet())) if (!online.contains(name)) playerClosed(name);
        }
        CLICKS.keySet().retainAll(online);
    }

    private static void playerClosed(String name) {
        Key k = PLAYER_SCREENS.remove(name);
        if (k != null && k != NO_BLOCK) queue.playerClosed(k, name);
    }

    // ---- every tick -------------------------------------------------------------------------------------------

    public static void tick(BotManager bots) {
        now++;
        try {
            tickPlayers(bots);
            for (Iterator<Map.Entry<String, long[]>> i = BOT_SCREENS.entrySet().iterator(); i.hasNext();) {
                Map.Entry<String, long[]> e = i.next();
                Bot bot = bots.find(e.getKey());
                boolean open = bot != null && bot.online() && bot.screenOpen();
                if (open || (bot != null && bot.online() && now - e.getValue()[0] <= SCREEN_GRACE)) continue;
                i.remove();
                Key k = BOT_SCREEN_KEYS.remove(e.getKey());
                if (k != null) {
                    queue.leave(k, e.getKey());
                    settle(k);
                }
            }
            if (now % WATCH_EVERY == 0) for (Key k : queue.watched()) watch(k);
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Keeping track of who uses which block failed this tick", t);
        }
    }

    /** Looks at a machine with a batch left in it, or with products of a lapsed claim. */
    private static void watch(Key k) {
        WorldServer w = DimensionManager.getWorld(k.dim);
        if (w == null || !w.blockExists(k.x, k.y, k.z)) return;
        TileEntity te = w.getTileEntity(k.x, k.y, k.z);
        if (te == null) {
            queue.forget(k);
            PRINTS.remove(k);
            return;
        }
        boolean[] state = state(k, te);
        if (queue.observe(k, state[0], state[1], now) != null) PRINTS.remove(k);
    }

    /**
     * The holder was at its machine: when the batch is done and nothing of it is left there, the claim ends now
     * instead of at the next look.
     */
    public static void settle(Key k) {
        WorldServer w = DimensionManager.getWorld(k.dim);
        if (w == null || !w.blockExists(k.x, k.y, k.z)) return;
        TileEntity te = w.getTileEntity(k.x, k.y, k.z);
        if (te == null) return;
        try {
            boolean[] state = state(k, te);
            if (state[0] || state[1]) return;
        } catch (Throwable t) {
            return;
        }
        queue.collected(k);
        PRINTS.remove(k);
    }

    /**
     * {works, holds}: whether the machine runs a recipe now, and whether anything is in its input or output slots
     * (a multiblock: in its input and output buses). A machine this mod cannot read works while what it holds
     * changes from one look to the next, and holds whatever is in it.
     */
    private static boolean[] state(Key k, TileEntity te) {
        if (Machines.isRunnable(te)) {
            boolean holds = holds(te, Machines.inputSlots(te)) || holds(te, Machines.outputSlots(te)) || Machines.holdsOutputFluid(te);
            if (Machines.isMultiblock(te)) {
                for (TileEntity port : Machines.ports(te)) {
                    String kind = Machines.portKind(port);
                    if ("input bus".equals(kind)) holds |= holds(port, Machines.inputSlots(port));
                    else if ("output bus".equals(kind)) holds |= holds(port, Machines.outputSlots(port));
                    else if ("output hatch".equals(kind)) holds |= Machines.holdsOutputFluid(port);
                }
            }
            return new boolean[] { Machines.working(te), holds };
        }
        if (!(te instanceof IInventory inv)) return new boolean[] { false, false };
        long print = 17;
        boolean holds = false;
        for (int i = 0; i < inv.getSizeInventory(); i++) {
            ItemStack s = inv.getStackInSlot(i);
            holds |= s != null && s.stackSize > 0;
            print = print * 31 + (s == null ? 0 : (long) Item.getIdFromItem(s.getItem()) * 65536L + s.getItemDamage() * 131L + s.stackSize);
        }
        Long was = PRINTS.put(k, print);
        return new boolean[] { was != null && was != print, holds };
    }

    private static boolean holds(TileEntity te, int[] range) {
        if (range == null || !(te instanceof IInventory inv)) return false;
        for (int i = 0; i < range[1]; i++) {
            ItemStack s = inv.getStackInSlot(range[0] + i);
            if (s != null && s.stackSize > 0) return true;
        }
        return false;
    }

    /** A line for a result or an error: {x, y, z} of the block the claim is kept at, with who holds it and who waits. */
    static JsonObject described(Key k) {
        JsonObject view = queue.view(k, now);
        JsonObject o = J.pos(k.x, k.y, k.z);
        if (view != null) for (Map.Entry<String, com.google.gson.JsonElement> e : view.entrySet()) o.add(e.getKey(), e.getValue());
        return o;
    }
}
