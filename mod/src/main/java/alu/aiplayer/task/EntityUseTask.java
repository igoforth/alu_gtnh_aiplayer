package alu.aiplayer.task;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

import net.minecraft.entity.Entity;
import net.minecraft.entity.item.EntityItem;
import net.minecraft.entity.item.EntityXPOrb;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.entity.projectile.EntityArrow;
import net.minecraft.item.ItemStack;
import net.minecraft.util.MathHelper;
import net.minecraft.util.Vec3;
import net.minecraft.world.WorldServer;
import net.minecraftforge.common.DimensionManager;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.act.EntityReach;
import alu.aiplayer.act.Inventories;
import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Json;
import alu.aiplayer.bot.Motion;
import alu.aiplayer.nav.Navigator;
import alu.aiplayer.nav.Rules;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Kinds;
import alu.aiplayer.util.Names;
import alu.aiplayer.world.EntityView;

/** Walk to a stable entity identity, then make ordinary right/left clicks. No species-specific actions. */
public final class EntityUseTask extends Task {

    private final UUID uuid;
    private final int dim;
    private final ItemFilter item;
    private final boolean left, sneak;
    private final int times, every;
    private Navigator nav;
    private double gx, gy, gz;
    private int ticks, clicks, wait, events;
    private boolean settling, wasSneaking, started;
    private Entity lastTarget;
    private JsonObject entityBefore, entityAfter, heldBefore;
    private Map<String, JsonObject> inventoryBefore;
    private final Map<String, JsonObject> drops = new LinkedHashMap<>();

    public EntityUseTask(JsonObject params) {
        super("use", params);
        JsonObject target = J.object(params, "entity");
        if (target == null || !J.has(target, "dim")) throw new IllegalArgumentException("give entity {uuid,dim} from world.entities");
        uuid = EntityView.uuid(J.reqStr(target, "uuid"));
        dim = J.i(target, "dim", 0);
        if (J.has(params, "on") || J.has(params, "side") || J.has(params, "hit")) throw new IllegalArgumentException("entity is mutually exclusive with on, side and hit");
        item = Params.inHand(params);
        left = J.bool(params, "left", false);
        sneak = J.bool(params, "sneak", false);
        times = Params.clamp(J.i(params, "times", 1), 1, 64);
        every = Params.clamp(J.i(params, "every", 4), 1, 40);
        progressTotal = times;
    }

    @Override
    public void start(Bot bot) {
        super.start(bot);
        nav = new Navigator(bot);
        nav.terrain(Params.walkDig(params), false);
        wasSneaking = bot.player().isSneaking();
        started = true;
        phase = "approaching entity";
    }

    private Entity refuse(String code, String why) {
        fail(code, why);
        return null;
    }

    /** Resolve again before every tick/click; never reuse an integer ID when the animal disappears. */
    private Entity target() {
        if (bot.player().dimension != dim) return refuse("wrong_dimension", "target was selected in dimension " + dim + ", bot is in " + bot.player().dimension);
        Entity e = EntityView.find(bot.world(), uuid);
        if (e == null) {
            for (WorldServer world : DimensionManager.getWorlds()) {
                if (world.provider.dimensionId == dim) continue;
                if (EntityView.find(world, uuid) != null) return refuse("wrong_dimension", "target moved to dimension " + world.provider.dimensionId + "; selected in " + dim);
            }
            return refuse("not_found", "target is no longer loaded/alive in dimension " + dim + ": " + uuid + "; it may have died, despawned or left loaded chunks");
        }
        lastTarget = e;
        if (!e.isEntityAlive()) return refuse("not_found", "target is no longer alive: " + uuid);
        if (e == bot.player()) return refuse("invalid", "a player's crosshair cannot target the player itself");
        if (left && (e instanceof EntityItem || e instanceof EntityXPOrb || e instanceof EntityArrow)) return refuse("invalid", "the game's entity attack packet does not allow attacking this target");
        if (!e.canBeCollidedWith()) return refuse("invalid", "this entity cannot be targeted by the player's crosshair");
        return e;
    }

    /** As with block use: after an item is consumed, further requested clicks use the remaining hand. */
    private boolean handReady() {
        return item == null ? Inventories.holdNothing(bot) : hold(item) || clicks > 0;
    }

    private boolean aim(Entity e) {
        gx = e.posX;
        gy = e.posY;
        gz = e.posZ;
        if (!withinTravel(MathHelper.floor_double(gx), MathHelper.floor_double(gz))) return false;
        nav.go(EntityReach.goal(bot.world(), e, left), Rules.NATURAL_ONLY, false);
        return true;
    }

