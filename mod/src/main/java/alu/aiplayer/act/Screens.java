package alu.aiplayer.act;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.WeakHashMap;
import java.util.concurrent.ConcurrentHashMap;

import net.minecraft.entity.Entity;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.init.Blocks;
import net.minecraft.init.Items;
import net.minecraft.inventory.Container;
import net.minecraft.inventory.Slot;
import net.minecraft.item.Item;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.util.MathHelper;
import net.minecraft.util.Vec3;
import net.minecraft.world.World;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.DrawnScreen;
import alu.aiplayer.bot.ModClients;
import alu.aiplayer.bot.Motion;
import alu.aiplayer.bridge.BridgeServer;
import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.nav.Goal;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Kinds;
import alu.aiplayer.util.Names;
import alu.aiplayer.util.Reflect;
import alu.aiplayer.world.EntityView;

/**
 * A screen, used the way a player uses one: open it, look at its slots, click them, close it.
 * <p>
 * The tasks that move things (deposit, withdraw, process, craft) are ready-made ways through particular screens.
 * This is the plain thing underneath, for every screen nobody wrote a task for: whoever drives the bot can open
 * what a player could open and click what a player could click, and find out by trying. Nothing here knows which
 * mod a screen belongs to. A screen only a client draws ({@link DrawnScreen}: a sign's editor, a book) is open the
 * same way, with controls and no slots.
 */
public final class Screens {

    private Screens() {}

    /** The block whose screen each bot has open, so that what is changed through it is saved with the world. */
    private static final Map<String, int[]> AT = new ConcurrentHashMap<>();

    private static void opened(Bot bot, int[] at) {
        if (at == null) AT.remove(bot.name);
        else AT.put(bot.name, at.clone());
        // A screen that is no block's holds no block.
        if (at == null) Claims.screenClosed(bot);
    }

    private static void changed(Bot bot) {
        int[] at = AT.get(bot.name);
        if (at != null && bot.online()) ContainerSession.markChanged(bot.player().worldObj, at[0], at[1], at[2]);
    }

    /**
     * Opens the screen of a block within reach, or the one a carried item opens when used, with the click a player
     * would make chosen in full: which face of the block, where on it, sneaking or not. Some blocks open a different
     * screen depending on that (a cover on a machine's face opens its own when the face is sneak-clicked).
     * <p>
     * A block is used in turns ({@link Turn}): when it is someone else's, the answer waits in line for up to
     * {@code waitMs} and is then {open: false, waiting: {x, y, z, place, holder?, players?, waiting?, text}}; the
     * bot keeps its place by asking again. With no time to wait the answer is the error {@code block_busy}, at once.
     * Once the screen is open the block is the bot's until the screen closes.
     */
    public static BridgeServer.Later opening(Bot bot, int[] at, ItemFilter item, int side, float[] hit, boolean sneak, int waitMs) {
        return opening(bot, at, item, side, hit, sneak, waitMs, waitMs <= 0, 0);
    }

