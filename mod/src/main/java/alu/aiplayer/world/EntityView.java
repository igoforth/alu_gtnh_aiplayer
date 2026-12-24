package alu.aiplayer.world;

import java.util.UUID;

import net.minecraft.entity.Entity;
import net.minecraft.entity.EntityList;
import net.minecraft.entity.EntityLivingBase;
import net.minecraft.entity.item.EntityItem;
import net.minecraft.entity.monster.IMob;
import net.minecraft.entity.passive.EntityAnimal;
import net.minecraft.entity.passive.EntitySheep;
import net.minecraft.entity.passive.EntityTameable;
import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTTagCompound;
import net.minecraft.world.WorldServer;

import com.google.gson.JsonObject;

import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;
import alu.aiplayer.util.Nbt;

/** Read-only identity and observations; no entity setters, rewards, or special-purpose actions. */
public final class EntityView {

    private EntityView() {}

    private static final String[] WOOL_COLORS = { "white", "orange", "magenta", "light_blue", "yellow", "lime", "pink", "gray", "light_gray", "cyan", "purple", "blue", "brown", "green", "red", "black" };

    public static UUID uuid(String value) {
        try {
            UUID id = UUID.fromString(value);
            if (!id.toString().equalsIgnoreCase(value)) throw new IllegalArgumentException();
            return id;
        } catch (IllegalArgumentException e) {
            throw RpcException.badRequest("entity uuid must be a full UUID from world.entities");
        }
    }

    /** Never load a chunk to find an entity; runtime integer IDs are not persistent identities. */
    public static Entity find(WorldServer world, UUID uuid) {
        for (Object o : world.loadedEntityList) {
            Entity e = (Entity) o;
            if (!e.isDead && uuid.equals(e.getUniqueID())) return e;
        }
        return null;
    }

    public static JsonObject describe(Entity e) {
        JsonObject o = J.obj("uuid", e.getUniqueID().toString(), "entityId", e.getEntityId(), "dim", e.dimension);
        String type = e instanceof EntityPlayer ? "player" : e instanceof IMob ? "mob" : e instanceof EntityAnimal ? "animal" : e instanceof EntityItem ? "item" : "other";
        o.addProperty("type", type);
        String kind = EntityList.getEntityString(e);
        J.put(o,
            "kind", kind == null ? (e instanceof EntityPlayer ? "Player" : e.getClass().getName()) : kind,
            "name", e.getCommandSenderName(), "pos", vector(e.posX, e.posY, e.posZ),
            "motion", vector(e.motionX, e.motionY, e.motionZ), "state", state(e));
        if (e instanceof EntityItem) {
            ItemStack s = ((EntityItem) e).getEntityItem();
            if (s != null) o.add("item", Names.describe(s));
        }
        if (e instanceof EntityLivingBase) Stacks.equipment(o, (EntityLivingBase) e, false);
        return o;
    }

    /** Unlike block coordinates, entity positions and motion keep their full floating-point precision. */
    private static JsonObject vector(double x, double y, double z) {
        return J.obj("x", x, "y", y, "z", z);
    }

    public static JsonObject state(Entity e) {
        JsonObject s = J.obj(
            "alive", e.isEntityAlive(), "burning", e.isBurning(), "inWater", e.isInWater(), "onGround", e.onGround,
            "sneaking", e.isSneaking(), "invisible", e.isInvisible());
        if (e.ridingEntity != null) s.addProperty("riding", e.ridingEntity.getUniqueID().toString());
        if (e.riddenByEntity != null) s.addProperty("rider", e.riddenByEntity.getUniqueID().toString());
        if (e instanceof EntityLivingBase) {
            EntityLivingBase living = (EntityLivingBase) e;
            J.put(s,
                "health", J.round(living.getHealth()), "maxHealth", J.round(living.getMaxHealth()), "child", living.isChild());
        }
        if (e instanceof EntityAnimal) s.addProperty("inLove", ((EntityAnimal) e).isInLove());
        if (e instanceof EntityTameable) {
            EntityTameable tame = (EntityTameable) e;
            J.put(s, "tamed", tame.isTamed(), "sitting", tame.isSitting());
            if (tame.isTamed()) s.addProperty("ownerUuid", tame.func_152113_b());
        }
        if (e instanceof EntitySheep) {
            EntitySheep sheep = (EntitySheep) e;
            J.put(s,
                "sheared", sheep.getSheared(), "woolMeta", sheep.getFleeceColor(),
                "woolColor", WOOL_COLORS[sheep.getFleeceColor() & 15]);
        }
        return s;
    }

    public static JsonObject detail(Entity e, boolean detail, String path) {
        JsonObject o = describe(e);
        if (!detail && path == null) return o;
        // Player save data includes private inventories and mod-specific server data; do not expose it here.
        if (e instanceof EntityPlayer) {
            o.addProperty("savedUnavailable", "player private saved data is not exposed; public observations are above");
            return o;
        }
        try {
            NBTTagCompound tag = new NBTTagCompound();
            e.writeToNBT(tag);
            net.minecraft.nbt.NBTBase part = Nbt.at(tag, path);
            if (part == null) {
                o.addProperty("pathNotFound", true);
                part = tag;
            }
            Nbt.Limits limits = new Nbt.Limits();
            if (path != null) {
                limits.depth = 12;
                limits.list = 200;
                limits.chars = 60000;
            }
            o.add("saved", Nbt.json(part, limits));
            if (limits.cut) o.addProperty("savedCut", true);
        } catch (Throwable t) {
            o.addProperty("savedError", String.valueOf(t));
        }
        return o;
    }
}
