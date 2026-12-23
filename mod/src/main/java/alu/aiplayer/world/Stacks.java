package alu.aiplayer.world;

import java.util.ArrayList;
import java.util.List;

import net.minecraft.inventory.IInventory;
import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTBase;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.Names;
import alu.aiplayer.util.Nbt;

/**
 * The data single stacks carry (world.stacks): what tells two stacks of one item apart beyond their count and wear,
 * such as a tool's parts and statistics or what a data stick holds. A listing of an inventory names its stacks; this
 * reads the ones asked for, slot by slot, so that the data of a whole chest never has to be read to see one item's.
 */
public final class Stacks {

    private Stacks() {}

    public static final int MAX_SLOTS = 16;

    /**
     * Without slots: every stack of the inventory that carries data, with its slot and how long that data is, and
     * none of the data itself. With slots: those stacks, each with its data (the part at {@code path} when given).
     */
    public static JsonObject read(IInventory inv, int size, List<Integer> slots, String path) {
        JsonObject o = new JsonObject();
        o.addProperty("slots", size);
        JsonArray out = new JsonArray();
        if (slots == null) {
            for (int i = 0; i < size; i++) {
                ItemStack s = inv.getStackInSlot(i);
                if (s == null || s.stackSize <= 0 || !s.hasTagCompound()) continue;
                JsonObject item = Names.describe(s);
                item.addProperty("slot", i);
                item.addProperty("dataChars", length(s.getTagCompound()));
                out.add(item);
            }
            o.add("stacks", out);
            return o;
        }
        if (slots.size() > MAX_SLOTS) throw RpcException.tooLarge("at most " + MAX_SLOTS + " slots at a time");
        // One budget for the whole answer: the first stacks are whole, and a later one says where it was cut.
        Nbt.Limits limits = new Nbt.Limits();
        limits.depth = 12;
        limits.list = 200;
        limits.chars = 60_000;
        for (int slot : slots) {
            if (slot < 0 || slot >= size) throw RpcException.badRequest("no slot " + slot + ": the slots are 0.." + (size - 1));
            out.add(one(inv.getStackInSlot(slot), slot, path, limits));
        }
        o.add("stacks", out);
        if (limits.cut) o.addProperty("dataCut", true);
        return o;
    }

    /** One stack with its data, as {@link #read} gives each of the slots asked for. */
    public static JsonObject one(ItemStack s, int slot, String path, Nbt.Limits limits) {
        if (s == null || s.stackSize <= 0) {
            JsonObject empty = new JsonObject();
            empty.addProperty("slot", slot);
            empty.addProperty("empty", true);
            return empty;
        }
        JsonObject item = Names.describe(s);
        item.addProperty("slot", slot);
        combat(item, s);
        if (!s.hasTagCompound()) return item;
        // A stack someone renamed: the name it shows, which a listing by kind does not tell from the item's own.
        if (s.hasDisplayName()) item.addProperty("customName", Names.displayName(s));
        boolean part = path != null && !path.trim()
            .isEmpty();
        NBTBase data = part ? Nbt.at(s.getTagCompound(), path) : s.getTagCompound();
        if (data == null) {
            item.addProperty("pathNotFound", true);
            data = s.getTagCompound();
        }
        item.add("data", Nbt.json(data, limits));
        return item;
    }

    /**
     * What the stack adds to a hit, as its tooltip says: attackDamage is the item's own bonus ("+6 Attack Damage"),
     * enchantDamage what its enchantments add against an ordinary target. Absent when there is none. Items that work
     * their damage out themselves (Tinkers' tools keep it in their data) have neither.
     */
    private static void combat(JsonObject item, ItemStack s) {
        try {
            double bonus = 0;
            String key = net.minecraft.entity.SharedMonsterAttributes.attackDamage.getAttributeUnlocalizedName();
            for (Object m : s.getAttributeModifiers()
                .get(key)) {
                net.minecraft.entity.ai.attributes.AttributeModifier mod = (net.minecraft.entity.ai.attributes.AttributeModifier) m;
                if (mod.getOperation() == 0) bonus += mod.getAmount();
            }
            if (bonus != 0) item.addProperty("attackDamage", alu.aiplayer.util.J.round(bonus));
            float ench = net.minecraft.enchantment.EnchantmentHelper
                .func_152377_a(s, net.minecraft.entity.EnumCreatureAttribute.UNDEFINED);
            if (ench != 0) item.addProperty("enchantDamage", alu.aiplayer.util.J.round(ench));
        } catch (Throwable ignored) {
            // An item that needs a player or a client to answer: then nothing is said.
        }
    }