    public static BridgeServer.Later opening(Bot bot, int[] at, ItemFilter item, int side, float[] hit, boolean sneak,
        int waitMs, boolean failIfBusy, int walkMs) {
        JsonObject closedBefore = begin(bot);
        boolean plain = at == null || (item == null && side < 0 && hit == null && !sneak);
        Turn turn = at == null ? null : new Turn(bot, at, Turn.SCREEN, failIfBusy);
        try {
            if (item != null && !hasItem(bot, item)) throw new RpcException("no_material", "the bot carries no such item");
            if (failIfBusy && turn != null && !turn.free()) throw new RpcException(Turn.BUSY, turn.refusal);
        } catch (RpcException e) {
            throw afterClosing(e, closedBefore);
        }
        long start = System.currentTimeMillis();
        long walkUntil = start + Math.max(0, walkMs);
        long waitUntil = start + Math.max(0, waitMs);
        String key = at == null ? null
            : "screen:" + at[0] + "," + at[1] + "," + at[2] + ":" + side + ":"
                + (hit == null ? "" : hit[0] + "," + hit[1] + "," + hit[2]);
        return new BridgeServer.Later() {

            @Override
            public JsonElement poll() throws Exception {
                try {
                    if (!bot.online()) throw RpcException.offline(bot.name + " is not in the game");
                    if (!bot.tasks.idle()) throw new RpcException("busy", "a task is running; screens are for when the bot is idle");
                    if (at != null && !canOpenBlock(bot.player(), at, side, hit, plain)) {
                        if (walkMs > 0) {
                            Approach ap = bot.approach(
                                key,
                                () -> Approach.toGoal(
                                    bot,
                                    key,
                                    blockGoal(bot.player(), at, side, hit, plain),
                                    at[0],
                                    at[2],
                                    "cannot get to where the block's screen can be opened: "));
                            if (!ap.poll(bot)) {
                                return System.currentTimeMillis() < walkUntil ? null
                                    : looked(J.obj("open", false, "walking", J.pos(at[0], at[1], at[2])), closedBefore);
                            }
                        }
                    }
                    bot.stopApproach();
                    if (turn != null) {
                        Turn.State state = turn.ask();
                        JsonObject waiting = bot.turn;
                        bot.turn = null;
                        if (state == Turn.State.REFUSED) throw new RpcException(Turn.BUSY, turn.refusal);
                        if (state == Turn.State.WAITING) {
                            return System.currentTimeMillis() < waitUntil ? null
                                : looked(J.obj("open", false, "waiting", waiting), closedBefore);
                        }
                    }
                    JsonObject screen;
                    try {
                        screen = plain ? openPlain(bot, at, item, sneak) : openAt(bot, at, item, side, hit, sneak);
                    } catch (RuntimeException e) {
                        if (turn != null) turn.leave();
                        throw e;
                    }
                    if (turn != null) {
                        Claims.screenOpened(bot, turn.key());
                        JsonObject view = Claims.queue().view(turn.key(), Claims.now());
                        // Products of a claim that lapsed are still in there, and not this bot's.
                        if (view != null && view.has("lapsed")) screen.add("lapsed", view.get("lapsed"));
                    }
                    return looked(screen, closedBefore);
                } catch (RpcException e) {
                    throw afterClosing(e, closedBefore);
                }
            }

            @Override
            public void cancel() {
                if (turn != null) turn.leave();
                bot.stopApproach();
            }
        };
    }

    /** A refusal of something the open screen was closed for, saying that it was. */
    public static RpcException afterClosing(RpcException e, JsonObject closed) {
        return closed == null || !closed.has("screen") ? e : new RpcException(e.code, e.getMessage() + "; the screen that was open (" + closed.get("screen").getAsString() + ") was closed first");
    }

    private static JsonObject openAt(Bot bot, int[] at, ItemFilter item, int side, float[] hit, boolean sneak) {
        EntityPlayerMP p = bot.player();
        reachable(p, at);
        if (side >= 0 && !Drawers.inFront(p, at[0], at[1], at[2], side)) {
            throw new RpcException("out_of_reach", "that face of the block cannot be clicked from where the bot stands; go to that side of it first");
        }
        double[] seen = seen(p, at, side, hit);
        int face = (int) seen[0];
        float[] where = { (float) seen[1], (float) seen[2], (float) seen[3] };
        Motion.face(p, at[0] + where[0], at[1] + where[1], at[2] + where[2]);
        clicking(p, sneak, () -> {
            if (item == null) {
                ContainerSession.clickEmptyHanded(bot, at[0], at[1], at[2], face, where[0], where[1], where[2]);
            } else {
                hold(bot, item);
                bot.conn().useOnBlock(at[0], at[1], at[2], face, where[0], where[1], where[2]);
            }
        });
        if (bot.clickWasRefused(at[0], at[1], at[2])) throw RpcException.denied(bot.refused("opening that"));
        opened(bot, at);
        return look(bot);
    }

