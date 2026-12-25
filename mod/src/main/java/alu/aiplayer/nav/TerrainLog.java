package alu.aiplayer.nav;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.stream.Collectors;

import net.minecraft.block.Block;
import net.minecraft.world.World;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.bot.Json;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;

/**
 * What a task's walking did to the world: the blocks put down to climb on (and which of them the task took down
 * again) and the blocks dug out of the way. The bot keeps one for the task it is running, shared by every walk the
 * task makes (to the work, to a supply chest, after drops), and the task reports it as it is when it ends, so that
 * nothing the bot changed on the way goes unsaid.
 */
public final class TerrainLog {

    /** At most this many cells of each kind are listed; how many more there were is said, not left out silently. */
    public static final int LIST_LIMIT = 64;

    public static final class Cell {

        public final int x, y, z;
        public final String id;
        public final int meta;

        Cell(int x, int y, int z, String id, int meta) {
            this.x = x;
            this.y = y;
            this.z = z;
            this.id = id;
            this.meta = meta;
        }

        /** The block that is in the cell now. */
        Cell(World w, int x, int y, int z) {
            this(x, y, z, Names.blockId(w.getBlock(x, y, z)), w.getBlockMetadata(x, y, z));
        }
    }

    private final List<Cell> placed = new ArrayList<>();
    private final List<Cell> dug = new ArrayList<>();
    /** Climbing blocks of this log that the task itself dug out again. */
    private final Set<Long> takenDown = new HashSet<>();
    /** Climbing blocks left by earlier work that this task took down. */
    private final List<Cell> olderTakenDown = new ArrayList<>();

    void placed(World w, int x, int y, int z) {
        if (!placedAt(x, y, z)) placed.add(new Cell(w, x, y, z));
    }

    private boolean placedAt(int x, int y, int z) {
        return placed.stream()
            .anyMatch(c -> c.x == x && c.y == y && c.z == z);
    }

    /** @param was the block as it was before digging started */
    void dug(Cell was) {
        // Taking down one of the walk's own climbing blocks is not a change to report twice: the climbing block's
        // entry says it no longer stands.
        if (!placedAt(was.x, was.y, was.z)) dug.add(was);
    }

    /**
     * The task dug out a climbing block of the bot's: one of this log's, or one an earlier task left standing (then
     * it is listed apart, as it was when dug).
     */
    public void takenDown(int x, int y, int z, Block b, int meta) {
        if (placedAt(x, y, z)) takenDown.add(NavWorld.key(x, y, z));
        else if (b != null) olderTakenDown.add(new Cell(x, y, z, Names.blockId(b), meta));
    }

    /** Whether the block put down at this cell is still there. */
    public static boolean standing(World w, Cell c) {
        if (!w.blockExists(c.x, c.y, c.z)) return true; // not loaded: nobody can have taken it
        return Names.blockId(w.getBlock(c.x, c.y, c.z))
            .equals(c.id);
    }

    /** The climbing blocks of this walk still standing. */
    public List<Cell> stillStanding(World w) {
        return placed.stream()
            .filter(c -> standing(w, c))
            .collect(Collectors.toList());
    }

    /**
     * Adds {@code climbingBlocks} (each with whether it still stands, and {@code takenDown} for those the task dug out
     * again), {@code olderClimbingBlocksTakenDown} and {@code dugOnTheWay} to a task result. Nothing is added for a
     * task whose walking changed nothing.
     */
    public void addTo(JsonObject o, World w) {
        if (!placed.isEmpty()) {
            JsonArray a = new JsonArray();
            int standing = 0;
            for (Cell c : placed) {
                boolean s = standing(w, c);
                if (s) standing++;
                if (a.size() >= LIST_LIMIT) continue;
                boolean taken = takenDown.contains(NavWorld.key(c.x, c.y, c.z));
                a.add(Json.put(cell(c), "standing", s, "takenDown", Json.flag(taken)));
            }
            Json.put(o, "climbingBlocks", a, "climbingBlocksNotListed", Json.some(placed.size() - LIST_LIMIT));
            o.addProperty("climbingBlocksStanding", standing);
        }
        Json.put(o, "olderClimbingBlocksTakenDown", Json.some(list(olderTakenDown)));
        addDugTo(o);
    }

    /** Adds only {@code dugOnTheWay}: for tasks that report their climbing blocks their own way. */
    public void addDugTo(JsonObject o) {
        Json.put(o, "dugOnTheWay", Json.some(list(dug)), "dugOnTheWayNotListed", Json.some(dug.size() - LIST_LIMIT));
    }

    private static JsonArray list(List<Cell> cells) {
        JsonArray a = new JsonArray();
        cells.stream()
            .limit(LIST_LIMIT)
            .forEach(c -> a.add(cell(c)));
        return a;
    }

    private static JsonObject cell(Cell c) {
        return Json.put(J.pos(c.x, c.y, c.z), "id", c.id, "meta", c.meta == 0 ? null : c.meta);
    }
}
