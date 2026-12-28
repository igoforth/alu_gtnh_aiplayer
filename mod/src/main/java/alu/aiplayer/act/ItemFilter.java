package alu.aiplayer.act;

import net.minecraft.item.Item;
import net.minecraft.item.ItemStack;
import net.minecraftforge.oredict.OreDictionary;

import com.google.gson.JsonObject;

import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;

/** Matches item stacks by registry name and, optionally, meta or an ore dictionary name; may carry a wanted count. */
public final class ItemFilter {

    public final String id;
    public final Item item;
    /** -1 matches any meta. */
    public final int meta;
    /** -1 means "as many as there are". */
    public final int count;
    /** Optional ore dictionary name also accepted (e.g. circuitGood for "Any MV Circuit" placeholders). */
    public final String ore;

    public ItemFilter(String id, int meta, int count) {
        this(id, meta, count, null);
    }

    public ItemFilter(String id, int meta, int count, String ore) {
        this.id = id;
        this.item = Names.item(id);
        if (item == null) throw RpcException.badRequest("unknown item id: " + id);
        this.meta = meta;
        this.count = count;
        this.ore = ore != null && !ore.isEmpty() ? ore : null;
    }

    public ItemFilter withCount(int newCount) {
        return new ItemFilter(id, meta, newCount, ore);
    }

    public static ItemFilter parse(JsonObject o) {
        return new ItemFilter(J.reqStr(o, "id"), J.i(o, "meta", -1), J.i(o, "count", -1), J.str(o, "ore", null));
    }

    public boolean matches(ItemStack stack) {
        if (stack == null) return false;
        if (stack.getItem() == item && (meta < 0 || Names.meta(stack) == meta)) return true;
        if (ore != null) {
            for (int oreId : OreDictionary.getOreIDs(stack)) {
                if (ore.equals(OreDictionary.getOreName(oreId))) return true;
            }
        }
        return false;
    }

    /** The id, with ":meta" when only one meta matches: how messages name what is wanted. */
    public String label() {
        if (ore != null) return "ore:" + ore;
        return meta < 0 ? id : id + ":" + meta;
    }

    public JsonObject toJson() {
        JsonObject o = J.obj("id", id);
        if (meta >= 0) o.addProperty("meta", meta);
        if (ore != null) o.addProperty("ore", ore);
        if (count >= 0) o.addProperty("count", count);
        return o;
    }
}