    /**
     * Opens the screen a right-click on an entity opens (a villager's trades), with the item in hand or an empty
     * hand, walking up to it first when {@code walkMs > 0}.
     */
    public static JsonObject openOn(Bot bot, java.util.UUID uuid, ItemFilter item, boolean sneak) {
        JsonObject closedBefore = begin(bot);
        try {
            return looked(openEntity(bot, uuid, item, sneak), closedBefore);
        } catch (RpcException e) {
            throw afterClosing(e, closedBefore);
        }
    }

    public static BridgeServer.Later openingEntity(Bot bot, java.util.UUID uuid, int dim, ItemFilter item, boolean sneak,
        int walkMs) {
        JsonObject closedBefore = begin(bot);
        try {
            if (item != null && !hasItem(bot, item)) throw new RpcException("no_material", "the bot carries no such item");
            Approach.checkEntity(bot, uuid, dim);
        } catch (RpcException e) {
            throw afterClosing(e, closedBefore);
        }
        long walkUntil = System.currentTimeMillis() + Math.max(0, walkMs);
        String key = "screen-entity:" + uuid;
        return new BridgeServer.Later() {

            @Override
            public JsonElement poll() throws Exception {
                try {
                    if (!bot.online()) throw RpcException.offline(bot.name + " is not in the game");
                    if (!bot.tasks.idle()) throw new RpcException("busy", "a task is running; screens are for when the bot is idle");
                    Entity e = Approach.checkEntity(bot, uuid, dim);
                    if (walkMs > 0 && EntityReach.point(bot.player(), e, false) == null) {
                        Approach ap = bot.approach(key, () -> Approach.toEntity(bot, key, uuid, dim));
                        if (!ap.poll(bot)) {
                            return System.currentTimeMillis() < walkUntil ? null
                                : looked(
                                    J.obj(
                                        "open",
                                        false,
                                        "walking",
                                        J.pos(MathHelper.floor_double(e.posX), MathHelper.floor_double(e.posY), MathHelper.floor_double(e.posZ))),
                                    closedBefore);
                        }
                    }
                    bot.stopApproach();
                    return looked(openEntity(bot, uuid, item, sneak), closedBefore);
                } catch (RpcException e) {
                    throw afterClosing(e, closedBefore);
                }
            }

            @Override
            public void cancel() {
                bot.stopApproach();
            }
        };
    }

    private static JsonObject openEntity(Bot bot, java.util.UUID uuid, ItemFilter item, boolean sneak) {
        EntityPlayerMP p = bot.player();
        Entity e = EntityView.find(bot.world(), uuid);
        if (e == null || !e.isEntityAlive()) throw new RpcException("not_found", "no such entity is loaded and alive in the bot's dimension");
        if (e == p || !e.canBeCollidedWith()) throw RpcException.badRequest("a player's crosshair cannot target that entity");
        Vec3 point = EntityReach.point(p, e, false);
        if (point == null) throw new RpcException("out_of_reach", "the entity is out of reach or out of sight; go next to it first");
        if (item != null) hold(bot, item);
        else if (!Inventories.holdNothing(bot)) throw new RpcException("inventory_full", "cannot make an empty hand");
        Motion.face(p, point.xCoord, point.yCoord, point.zCoord);
        JsonObject[] receipt = new JsonObject[1];
        clicking(p, sneak, () -> receipt[0] = bot.conn().useOnEntity(e, false));
        if (J.bool(receipt[0], "denied", false)) throw RpcException.denied("the click on the entity was canceled by server protection or another mod");
        opened(bot, null);
        return look(bot);
    }

    /** Before a click that opens a screen: the bot is idle, and the screen it had open is closed; what that was, or null. */
    private static JsonObject begin(Bot bot) {
        if (!bot.tasks.idle()) throw new RpcException("busy", "a task is running; screens are for when the bot is idle");
        return putAway(bot);
    }

    /** The screen as it is now, with the screen that was closed to open it. */
    private static JsonObject looked(JsonObject screen, JsonObject closedBefore) {
        if (closedBefore != null) screen.add("closedScreen", closedBefore);
        return screen;
    }

