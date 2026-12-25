package alu.aiplayer.nav;

import com.google.gson.JsonObject;

import alu.aiplayer.bot.Json;
import alu.aiplayer.util.J;

/**
 * What a walk knows about why it is not getting on: the step that last did not work out and what was in its way,
 * how often that happened, whether the bot stands in water that flows, and whether the server moved the bot while
 * it walked. A walk that ends "stuck" says these as they are, in its message and in its error detail, so that
 * whoever reads the failure can tell a bad route from a body that something else carried off.
 */
public final class WalkReport {

    private int blockedTimes;
    private String move;
    private int[] step;
    private String why;
    private int[] cell;
    private String block;
    private int serverMoves;
    private int[] movedFrom, movedTo;

    /**
     * A step of the route did not work out.
     *
     * @param move  the kind of step, in words
     * @param why   what went wrong, in words
     * @param cell  the cell that was in the way, or null when the walk cannot name one
     * @param block what is in that cell ({@code id/meta}), or null
     */
    public void blocked(String move, int x, int y, int z, String why, int[] cell, String block) {
        blockedTimes++;
        this.move = move;
        step = new int[] { x, y, z };
        this.why = why;
        this.cell = cell == null || cell.length != 3 ? null : cell.clone();
        this.block = this.cell == null ? null : block;
    }

    /** The server put the bot somewhere else (a teleport by a command, a mod or a plugin), not the walk. */
    public void movedByServer(int fx, int fy, int fz, int tx, int ty, int tz) {
        serverMoves++;
        movedFrom = new int[] { fx, fy, fz };
        movedTo = new int[] { tx, ty, tz };
    }

    public int blockedTimes() {
        return blockedTimes;
    }

    public int serverMoves() {
        return serverMoves;
    }

    /**
     * The facts in one clause, to follow the reason a walk gives for stopping.
     *
     * @param inWater whether the bot is in water now
     * @param current whether that water flows (and so pushes the bot)
     */
    public String sentence(int x, int y, int z, boolean inWater, boolean current) {
        String s = "stopped at " + pos(x, y, z);
        if (inWater) s += current ? " in flowing water, which pushes the bot" : " in water";
        if (blockedTimes > 0) {
            s += "; last blocked step: " + move + " to " + pos(step) + ", " + why;
            if (cell != null) s += " at " + pos(cell) + (block == null ? "" : " (" + block + ")");
            s += "; steps blocked on this walk: " + blockedTimes;
        }
        if (serverMoves == 0) return s + "; the server did not move the bot during this walk";
        return s + "; the server moved the bot " + serverMoves + (serverMoves == 1 ? " time" : " times")
            + " during this walk, last from " + pos(movedFrom) + " to " + pos(movedTo);
    }

    /**
     * The same facts for an error detail: {@code at}, {@code inWater?}, {@code waterFlows?},
     * {@code blocked?:{move, x, y, z, why, by?:{x, y, z, block?}}}, {@code blockedTimes}, {@code serverMoves},
     * {@code lastServerMove?:{from, to}}.
     */
    public JsonObject toJson(int x, int y, int z, boolean inWater, boolean current) {
        JsonObject o = Json.of(
            "at", J.pos(x, y, z),
            "inWater", Json.flag(inWater),
            "waterFlows", inWater ? current : null);
        if (blockedTimes > 0) {
            JsonObject by = cell == null ? null : Json.put(Json.pos(cell), "block", block);
            o.add("blocked", Json.put(Json.pos(step), "move", move, "why", why, "by", by));
        }
        Json.put(o, "blockedTimes", blockedTimes, "serverMoves", serverMoves);
        if (serverMoves > 0) o.add("lastServerMove", Json.of("from", Json.pos(movedFrom), "to", Json.pos(movedTo)));
        return o;
    }

    private static String pos(int... at) {
        return "(" + at[0] + "," + at[1] + "," + at[2] + ")";
    }
}
