package alu.aiplayer.task;

import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Predicate;

import net.minecraft.block.material.Material;
import net.minecraft.entity.item.EntityItem;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.item.ItemStack;
import net.minecraft.util.AxisAlignedBB;
import net.minecraft.util.MathHelper;
import net.minecraft.world.World;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Json;
import alu.aiplayer.nav.Goal;
import alu.aiplayer.nav.NavWorld;
import alu.aiplayer.nav.Navigator;
import alu.aiplayer.nav.Rules;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;

import cpw.mods.fml.common.FMLCommonHandler;
import cpw.mods.fml.common.eventhandler.SubscribeEvent;
import cpw.mods.fml.common.gameevent.PlayerEvent;

/** Walks or swims over dropped items in a box until none are left that the bot can carry or get to. */
public final class Collector {

    private final Bot bot;
    private final AxisAlignedBB box;
    private final NavWorld.BreakRule rule;
    final Navigator nav;
    private final Map<Integer, String> givenUp = new HashMap<>();
    private final Set<Integer> pickedIds = new HashSet<>();
    private EntityItem target;
    private AxisAlignedBB destination;
    private ItemStack targetStack;
    private int waitTicks;
    private int ticksLeft;
    private static final int LOW_AIR_TICKS = 150;
    private static final int CRITICAL_AIR_TICKS = 30;
    int picked;
    int disappeared;
    String failCode;
    String failMessage;
    private boolean stopped;
    private boolean surfacing;
    private final boolean mayPillar;
    /** Which drops are picked up; the others in the box are left lying and not counted as remaining. */
    private final Predicate<ItemStack> wanted;

    Collector(Bot bot, AxisAlignedBB box, NavWorld.BreakRule rule, int maxTicks, boolean mayPillar) {
        this(bot, box, rule, maxTicks, mayPillar, stack -> true);
    }

    Collector(Bot bot, AxisAlignedBB box, NavWorld.BreakRule rule, int maxTicks, boolean mayPillar, Predicate<ItemStack> wanted) {
        this.wanted = wanted;
        this.mayPillar = mayPillar;
        this.bot = bot;
        this.box = box;
        this.rule = rule;
        this.nav = new Navigator(bot);
        this.ticksLeft = maxTicks;
        FMLCommonHandler.instance().bus().register(this);
    }

    /** The game's successful pickup event, not isDead (which also means merged, despawned, or someone else took it). */
    @SubscribeEvent
    public void pickedUp(PlayerEvent.ItemPickupEvent e) {
        if (e.player != bot.player() || !e.pickedUp.boundingBox.intersectsWith(box)) return;
        if (pickedIds.add(e.pickedUp.getEntityId())) picked++;
    }

    /** Returns true while there is more to pick up. */
    boolean tick() {
        if (--ticksLeft <= 0) return end("stuck", "collection timed out; see remaining items");
        EntityPlayerMP p = bot.player();
        // Being able to swim somewhere does not mean being able to breathe there. Swim back to breathable air
        // before air runs out, including out from under flooded ceilings, and only then stop.
        if (surfacing) {
            bot.motion.sink = false;
            if (!p.isInsideOfMaterial(Material.water)) {
                return end("interrupted", "air running low underwater; surfaced before finishing collection");
            }
            if (p.getAir() < CRITICAL_AIR_TICKS) {
                return end("interrupted", "air running low underwater; collection stopped here, not back at the surface");
            }
            Navigator.Status st = nav.tick();
            if (st == Navigator.Status.FAILED) {
                return end("interrupted", "air running low underwater; collection stopped here, not back at the surface");
            }
            if (st == Navigator.Status.ARRIVED && p.isInsideOfMaterial(Material.water)) {
                planSurface(p);
            }
            return true;
        }
        if (!bot.invulnerable && p.isInsideOfMaterial(Material.water) && p.getAir() < LOW_AIR_TICKS) {
            surfacing = true;
            target = null;
            bot.motion.sink = false;
            planSurface(p);
            return true;
        }
        if (target != null && target.isDead) {
            if (!pickedIds.contains(target.getEntityId()) && !mergedNearby()) disappeared++;
            target = null;
            nav.stop();
        }
        if (target != null && (!target.boundingBox.intersectsWith(box) || !hasRoomFor(p, target.getEntityItem()))) {
            givenUp.put(target.getEntityId(), target.boundingBox.intersectsWith(box) ? "no room in inventory" : "left collection area");
            if (!target.boundingBox.intersectsWith(box)) disappeared++;
            target = null;
            nav.stop();
        }
        if (target == null) {
            target = nearest(p);
            if (target == null) {
                if (disappeared > 0) return end("interrupted", "an item target disappeared without a confirmed pickup");
                JsonArray rest = remaining();
                if (rest.size() > 0) {
                    boolean allFull = true;
                    for (com.google.gson.JsonElement e : rest) if (e.getAsJsonObject().get("capacity").getAsInt() > 0) allFull = false;
                    return allFull ? end("inventory_full", "no inventory space for remaining items; free slots or compatible stacks, then collect again")
                        : end("unreachable", "items remain; see their positions, capacity and reasons");
                }
                stop();
                return false;
            }
            targetStack = target.getEntityItem().copy();
            plan(p);
        } else if (moved()) {
            // Items fall, flow and merge. Never keep walking to a stale rounded position.
            plan(p);
        }
        // Stay down only while actively following a route toward a deeper underwater item, never while planning.
        if (!nav.planning() && target.isInsideOfMaterial(Material.water) && target.posY + 0.5 < p.posY) bot.motion.sink = true;
        Navigator.Status st = nav.tick();
        if (st == Navigator.Status.FAILED) {
            givenUp.put(target.getEntityId(), nav.failCode + ": " + nav.failMessage);
            target = null;
        } else if (st == Navigator.Status.ARRIVED) {
            if (!Goal.pickup(p, target.boundingBox).reached(p)) {
                plan(p);
            } else if (++waitTicks > 50) {
                givenUp.put(target.getEntityId(), "in pickup range but not picked up (delay, owner or server rules)");
                target = null;
            }
        }
        return true;
    }