    private static void reachable(EntityPlayerMP p, int[] at) {
        if (!p.worldObj.blockExists(at[0], at[1], at[2]) || !Reach.canReach(p, at[0], at[1], at[2])) {
            throw new RpcException("out_of_reach", "the block is out of reach; go next to it first");
        }
    }

    /**
     * The point of the block the click lands on, {face, x, y, z}: one the bot sees, as a player clicks what the
     * crosshair is on. out_of_reach when something stands between the bot and every such point.
     */
    private static double[] seen(EntityPlayerMP p, int[] at, int side, float[] hit) {
        double[] seen = Sight.lookPoint(p, at[0], at[1], at[2], side, hit, false);
        if (seen != null) return seen;
        throw new RpcException("out_of_reach", (hit != null ? "that point of the block" : side >= 0 ? "that face of the block" : "no face of the block")
            + (hit == null && side < 0 ? " can" : " cannot") + " be seen from where the bot stands: something stands between them. Go to where it is in plain view first");
    }

    /** Clicks, sneaking when asked to and standing as before afterwards. */
    private static void clicking(EntityPlayerMP p, boolean sneak, Runnable click) {
        boolean was = p.isSneaking();
        if (sneak) p.setSneaking(true);
        try {
            click.run();
        } finally {
            if (sneak) p.setSneaking(was);
        }
    }

    private static boolean hasItem(Bot bot, ItemFilter item) {
        for (int i = 0; i < Inventories.CARRY_SLOTS; i++) {
            ItemStack s = bot.player().inventory.mainInventory[i];
            if (s != null && item.matches(s)) return true;
        }
        return false;
    }

    private static int preferredSide(EntityPlayerMP p, int[] at, int side, boolean plain) {
        if (side >= 0 || !plain || !p.worldObj.blockExists(at[0], at[1], at[2])) return side;
        int term = MeNetworks.terminalSide(p.worldObj.getTileEntity(at[0], at[1], at[2]), p);
        return term >= 2 ? term : -1;
    }

    private static boolean canOpenBlock(EntityPlayerMP p, int[] at, int side, float[] hit, boolean plain) {
        if (!p.worldObj.blockExists(at[0], at[1], at[2]) || !Reach.canReach(p, at[0], at[1], at[2])) return false;
        int aim = preferredSide(p, at, side, plain);
        if (aim >= 0 && !Drawers.inFront(p, at[0], at[1], at[2], aim)) return false;
        return Sight.lookPoint(p, at[0], at[1], at[2], aim, hit, false) != null;
    }

    private static boolean inFrontEye(double ex, double ey, double ez, int bx, int by, int bz, int side) {
        return switch (side) {
            case 0 -> ey < by;
            case 1 -> ey > by + 1;
            case 2 -> ez < bz;
            case 3 -> ez > bz + 1;
            case 4 -> ex < bx;
            case 5 -> ex > bx + 1;
            default -> true;
        };
    }

    private static double[] faceMiddle(int face) {
        return switch (face) {
            case 0 -> new double[] { 0.5, 0.0, 0.5 };
            case 1 -> new double[] { 0.5, 1.0, 0.5 };
            case 2 -> new double[] { 0.5, 0.5, 0.0 };
            case 3 -> new double[] { 0.5, 0.5, 1.0 };
            case 4 -> new double[] { 0.0, 0.5, 0.5 };
            default -> new double[] { 1.0, 0.5, 0.5 };
        };
    }

    private static Goal blockGoal(final EntityPlayerMP p, final int[] at, final int side, final float[] hit,
        final boolean plain) {
        final World w = p.worldObj;
        final int aim = preferredSide(p, at, side, plain);
        final int[] faces = aim >= 0 ? new int[] { aim } : new int[] { 1, 2, 3, 4, 5, 0 };
        return new Goal.Beside(at[0], at[1], at[2]) {

            @Override
            public boolean reached(EntityPlayerMP who) {
                return canOpenBlock(who, at, side, hit, plain);
            }

            @Override
            protected boolean from(int sx, int sy, int sz) {
                double ex = sx + 0.5, ey = sy + Reach.EYE_HEIGHT, ez = sz + 0.5;
                if (!Reach.canPlanReachFrom(ex, sy, ez, at[0], at[1], at[2])) return false;
                if (aim >= 0 && !inFrontEye(ex, ey, ez, at[0], at[1], at[2], aim)) return false;
                for (int face : faces) {
                    double[] pt = hit != null ? new double[] { hit[0], hit[1], hit[2] } : faceMiddle(face);
                    if (Sight.sees(w, ex, ey, ez, at[0], at[1], at[2], face, pt, Reach.PLANNING_REACH, false)) return true;
                }
                return false;
            }
        };
    }

