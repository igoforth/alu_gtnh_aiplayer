package alu.aiplayer.task;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;

import net.minecraft.block.Block;
import net.minecraft.world.World;

import com.google.gson.JsonObject;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Json;
import alu.aiplayer.nav.Rules;

/**
 * Digs out everything in a box, one layer at a time from the top, so nothing is ever dug from underneath and the
 * bot always has the layer below to stand on. Also the first half of flattening.
 */
public class ClearTask extends AreaTask {

    private int stage;
    private int layerY;
    private List<int[]> layer = new ArrayList<>();
    private int removedAtSweep;
    private int pass = 1;
    private final List<int[]> retry = new ArrayList<>();
    private boolean layerAbandoned;
    private int unreachable;

    public ClearTask(JsonObject params) {
        this("clear", params);
        readBox(0, 255);
        boxSet();
    }

    protected ClearTask(String type, JsonObject params) {
        super(type, params);
    }

    protected final void setBox(int ax, int ay, int az, int bx, int by, int bz) {
        setBox(ax, ay, az, bx, by, bz, 0, 255);
        boxSet();
    }

    private void boxSet() {
        rule = Rules.within(x1, y1, z1, x2, y2, z2);
        layerY = y2;
    }

    @Override
    public void start(Bot bot) {
        super.start(bot);
        if (!withinTravel((x1 + x2) / 2, (z1 + z2) / 2)) return;
        approach(Rules.NATURAL_ONLY);
    }

    @Override
    public void tick() {
        if (busyWithErrand()) return;
        switch (stage) {
            case 0:
                if (atArea()) {
                    stage = 1;
                    beginClearing();
                }
                break;
            case 1:
                if (clearTick() > 0) {
                    stage = 2;
                    sweep(x1, y1, z1, x2, y2, z2);
                }
                break;
            default:
                if (!tidying() && !finished()) finish();
                break;
        }
    }

    protected void beginClearing() {
        phase = "clearing";
        World w = bot.player().worldObj;
        int total = 0;
        for (int x = x1; x <= x2; x++) {
            for (int z = z1; z <= z2; z++) {
                if (!w.blockExists(x, 64, z)) continue;
                for (int y = y1; y <= y2; y++) {
                    Block b = w.getBlock(x, y, z);
                    if (!b.isAir(w, x, y, z) && untouchable(w, x, y, z, b) == null) total++;
                }
            }
        }
        progressTotal += total;
    }

    /** One tick of clearing. Returns 1 when the box is clear, 0 while working, -1 if the task failed. */
    protected int clearTick() {
        if (current != null) {
            Act a = digCell(current);
            if (a == Act.BUSY) return 0;
            if (a == Act.FAILED) return -1;
            if (a == Act.UNREACHABLE) outOfReach(current);
            progressDone = removed + placed;
            current = null;
        }
        if (inventoryFull()) {
            if (!relieveInventory(keepOnDropoff())) return -1;
            if (!overflow.equals("leave") || !dropoff.isEmpty()) return 0;
        }
        // Skip through empty layers quickly, a few per tick.
        for (int i = 0; i < 8 && layer.isEmpty(); i++) {
            if (!layerAbandoned) layer = cellsToDig(x1, layerY, z1, x2, z2);
            if (!layer.isEmpty()) break;
            // Empty right after a scan: the layer is done, or was given up on.
            layerAbandoned = false;
            if (--layerY < y1) {
                if (pass == 1 && !retry.isEmpty()) {
                    // What could not be reached the first time may be reachable now that the bot carries blocks
                    // to climb with. One more pass over the layers that had such cells.
                    pass = 2;
                    for (int[] c : retry) gaveUp.remove(key(c));
                    retry.clear();
                    layerY = y2;
                    return 0;
                }
                if (removed == 0 && unreachable > 0) {
                    fail("unreachable", "could not get within reach of any block in the area");
                    return -1;
                }
                return 1;
            }
            if (removed - removedAtSweep >= 48) {
                // Gather what has been dug loose before it despawns or gets buried.
                removedAtSweep = removed;
                sweep(x1, layerY, z1, x2, y2, z2);
                return 0;
            }
        }
        if (layer.isEmpty()) return 0;
        phase = "clearing";
        note = "layer y=" + layerY;
        current = takeNearest(layer, false);
        return 0;
    }

    /**
     * A cell could not be reached. The rest of its layer is most likely just as far away (a treetop, a ledge), so
     * instead of searching for a way to each cell the whole layer is set aside: foliage for good, anything else
     * until the second pass.
     */
    private void outOfReach(int[] cell) {
        World w = bot.player().worldObj;
        layer.add(cell);
        for (int[] c : layer) {
            if (isFoliage(w, c[0], c[1], c[2])) {
                skip(c, "foliage out of reach");
            } else if (pass == 1) {
                gaveUp.add(key(c));
                retry.add(c);
            } else {
                unreachable++;
                skip(c, "unreachable");
            }
        }
        layer.clear();
        layerAbandoned = true;
    }

    /** Item ids a drop-off trip should leave with the bot (in limited amount) because the task needs them. */
    protected Set<String> keepOnDropoff() {
        return null;
    }

    /** Starts clearing over from the top of the (possibly new) box. */
    protected final void restartClearing() {
        layer.clear();
        current = null;
        layerAbandoned = false;
        retry.clear();
        pass = 1;
        layerY = y2;
    }

    private boolean droppedOff;

    /** Ends the task, after one last trip to the drop-off when there is one and something was dug. */
    protected final void finish() {
        if (droppedOff || dropoff.isEmpty() || removed == 0) {
            done();
            return;
        }
        droppedOff = true;
        startDropoff(null, null);
    }

    @Override
    protected JsonObject summary() {
        return Json.put(super.summary(), "clearedDownTo", Math.max(y1, layerY + 1));
    }
}
