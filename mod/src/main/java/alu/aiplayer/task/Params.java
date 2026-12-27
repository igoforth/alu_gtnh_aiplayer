package alu.aiplayer.task;

import java.util.ArrayList;
import java.util.List;

import net.minecraft.tileentity.TileEntity;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;

/** Reading the shapes that recur in task params. */
final class Params {

    private Params() {}

    /**
     * Whether a task that walks somewhere to do its work may dig natural blocks out of its way: its {@code dig}.
     * A call that does not say keeps what such calls always got, which is yes; the brain always says.
     */
    static boolean walkDig(JsonObject params) {
        return J.bool(params, "dig", true);
    }

    /**
     * Whether a task fails at once when it is not the bot's turn at a block it works, or when a machine is busy
     * with something else: its {@code failIfBusy}. Without it the task waits.
     */
    static boolean failIfBusy(JsonObject params) {
        return J.bool(params, "failIfBusy", false);
    }

    static int[] pos(JsonObject o) {
        if (o == null) throw new IllegalArgumentException("a position {x,y,z} is required");
        int y = J.reqHeight(o, "y");
        if (y < 0 || y > 255) throw new IllegalArgumentException("y must be between 0 and 255");
        return new int[] { J.reqCoord(o, "x"), y, J.reqCoord(o, "z") };
    }

    /**
     * For a container that may also be "the bag I carry": {@code {item:{id, meta?}}} in place of a position.
     * Null when the parameter is a position (or absent).
     */
    static ItemFilter carried(JsonObject params, String key) {
        JsonObject o = J.object(params, key);
        if (o == null || !J.has(o, "item")) return null;
        JsonObject item = J.object(o, "item");
        if (item == null) throw new IllegalArgumentException(key + ".item must be {id, meta?}");
        String id = J.reqStr(item, "id");
        if (Names.item(id) == null) throw new IllegalArgumentException("unknown item id: " + id);
        return new ItemFilter(id, J.has(item, "meta") ? J.i(item, "meta", 0) : -1, 1);
    }

    static final String[] SIDES = { "down", "up", "north", "south", "west", "east" };

    /** A side name as 0 down .. 5 east; -1 when absent. */
    static int side(JsonObject o, String key) {
        if (o == null || !J.has(o, key)) return -1;
        String name = J.str(o, key, "");
        for (int i = 0; i < SIDES.length; i++) if (SIDES[i].equalsIgnoreCase(name)) return i;
        throw new IllegalArgumentException(key + " is one of down, up, north, south, west, east");
    }

    /**
     * How a container reference asks to be opened: {side, sneak} on the same object as its position. {-1, 0} for
     * a plain click.
     */
    static int[] face(JsonObject params, String key) {
        JsonObject o = J.object(params, key);
        return new int[] { side(o, "side"), o != null && J.bool(o, "sneak", false) ? 1 : 0 };
    }

    static int[] pos(JsonObject params, String key) {
        JsonObject o = J.object(params, key);
        if (o == null) throw new IllegalArgumentException(key + " must be a position {x,y,z}");
        return pos(o);
    }

    /** A position or an array of positions; empty when absent. */
    static List<int[]> posList(JsonObject params, String key) {
        List<int[]> out = new ArrayList<>();
        if (!J.has(params, key)) return out;
        JsonElement e = params.get(key);
        if (e.isJsonObject()) {
            out.add(pos(e.getAsJsonObject()));
        } else if (e.isJsonArray()) {
            for (JsonElement i : e.getAsJsonArray()) out.add(pos(i.getAsJsonObject()));
        } else {
            throw new IllegalArgumentException(key + " must be a position or a list of positions");
        }
        return out;
    }

    static List<String> strings(JsonObject params, String key) {
        List<String> out = new ArrayList<>();
        JsonArray a = J.array(params, key);
        if (a != null) for (JsonElement e : a) out.add(e.getAsString());
        return out;
    }

    /** What a task that uses something in its hand uses: its {@code item}; null for an empty hand. */
    static ItemFilter inHand(JsonObject params) {
        JsonObject o = J.object(params, "item");
        return o == null ? null : new ItemFilter(J.reqStr(o, "id"), J.has(o, "meta") ? J.i(o, "meta", 0) : -1, 1);
    }

    static void requireCounts(List<ItemFilter> items, String refusal) {
        for (ItemFilter f : items) if (f.count <= 0) throw new IllegalArgumentException(refusal);
    }

    static int[] pos(TileEntity te) {
        return new int[] { te.xCoord, te.yCoord, te.zCoord };
    }

    /** The meta a placed block must come out with: {@code blockMeta}, -1 for any. */
    static int blockMeta(JsonObject o) {
        int want = J.i(o, "blockMeta", -1);
        if (J.has(o, "blockMeta") && (want < 0 || want > 15)) throw new IllegalArgumentException("blockMeta is 0 to 15");
        return want;
    }

    /** The positions a task works through: its {@code blocks}, 1 to 256 of them. */
    static JsonArray blocks(JsonObject params, String type) {
        JsonArray blocks = J.array(params, "blocks");
        if (blocks == null || blocks.size() == 0) throw new IllegalArgumentException("blocks must list positions");
        if (blocks.size() > 256) throw new IllegalArgumentException("at most 256 blocks per " + type + " task");
        return blocks;
    }

    static int[] counts(List<ItemFilter> items) {
        int[] out = new int[items.size()];
        for (int i = 0; i < out.length; i++) out[i] = items.get(i).count;
        return out;
    }

    static int clamp(int v, int least, int most) {
        return Math.max(least, Math.min(most, v));
    }
}