    private static void hold(Bot bot, ItemFilter item) {
        for (int i = 0; i < Inventories.CARRY_SLOTS; i++) {
            ItemStack s = bot.player().inventory.mainInventory[i];
            if (s != null && item.matches(s)) {
                Inventories.hold(bot, i);
                return;
            }
        }
        throw new RpcException("no_material", "the bot carries no such item");
    }

    private static JsonObject openPlain(Bot bot, int[] at, ItemFilter item, boolean sneak) {
        EntityPlayerMP p = bot.player();
        if (item != null) {
            hold(bot, item);
            clicking(p, sneak, () -> bot.conn().useItem());
        } else {
            reachable(p, at);
            int aim = preferredSide(p, at, -1, true);
            double[] seen = aim >= 2 ? Sight.lookPoint(p, at[0], at[1], at[2], aim, null, false) : null;
            if (seen == null) seen = seen(p, at, -1, null);
            Motion.face(p, at[0] + seen[1], at[1] + seen[2], at[2] + seen[3]);
            ContainerSession.clickEmptyHanded(bot, at[0], at[1], at[2], (int) seen[0], (float) seen[1], (float) seen[2], (float) seen[3]);
            if (bot.clickWasRefused(at[0], at[1], at[2])) throw RpcException.denied(bot.refused("opening that"));
        }
        opened(bot, item != null ? null : at);
        JsonObject o = look(bot);
        if (item != null && !o.get("open")
            .getAsBoolean()) {
            // Some items open a screen only their mod's client draws: nothing will ever appear here.
            JsonObject screen = ModClients.clientScreenOf(p.inventory.getCurrentItem());
            if (screen != null) {
                o.add("clientOnly", J.obj(
                    "screen", screen.get("screen").getAsString(), "instead", screen.get("instead"),
                    "text", ModClients.clientOnlyText(screen)));
            }
        }
        return o;
    }