    private void plan(EntityPlayerMP p) {
        destination = target.boundingBox.copy();
        waitTicks = 0;
        nav.go(Goal.pickup(p, destination), rule, mayPillar, true);
    }

    private void planSurface(final EntityPlayerMP p) {
        waitTicks = 0;
        nav.go(new Goal() {

            @Override
            public boolean reached(int x, int y, int z) {
                return NavWorld.classify(p.worldObj, x, y + 1, z, p) == NavWorld.OPEN;
            }

            @Override
            public boolean reached(EntityPlayerMP who) {
                return !who.isInsideOfMaterial(Material.water);
            }

            @Override
            public double heuristic(int x, int y, int z) {
                return 0;
            }
        }, Rules.NO_BREAK, false, true);
    }

    private boolean moved() {
        AxisAlignedBB b = target.boundingBox;
        return Math.abs(b.minX - destination.minX) > 0.5 || Math.abs(b.minY - destination.minY) > 0.5
            || Math.abs(b.minZ - destination.minZ) > 0.5;
    }

    private boolean mergedNearby() {
        for (Object o : bot.player().worldObj.getEntitiesWithinAABB(EntityItem.class, target.boundingBox.expand(1, 0.5, 1))) {
            EntityItem e = (EntityItem) o;
            ItemStack s = e.getEntityItem();
            if (!e.isDead && s != null && s.isItemEqual(targetStack) && ItemStack.areItemStackTagsEqual(s, targetStack)
                && s.stackSize >= targetStack.stackSize) return true;
        }
        return false;
    }

    private boolean end(String code, String message) {
        failCode = code;
        failMessage = message;
        stop();
        return false;
    }

    void stop() {
        nav.stop();
        if (!stopped) FMLCommonHandler.instance().bus().unregister(this);
        stopped = true;
    }

    JsonArray remaining() {
        JsonArray out = new JsonArray();
        EntityPlayerMP p = bot.player();
        for (Object o : p.worldObj.getEntitiesWithinAABB(EntityItem.class, box)) {
            EntityItem e = (EntityItem) o;
            ItemStack s = e.getEntityItem();
            if (e.isDead || s == null || !wanted.test(s)) continue;
            int capacity = capacity(p, s);
            String reason = capacity == 0 ? "no room in inventory" : givenUp.getOrDefault(e.getEntityId(), "not collected");
            JsonObject item = Json.of(
                "entityId", e.getEntityId(),
                "id", Names.itemId(s.getItem()),
                "meta", s.getItemDamage(),
                "count", s.stackSize,
                "x", e.posX,
                "y", e.posY,
                "z", e.posZ,
                "capacity", capacity,
                "reason", reason);
            if (capacity > 0 && (reason.startsWith("unreachable") || reason.startsWith("stuck"))) {
                int x = MathHelper.floor_double(e.posX), y = MathHelper.floor_double(e.posY), z = MathHelper.floor_double(e.posZ);
                Json.put(item, "itemCell", blockCell(p.worldObj, x, y, z), "aboveItemCell", blockCell(p.worldObj, x, y + 1, z));
            }
            out.add(item);
        }
        return out;
    }

    /** Local observations, not a prescription to dig: an item can fit where a two-block-tall player cannot. */
    private static JsonObject blockCell(World w, int x, int y, int z) {
        JsonObject o = J.pos(x, y, z);
        if (!w.blockExists(x, y, z)) return Json.put(o, "loaded", false);
        return Json.put(o, "id", Names.blockId(w.getBlock(x, y, z)), "meta", w.getBlockMetadata(x, y, z));
    }

    private EntityItem nearest(EntityPlayerMP p) {
        List<?> found = p.worldObj.getEntitiesWithinAABB(EntityItem.class, box);
        EntityItem best = null;
        double bestDist = Double.MAX_VALUE;
        for (Object o : found) {
            EntityItem e = (EntityItem) o;
            if (e.isDead || givenUp.containsKey(e.getEntityId())) continue;
            ItemStack s = e.getEntityItem();
            if (s == null || !wanted.test(s) || !hasRoomFor(p, s)) continue;
            double d = p.getDistanceSqToEntity(e);
            if (d < bestDist) {
                bestDist = d;
                best = e;
            }
        }
        return best;
    }

    static boolean hasRoomFor(EntityPlayerMP p, ItemStack stack) {
        return capacity(p, stack) > 0;
    }

    /** Space for this exact stack type/NBT right now; shared empty slots are not reserved per drop. */
    static int capacity(EntityPlayerMP p, ItemStack stack) {
        if (stack == null) return 0;
        int room = 0;
        int limit = Math.min(stack.getMaxStackSize(), p.inventory.getInventoryStackLimit());
        ItemStack[] inv = p.inventory.mainInventory;
        for (int i = 0; i < inv.length && i < alu.aiplayer.act.Inventories.CARRY_SLOTS; i++) {
            ItemStack s = inv[i];
            if (s == null) room += limit;
            else if (s.getItem() == stack.getItem() && s.isStackable()
                && s.getItemDamage() == stack.getItemDamage()
                && ItemStack.areItemStackTagsEqual(s, stack)) room += Math.max(0, limit - s.stackSize);
        }
        return room;
    }
}