    /**
     * A stack someone holds or wears, as anyone standing by sees it: what it is, its wear, the name it was given,
     * what it adds to a hit or takes off one, and whether it carries data of its own (world.stacks reads that).
     */
    public static JsonObject worn(ItemStack s) {
        JsonObject item = Names.describe(s);
        combat(item, s);
        if (s.hasDisplayName()) item.addProperty("customName", Names.displayName(s));
        if (s.getItem() instanceof net.minecraft.item.ItemArmor) {
            int points = ((net.minecraft.item.ItemArmor) s.getItem()).damageReduceAmount;
            if (points > 0) item.addProperty("armorPoints", points);
        }
        if (s.hasTagCompound()) item.addProperty("data", true);
        return item;
    }

    /**
     * What a living thing holds and wears: held, and armor from the feet up (only the pieces worn, each with its
     * place). With {@code always}, an empty hand is a null and no armor an empty list, so that a reader can tell
     * "nothing" from "not said"; without it, nothing is added for one that holds and wears nothing.
     *
     * A player whose armor a mod has drawn otherwise than as worn: a piece that is not drawn has hidden, one drawn
     * as another has shownAs, and armorShown lists the pieces drawn where none is worn.
     */
    public static void equipment(JsonObject o, net.minecraft.entity.EntityLivingBase e, boolean always) {
        try {
            ItemStack held = e.getHeldItem();
            if (held != null && held.stackSize > 0) o.add("held", worn(held));
            else if (always) o.add("held", com.google.gson.JsonNull.INSTANCE);
            alu.aiplayer.bot.ModClients.ArmorLook look = e instanceof net.minecraft.entity.player.EntityPlayer
                ? alu.aiplayer.bot.ModClients.armorLook((net.minecraft.entity.player.EntityPlayer) e)
                : null;
            com.google.gson.JsonArray armor = new com.google.gson.JsonArray();
            com.google.gson.JsonArray shown = new com.google.gson.JsonArray();
            for (int i = 1; i <= 4; i++) {
                ItemStack piece = e.getEquipmentInSlot(i);
                boolean hidden = look != null && look.hidden[i - 1];
                ItemStack instead = look == null || hidden ? null : look.instead[i - 1];
                if (piece == null || piece.stackSize <= 0) {
                    if (instead != null) {
                        JsonObject item = Names.describe(instead);
                        item.addProperty("place", ARMOR_PLACES[i - 1]);
                        shown.add(item);
                    }
                    continue;
                }
                JsonObject item = worn(piece);
                item.addProperty("place", ARMOR_PLACES[i - 1]);
                if (hidden) item.addProperty("hidden", true);
                else if (instead != null) item.add("shownAs", Names.describe(instead));
                armor.add(item);
            }
            if (armor.size() > 0 || always) o.add("armor", armor);
            if (shown.size() > 0) o.add("armorShown", shown);
        } catch (Throwable ignored) {
            // A creature of another mod that answers these oddly: then nothing is said of what it carries.
        }
    }

    private static final String[] ARMOR_PLACES = { "feet", "legs", "chest", "head" };

    private static int length(NBTBase tag) {
        Nbt.Limits limits = new Nbt.Limits();
        limits.depth = 12;
        limits.list = 200;
        limits.chars = 60_000;
        JsonElement json = Nbt.json(tag, limits);
        return json.toString()
            .length();
    }

    /** The slots a request names, in its order and once each; null when it names none. */
    public static List<Integer> slots(JsonArray asked) {
        if (asked == null || asked.size() == 0) return null;
        List<Integer> out = new ArrayList<>();
        for (JsonElement e : asked) {
            if (!e.isJsonPrimitive() || !e.getAsJsonPrimitive()
                .isNumber()) throw RpcException.badRequest("slots are whole numbers");
            int slot = e.getAsInt();
            if (!out.contains(slot)) out.add(slot);
        }
        return out;
    }
}