    /** What the open screen shows. Some screens only appear a moment after the click; then this says not open yet. */
    public static JsonObject look(Bot bot) {
        EntityPlayerMP p = bot.player();
        JsonObject o = new JsonObject();
        DrawnScreen drawn = bot.drawnScreen();
        if (drawn != null) {
            JsonArray controls = new JsonArray();
            drawn.controls(controls);
            return J.put(o, "open", true, "screen", drawn.name(), "drawn", true, "controls", controls);
        }
        Container c = p.openContainer;
        boolean open = c != null && c != p.inventoryContainer;
        o.addProperty("open", open);
        if (!open) return o;
        o.addProperty(
            "screen",
            c.getClass()
                .getSimpleName());
        JsonArray slots = new JsonArray();
        ItemStack probe = new ItemStack(Blocks.cobblestone);
        // The block whose screen this is, if it was opened on one: a GregTech machine says what each of its slots is for.
        int[] where = AT.get(bot.name);
        TileEntity block = where == null || !p.worldObj.blockExists(where[0], where[1], where[2]) ? null
            : p.worldObj.getTileEntity(where[0], where[1], where[2]);
        boolean gt = block != null && Machines.inputSlots(block) != null;
        long scanUntil = System.nanoTime() + SCAN_BUDGET_NANOS;
        for (Object each : c.inventorySlots) {
            Slot s = (Slot) each;
            JsonObject j = J.obj("slot", s.slotNumber);
            ItemStack shown = s.getStack();
            boolean own = ContainerSession.isOwnSlot(p, s);
            if (own) j.addProperty("own", true);
            if (shown != null) j.add("item", Names.describe(shown));
            if (!own) {
                // Where the screen draws it (pixels from its top left corner) and what kind of slot its code made it:
                // a player reads a screen by its layout, and the kind's name often says what the slot is for.
                // (Screens that lay their slots out themselves, GregTech's among them, leave these at a stand-in value.)
                if (Math.abs(s.xDisplayPosition) < 10000 && Math.abs(s.yDisplayPosition) < 10000) {
                    J.put(j, "x", s.xDisplayPosition, "y", s.yDisplayPosition);
                }
                if (s.getClass() != Slot.class) j.addProperty("class", s.getClass().getSimpleName());
                String role = null;
                if (gt && Machines.ownSlot(block, s)) {
                    // The slot's place in the machine's own inventory, and what that place is for. Slots of a cover
                    // shown on the same screen hold the cover's things; their numbers are the cover's.
                    j.addProperty("index", s.getSlotIndex());
                    role = Machines.slotRole(block, s.getSlotIndex());
                    if (role != null) j.addProperty("role", role);
                }
                if (ContainerSession.isGhostSlot(s)) j.addProperty("ghost", true);
                else if (ContainerSession.slotTakesNothing(s, shown != null ? shown : probe)) {
                    // A slot for some things only (fuel, fluid containers, tools, patterns) is told from one that takes
                    // nothing by what the bot carries, by a few things of those kinds, and failing those by the game's
                    // whole list of items: the kinds of what the bot carries that it would take are listed (maybe
                    // none), and when none fit, a few of the game's items that it takes. Going through that list has
                    // a time limit for the whole screen; a slot it ran out on is not said to take nothing.
                    JsonArray takes = shown != null ? new JsonArray() : carriedThatFit(p, s);
                    JsonArray accepts = shown != null || takes.size() > 0 || "output".equals(role) ? new JsonArray() : anyThatFit(s, scanUntil);
                    if (takes.size() > 0 || (shown == null && takesSomeKind(s)) || accepts == UNFINISHED || accepts.size() > 0) {
                        j.add("takes", takes);
                        if (accepts.size() > 0) j.add("accepts", accepts);
                    } else {
                        j.addProperty("takesNothing", true);
                    }
                }
            }
            // Empty slots of the bot's own inventory say nothing anyone needs; leave them out.
            if (own && shown == null) continue;
            slots.add(j);
        }
        J.put(o, "slots", slots, "slotCount", c.inventorySlots.size());
        // What the screen has besides slots: switches, choices, further panels, fluid slots, buttons; and the buttons
        // only a mod's client draws on it.
        ModClients.prepareScreen(bot, c);
        JsonArray controls = Controls.list(c);
        ModClients.adjustControls(bot, c, controls);
        for (JsonElement e : ModClients.controls(bot, c)) controls.add(e);
        if (controls.size() > 0) o.add("controls", controls);
        ItemStack held = p.inventory.getItemStack();
        if (held != null) o.add("cursor", Names.describe(held));
        return o;
    }

    /** One thing of each kind a slot may be kept for: fuel, a fluid container empty and full, a tool. */
    private static ItemStack[] kindProbes;

    private static boolean takesSomeKind(Slot s) {
        if (kindProbes == null) {
            List<ItemStack> probes = new ArrayList<>();
            probes.add(new ItemStack(Items.coal));
            probes.add(new ItemStack(Items.bucket));
            probes.add(new ItemStack(Items.water_bucket));
            probes.add(new ItemStack(Items.iron_pickaxe));
            Item cell = Names.item("IC2:itemCellEmpty");
            if (cell != null) probes.add(new ItemStack(cell));
            kindProbes = probes.toArray(new ItemStack[0]);
        }
        for (ItemStack probe : kindProbes) if (takes(s, probe)) return true;
        return false;
    }

    private static boolean takes(Slot s, ItemStack stack) {
        return Reflect.or(false, () -> s.isItemValid(stack));
    }

