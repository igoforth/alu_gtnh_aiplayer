package alu.aiplayer.util;

import java.util.LinkedHashMap;
import java.util.Map;

import net.minecraft.item.ItemStack;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

/**
 * The items of a store merged by kind ("id@meta"), as a listing gives them: each described by the first stack of its
 * kind met, without its wear, with the count of all.
 */
public final class Tally {

    public final Map<String, JsonObject> byKind = new LinkedHashMap<>();

    /** Counts more of a stack's kind and returns the kind's entry. */
    public JsonObject add(ItemStack s, long count) {
        String key = Kinds.key(s);
        JsonObject kind = byKind.get(key);
        long had = kind == null ? 0 : kind.get("count").getAsLong();
        if (kind == null) {
            kind = Names.describe(s);
            kind.remove("durability");
            byKind.put(key, kind);
        }
        kind.addProperty("count", had + count);
        return kind;
    }

    /** Puts at most {@code kinds} of them into {@code o} as items; moreKinds counts the rest. */
    public void list(JsonObject o, int kinds) {
        JsonArray items = new JsonArray();
        byKind.values().stream().limit(kinds).forEach(items::add);
        o.add("items", items);
        if (byKind.size() > items.size()) o.addProperty("moreKinds", byKind.size() - items.size());
    }
}
