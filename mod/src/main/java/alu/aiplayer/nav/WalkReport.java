package alu.aiplayer.nav;

import com.google.gson.JsonObject;

/**
 * What a walk knows about why it is not getting on: the step that last did not work out and what was in its way,
 * how often that happened, whether the bot stands in water that flows, and whether the server moved the bot while
 * it walked. A walk that ends "stuck" says these as they are, in its message and in its error detail, so that
 * whoever reads the failure can tell a bad route from a body that something else carried off.
 */
public final class WalkReport {

    private int blockedTimes;
    private String move;
    private int sx, sy, sz;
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
        sx = x;
        sy = y;
        sz = z;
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
        StringBuilder s = new StringBuilder();
        s.append("stopped at ")
            .append(pos(x, y, z));
        if (inWater) s.append(current ? " in flowing water, which pushes the bot" : " in water");
        if (blockedTimes > 0) {
            s.append("; last blocked step: ")
                .append(move)
                .append(" to ")
                .append(pos(sx, sy, sz))
                .append(", ")
                .append(why);
            if (cell != null) {
                s.append(" at ")
                    .append(pos(cell[0], cell[1], cell[2]));
                if (block != null) s.append(" (")
                    .append(block)
                    .append(")");
            }
            s.append("; steps blocked on this walk: ")
                .append(blockedTimes);
        }
        if (serverMoves > 0) {
            s.append("; the server moved the bot ")
                .append(serverMoves)
                .append(serverMoves == 1 ? " time" : " times")
                .append(" during this walk, last from ")
                .append(pos(movedFrom[0], movedFrom[1], movedFrom[2]))
                .append(" to ")
                .append(pos(movedTo[0], movedTo[1], movedTo[2]));
        } else {
            s.append("; the server did not move the bot during this walk");
        }
        return s.toString();
    }

    /**
     * The same facts for an error detail: {@code at}, {@code inWater?}, {@code waterFlows?},
     * {@code blocked?:{move, x, y, z, why, by?:{x, y, z, block?}}}, {@code blockedTimes}, {@code serverMoves},
     * {@code lastServerMove?:{from, to}}.
     */
    public JsonObject toJson(int x, int y, int z, boolean inWater, boolean current) {
        JsonObject o = new JsonObject();
        o.add("at", at(x, y, z));
        if (inWater) {
            o.addProperty("inWater", true);
            o.addProperty("waterFlows", current);
        }
        if (blockedTimes > 0) {
            JsonObject b = at(sx, sy, sz);
            b.addProperty("move", move);
            b.addProperty("why", why);
            if (cell != null) {
                JsonObject by = at(cell[0], cell[1], cell[2]);
                if (block != null) by.addProperty("block", block);
                b.add("by", by);
            }
            o.add("blocked", b);
        }
        o.addProperty("blockedTimes", blockedTimes);
        o.addProperty("serverMoves", serverMoves);
        if (serverMoves > 0) {
            JsonObject m = new JsonObject();
            m.add("from", at(movedFrom[0], movedFrom[1], movedFrom[2]));
            m.add("to", at(movedTo[0], movedTo[1], movedTo[2]));
            o.add("lastServerMove", m);
        }
        return o;
    }

    private static String pos(int x, int y, int z) {
        return "(" + x + "," + y + "," + z + ")";
    }

    private static JsonObject at(int x, int y, int z) {
        JsonObject o = new JsonObject();
        o.addProperty("x", x);
        o.addProperty("y", y);
        o.addProperty("z", z);
        return o;
    }
}