    /** One of every item the game has (each at meta 0), to ask a slot whether it takes anything at all. */
    private static ItemStack[] everyItem;

    /**
     * How long one description of a screen may spend asking its slots about the game's whole list of items. The
     * list has tens of thousands of entries and some slots answer slowly (a Forestry carpenter's box slot goes
     * through its recipes for each), and this runs on the server thread.
     */
    private static final long SCAN_BUDGET_NANOS = 5_000_000L;

    /** Stands for "the time ran out before any item fit": the slot may take something. Always empty. */
    private static final JsonArray UNFINISHED = new JsonArray();

    /**
     * What going through the list gave for a slot, kept while its screen is open: every click describes the screen
     * again, and a slot that ran out of time once is not gone through again.
     */
    private static final Map<Slot, JsonArray> FIT = new WeakHashMap<>();

    /**
     * A few of the game's items an empty slot takes, when the bot carries none: [{id, meta, name}], at most 4;
     * UNFINISHED when the screen's time for this ran out first.
     */
    private static JsonArray anyThatFit(Slot s, long until) {
        JsonArray known = FIT.get(s);
        if (known != null) return known;
        JsonArray found = scanThatFit(s, until);
        FIT.put(s, found);
        return found;
    }

    private static JsonArray scanThatFit(Slot s, long until) {
        if (System.nanoTime() > until) return UNFINISHED;
        if (everyItem == null) {
            List<ItemStack> all = new ArrayList<>();
            for (Object o : Item.itemRegistry) {
                if (o instanceof Item item) all.add(new ItemStack(item, 1, 0));
            }
            everyItem = all.toArray(new ItemStack[0]);
        }
        JsonArray out = new JsonArray();
        int asked = 0;
        for (ItemStack each : everyItem) {
            if ((++asked & 31) == 0 && System.nanoTime() > until) return out.size() > 0 ? out : UNFINISHED;
            try {
                if (!s.isItemValid(each)) continue;
                JsonObject item = Kinds.of(each);
                // A meta that names no real item of its kind shows only its untranslated key; not an example.
                if (item.get("name")
                    .getAsString()
                    .endsWith(".name")) continue;
                out.add(item);
            } catch (Throwable t) {
                continue;
            }
            if (out.size() >= 4) break;
        }
        return out;
    }

    /**
     * The kinds of thing the bot carries that a slot would take: [{id, meta, name}], at most 8. What it holds on the
     * cursor counts first: picked up to be put down somewhere, it is the one asked about.
     */
    private static JsonArray carriedThatFit(EntityPlayerMP p, Slot s) {
        JsonArray out = new JsonArray();
        Set<String> seen = new HashSet<>();
        for (int i = -1; i < Inventories.CARRY_SLOTS && out.size() < 8; i++) {
            ItemStack carried = i < 0 ? p.inventory.getItemStack() : p.inventory.mainInventory[i];
            if (carried == null || !seen.add(Names.itemId(carried.getItem()) + "/" + carried.getItemDamage())) continue;
            if (takes(s, carried)) out.add(Kinds.of(carried));
        }
        return out;
    }

    /**
     * One click on a slot: left or right button, with or without shift, exactly as the game's own screens send it.
     * What it does is up to the screen.
     */
    public static JsonObject click(Bot bot, int slot, int button, boolean shift) {
        EntityPlayerMP p = bot.player();
        Container c = open(bot);
        if (slot < 0 || slot >= c.inventorySlots.size()) throw RpcException.badRequest("the screen has no slot " + slot);
        if (button != 0 && button != 1) throw RpcException.badRequest("button is 0 (left) or 1 (right)");
        try {
            c.slotClick(slot, button, shift ? 1 : 0, p);
            c.detectAndSendChanges();
            changed(bot);
        } catch (RuntimeException e) {
            throw new RpcException("invalid", "the screen did not take that click: " + e);
        }
        return look(bot);
    }