    @Override
    public void tick() {
        EntityPlayerMP p = bot.player();
        if (settling) {
            // A lethal last click is still completed. Disappearance before another requested click is a failure.
            if (++wait < 6) return;
            if (lastTarget != null) entityAfter = EntityView.describe(lastTarget);
            done();
            return;
        }
        Entity e = target();
        if (e == null) return;
        if (wait > 0) {
            wait--;
            return;
        }
        Vec3 point = EntityReach.point(p, e, left);
        if (point == null) {
            if (++ticks > 20 * 60) {
                fail("stuck", "could not catch up to a visible, reachable target within 60 seconds of approaching; clicks made: " + clicks);
                return;
            }
            phase = "approaching entity";
            p.setSneaking(wasSneaking);
            double dx = e.posX - gx, dy = e.posY - gy, dz = e.posZ - gz;
            if ((!nav.active() || (!nav.planning() && dx * dx + dy * dy + dz * dz > 1)) && !aim(e)) return;
            Navigator.Status status = nav.tick();
            if (status == Navigator.Status.FAILED) {
                fail("out_of_reach", "cannot reach a visible point on target (3-block entity reach; a block or another entity may obstruct it): " + nav.failMessage);
            } else if (status == Navigator.Status.ARRIVED) {
                // Planned cell centre and actual feet differ. Centre once instead of clicking from a stale goal.
                bot.motion.moveToward(p, bot.blockX() + 0.5, bot.blockZ() + 0.5);
            }
            return;
        }
        nav.stop();
        phase = left ? "attacking entity" : "interacting with entity";
        bot.closeScreen();
        if (!handReady()) {
            fail(item == null ? "inventory_full" : "no_material", item == null ? "cannot make an empty hand" : "the bot carries no such item");
            return;
        }
        p.setSneaking(sneak || wasSneaking);
        // Sneaking changes eye height in some mods: recheck the live target, not the original coordinates.
        point = EntityReach.point(p, e, left);
        if (point == null) return;
        Motion.face(p, point.xCoord, point.yCoord, point.zCoord);
        if (entityBefore == null) {
            entityBefore = EntityView.describe(e);
            inventoryBefore = inventory(p);
            ItemStack held = p.inventory.getCurrentItem();
            heldBefore = held == null ? null : Names.describe(held);
        }
        Map<String, JsonObject> beforeDrops = nearbyDrops(e);
        JsonObject receipt = bot.conn().useOnEntity(e, left);
        clicks++;
        progressDone = clicks;
        if (J.bool(receipt, "event", false)) events++;
        bot.conn().swingArm();
        entityAfter = EntityView.describe(e);
        for (Map.Entry<String, JsonObject> drop : nearbyDrops(e).entrySet()) {
            if (!beforeDrops.containsKey(drop.getKey())) drops.put(drop.getKey(), drop.getValue());
        }
        if (J.bool(receipt, "denied", false)) {
            fail("denied", "the entity interaction/attack or damage event was canceled by server protection or another mod; clicks attempted: " + clicks);
            return;
        }
        if (!J.bool(receipt, "event", false)) {
            fail("no_effect", "the normal server handler did not reach an entity interaction/attack event; no success is assumed");
            return;
        }
        boolean screen = bot.closeScreen();
        openedScreen |= screen;
        if (clicks >= times || screen) {
            settling = true;
            wait = 0;
        } else wait = every - 1;
    }

    private boolean openedScreen;

    private Map<String, JsonObject> nearbyDrops(Entity target) {
        Map<String, JsonObject> out = new LinkedHashMap<>();
        for (Object o : target.worldObj.getEntitiesWithinAABB(EntityItem.class, target.boundingBox.expand(4, 4, 4))) {
            EntityItem e = (EntityItem) o;
            if (!e.isDead) out.put(e.getUniqueID().toString(), EntityView.describe(e));
        }
        return out;
    }

    private static Map<String, JsonObject> inventory(EntityPlayerMP p) {
        Map<String, JsonObject> out = new LinkedHashMap<>();
        for (int i = 0; i < Inventories.CARRY_SLOTS; i++) {
            ItemStack s = p.inventory.mainInventory[i];
            if (s == null) continue;
            String key = Kinds.key(s);
            JsonObject old = out.get(key);
            JsonObject next = Names.describe(s);
            if (old != null) next.addProperty("count", s.stackSize + J.i(old, "count", 0));
            out.put(key, next);
        }
        return out;
    }

    private static JsonArray difference(Map<String, JsonObject> a, Map<String, JsonObject> b) {
        JsonArray out = new JsonArray();
        for (Map.Entry<String, JsonObject> entry : a.entrySet()) {
            int n = J.i(entry.getValue(), "count", 0) - J.i(b.get(entry.getKey()), "count", 0);
            if (n <= 0) continue;
            out.add(Json.put(Json.copy(entry.getValue(), new JsonObject()), "count", n));
        }
        return out;
    }

    @Override
    protected JsonObject summary() {
        if (lastTarget != null && entityBefore != null) entityAfter = EntityView.describe(lastTarget);
        JsonArray dropped = new JsonArray();
        for (JsonObject e : drops.values()) dropped.add(e);
        JsonObject out = Json.of(
            "clicks", clicks,
            "entityEvents", events,
            "left", left,
            "used", heldBefore == null ? "an empty hand" : J.str(heldBefore, "name", "item"),
            "note", "Clicks are attempts, not a claim that the intended action succeeded. Compare target state, inventory and newly observed nearby drops.",
            "entityBefore", entityBefore,
            "entityNow", entityAfter,
            "newNearbyDrops", dropped,
            "openedScreen", Json.flag(openedScreen));
        if (inventoryBefore == null || !online()) return out;
        Map<String, JsonObject> now = inventory(bot.player());
        ItemStack held = bot.player().inventory.getCurrentItem();
        return Json.put(
            out,
            "gained", difference(now, inventoryBefore),
            "lost", difference(inventoryBefore, now),
            "heldBefore", heldBefore,
            "heldNow", held == null ? null : Names.describe(held));
    }

    @Override
    public void cleanup() {
        if (nav != null) nav.stop();
        if (started && online()) bot.player().setSneaking(wasSneaking);
    }
}
