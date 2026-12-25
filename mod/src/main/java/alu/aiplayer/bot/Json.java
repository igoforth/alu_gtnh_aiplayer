package alu.aiplayer.bot;

import java.util.Map;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import alu.aiplayer.util.J;

/** Builds the JSON the body answers with, from pairs of key and value. */
public final class Json {

    private Json() {}

    public static JsonObject of(Object... pairs) {
        return put(new JsonObject(), pairs);
    }

    /** Adds the pairs in order. A pair whose value is null is left out: that is how an optional field is written. */
    public static JsonObject put(JsonObject o, Object... pairs) {
        for (int i = 0; i < pairs.length; i += 2) {
            if (pairs[i + 1] != null) o.add((String) pairs[i], element(pairs[i + 1]));
        }
        return o;
    }

    private static JsonElement element(Object v) {
        if (v instanceof JsonElement e) return e;
        if (v instanceof Number n) return new JsonPrimitive(n);
        return v instanceof Boolean b ? new JsonPrimitive(b) : new JsonPrimitive((String) v);
    }

    public static JsonObject pos(int[] at) {
        return J.pos(at[0], at[1], at[2]);
    }

    /** Copies every field of one object into another. */
    public static JsonObject copy(JsonObject from, JsonObject into) {
        for (Map.Entry<String, JsonElement> e : from.entrySet()) into.add(e.getKey(), e.getValue());
        return into;
    }

    /** The array, or null (its field left out) when there is nothing in it. */
    public static JsonArray some(JsonArray a) {
        return a.size() > 0 ? a : null;
    }

    /** True, or null (its field left out). */
    public static Boolean flag(boolean on) {
        return on ? Boolean.TRUE : null;
    }

    /** The number, or null (its field left out) when it is not above zero. */
    public static Integer some(int n) {
        return n > 0 ? Integer.valueOf(n) : null;
    }

    public static JsonArray strings(Iterable<String> lines) {
        JsonArray out = new JsonArray();
        for (String line : lines) out.add(new JsonPrimitive(line));
        return out;
    }
}