    /**
     * Works one of the screen's controls as a click does; see {@link Controls#press}. A button only a mod's client
     * draws does what its click does in that client, which may close the screen.
     */
    public static JsonObject press(Bot bot, String panel, String key, int button, boolean shift) {
        DrawnScreen drawn = drawn(bot);
        if (drawn != null) {
            if (!drawn.press(bot, key)) throw noControl(key);
            return look(bot);
        }
        Container c = open(bot);
        if (!ModClients.pressControl(bot, c, key)) {
            Controls.press(c, panel, key, button, shift);
            c.detectAndSendChanges();
        }
        changed(bot);
        return look(bot);
    }

    private static RpcException noControl(String key) {
        return RpcException.badRequest("the screen has no such control \"" + key + "\"; screen.look lists them");
    }

    /**
     * Sets one of the screen's controls to a value; see {@link Controls#set}. {@code typed} is the value as it was
     * written, for a field that takes text (a sign's line "007" is not the number 7); null when it is not known.
     */
    public static JsonObject set(Bot bot, String panel, String key, JsonElement value, String typed) {
        DrawnScreen drawn = drawn(bot);
        if (drawn != null) {
            if (!drawn.set(bot, key, typed != null ? new JsonPrimitive(typed) : value)) throw noControl(key);
            return look(bot);
        }
        Container c = open(bot);
        if (!ModClients.setControl(bot, c, key, value, typed)) Controls.set(c, panel, key, value);
        c.detectAndSendChanges();
        changed(bot);
        return look(bot);
    }

    /** The open screen only a client draws; null when the open screen, if any, is a container's. */
    private static DrawnScreen drawn(Bot bot) {
        if (!bot.tasks.idle()) throw new RpcException("busy", "a task is running");
        return bot.drawnScreen();
    }

    private static Container open(Bot bot) {
        EntityPlayerMP p = bot.player();
        if (!bot.tasks.idle()) throw new RpcException("busy", "a task is running");
        if (bot.drawnScreen() != null) throw RpcException.badRequest("the open screen has no slots: it has only the controls screen.look lists");
        Container c = p.openContainer;
        if (c == null || c == p.inventoryContainer) throw RpcException.badRequest("no screen is open; open one first");
        return c;
    }

    /** Closes the screen. Whatever is still on the cursor goes back into the inventory, or to the ground. */
    public static JsonObject close(Bot bot) {
        JsonObject closed = J.obj("open", false);
        JsonObject was = putAway(bot);
        if (was != null) for (String fact : new String[] { "sign", "book", "cursor" }) if (was.has(fact)) closed.add(fact, was.get(fact));
        return closed;
    }

    /**
     * Closes the open screen the way a player closes one: a screen only a client draws writes what was set in it (a
     * sign's lines, a book's pages), and what is on the cursor goes back into the inventory, the part that does not
     * fit to the ground at the bot's feet. Says what was closed, {screen, cursor?: {id, meta, name, count, dropped?},
     * sign?, book?}; null when no screen was open and the cursor held nothing.
     */
    public static JsonObject putAway(Bot bot) {
        EntityPlayerMP p = bot.player();
        JsonObject closed = new JsonObject();
        DrawnScreen drawn = bot.drawnScreen();
        if (drawn != null) {
            closed.addProperty("screen", drawn.name());
            bot.closeDrawn(closed);
        }
        boolean open = p.openContainer != null && p.openContainer != p.inventoryContainer;
        ItemStack held = p.inventory.getItemStack();
        if (!open && held == null) return drawn == null ? null : closed;
        if (open && drawn == null) closed.addProperty("screen", p.openContainer.getClass().getSimpleName());
        if (held != null) {
            JsonObject cursor = Names.describe(held);
            p.inventory.setItemStack(null);
            p.inventory.addItemStackToInventory(held);
            // What the inventory took is gone from the stack; the rest of it did not fit.
            if (held.stackSize > 0) {
                cursor.addProperty("dropped", held.stackSize);
                p.dropPlayerItemWithRandomChoice(held, false);
            }
            closed.add("cursor", cursor);
        }
        if (open) bot.conn().closeWindow();
        changed(bot);
        opened(bot, null);
        return closed;
    }
}
