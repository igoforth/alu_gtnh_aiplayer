package alu.aiplayer.bot;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.ToIntFunction;

import net.minecraft.item.ItemStack;

import com.google.gson.JsonArray;

import alu.aiplayer.util.Names;

/** Counts of what a bot carries by kind and name, compared to tell what came and went. */
public final class Carried {

    private Carried() {}

    /** Keys are "id@meta|name"; {@code meta} says what counts as a stack's meta. */
    public static Map<String, Integer> count(List<ItemStack> stacks, ToIntFunction<ItemStack> meta) {
        Map<String, Integer> out = new LinkedHashMap<>();
        for (ItemStack s : stacks) {
            if (s != null) out.merge(Names.itemId(s.getItem()) + "@" + meta.applyAsInt(s) + "|" + Names.displayName(s), s.stackSize, Integer::sum);
        }
        return out;
    }

    /** What there is more of in {@code a} than in {@code b}: [{id, meta, name, count}]. */
    public static JsonArray more(Map<String, Integer> a, Map<String, Integer> b) {
        JsonArray out = new JsonArray();
        for (Map.Entry<String, Integer> e : a.entrySet()) {
            int more = e.getValue() - b.getOrDefault(e.getKey(), 0);
            if (more <= 0) continue;
            String key = e.getKey();
            int at = key.indexOf('@'), bar = key.indexOf('|');
            out.add(
                Json.of(
                    "id", key.substring(0, at),
                    "meta", Integer.parseInt(key.substring(at + 1, bar)),
                    "name", key.substring(bar + 1),
                    "count", more));
        }
        return out;
    }
}
