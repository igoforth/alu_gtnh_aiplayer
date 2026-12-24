package alu.aiplayer.task;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.world.World;
import net.minecraft.world.chunk.Chunk;

import com.google.gson.JsonObject;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.act.Inventories;
import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.act.Placer;
import alu.aiplayer.bot.Json;
import alu.aiplayer.nav.Rules;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;

/**
 * Turns a rectangle of terrain into level ground whose top layer is at y: everything above y is dug away, then
 * holes at and below y are filled from the bottom up with filler blocks, preferably the ones just dug.
 */
public final class FlattenTask extends ClearTask {

    private final int ax, az, bx, bz, level;
    private final boolean fill;
    private final int maxFillDepth;
    private final List<String> fillItems;
    private int stage;
    private int rounds;

    public FlattenTask(JsonObject params) {
        super("flatten", params);
        ax = J.reqCoord(params, "x1");
        az = J.reqCoord(params, "z1");
        bx = J.reqCoord(params, "x2");
        bz = J.reqCoord(params, "z2");
        level = J.reqHeight(params, "y");
        if (level < 1 || level > 250) throw new IllegalArgumentException("y must be between 1 and 250");
        if (Math.abs((long) bx - ax) + 1 > 64 || Math.abs((long) bz - az) + 1 > 64) {
            throw new IllegalArgumentException("the area is limited to 64x64");
        }
        fill = J.bool(params, "fill", true);
        maxFillDepth = Params.clamp(J.i(params, "maxFillDepth", 3), 1, 16);
        List<String> given = Params.strings(params, "fillItems");
        fillItems = given.isEmpty() ? AiPlayerMod.config().fillerBlocks : given;
        for (String id : fillItems) {
            if (Names.item(id) == null) throw new IllegalArgumentException("unknown item id: " + id);
        }
        // The top of the box is found once the bot is there and the chunks are loaded.
        setBox(ax, level + 1, az, bx, level + 1, bz);
    }

    @Override
    public void tick() {
        if (busyWithErrand()) return;
        switch (stage) {
            case 0:
                if (atArea()) {
                    setBox(ax, level + 1, az, bx, Math.max(level + 1, highestBlock()), bz);
                    beginClearing();
                    stage = 1;
                }
                break;
            case 1:
                if (clearTick() > 0) {
                    stage = 2;
                    sweep(x1, level, z1, x2, y2, z2);
                }
                break;
            case 2:
                if (!fill) {
                    stage = 4;
                    break;
                }
                phase = "filling";
                // From here on the ground being laid must not be dug up again to make a path.
                rule = Rules.outside(x1, 0, z1, x2, level, z2);
                targets = findHoles();
                progressTotal += targets.size();
                stage = 3;
                break;
            case 3:
                fillTick();
                break;
            case 4:
                if (tidying() || finished()) break;
                // Working here may have left things above the level (fallen gravel, a block set down to stand on).
                if (rounds < 2 && debrisAbove()) {
                    rounds++;
                    setBox(ax, level + 1, az, bx, Math.max(level + 1, highestBlock()), bz);
                    restartClearing();
                    phase = "clearing";
                    stage = 1;
                    break;
                }
                stage = 5;
                break;
            default:
                finish();
                break;
        }
    }

    private boolean debrisAbove() {
        int top = highestBlock();
        for (int y = level + 1; y <= top; y++) {
            if (!cellsToDig(x1, y, z1, x2, z2).isEmpty()) return true;
        }
        return false;
    }

    @Override
    protected boolean keepsBlock(int x, int y, int z) {
        return y <= level && x >= x1 && x <= x2 && z >= z1 && z <= z2;
    }

    private int highestBlock() {
        World w = bot.player().worldObj;
        int top = level + 1;
        for (int x = x1; x <= x2; x++) {
            for (int z = z1; z <= z2; z++) {
                if (!w.blockExists(x, 64, z)) continue;
                Chunk chunk = w.getChunkFromBlockCoords(x, z);
                for (int y = Math.min(255, chunk.getTopFilledSegment() + 15); y > top; y--) {
                    if (!chunk.getBlock(x & 15, y, z & 15)
                        .isAir(w, x, y, z)) {
                        top = y;
                        break;
                    }
                }
            }
        }
        return top;
    }

    /** Cells at and below the level that need a block, lowest first within each column. */
    private List<int[]> findHoles() {
        World w = bot.player().worldObj;
        List<int[]> out = new ArrayList<>();
        int tooDeep = 0;
        for (int x = x1; x <= x2; x++) {
            for (int z = z1; z <= z2; z++) {
                if (!w.blockExists(x, level, z)) continue;
                int depth = 0;
                while (depth <= maxFillDepth && level - depth >= 1 && Placer.isReplaceable(w, x, level - depth, z)) depth++;
                if (depth == 0) continue;
                if (depth > maxFillDepth) {
                    tooDeep++;
                    continue;
                }
                for (int y = level - depth + 1; y <= level; y++) out.add(new int[] { x, y, z });
            }
        }
        countSkip("hole deeper than maxFillDepth (columns)", tooDeep);
        return out;
    }

    private void fillTick() {
        if (current != null) {
            ItemFilter material = material();
            if (material == null) {
                needMaterial();
                return;
            }
            Act a = placeCell(current, material, -1);
            if (a == Act.BUSY || a == Act.FAILED) return;
            if (a == Act.NEED_MATERIAL) {
                needMaterial();
                return;
            }
            settle(a);
            progressDone = removed + placed;
        }
        if (!nextTarget()) stage = 4;
    }

    @Override
    protected String unsupported(int[] cell) {
        return "nothing to place against";
    }

    private ItemFilter material() {
        EntityPlayerMP p = bot.player();
        for (String id : fillItems) {
            ItemFilter f = new ItemFilter(id, -1, -1);
            if (Inventories.find(p, f) >= 0) return f;
        }
        return null;
    }

    private void needMaterial() {
        int missing = targets.size() + deferred.size() + (current == null ? 0 : 1);
        List<ItemFilter> want = new ArrayList<>();
        for (String id : fillItems) want.add(new ItemFilter(id, -1, Math.min(missing, 64)));
        startSupply(want, "out of filler blocks; " + missing + " more needed", Json.of("missing", missing, "items", Json.strings(fillItems)));
    }

    @Override
    protected Set<String> keepOnDropoff() {
        return fill ? new HashSet<>(fillItems) : null;
    }

    @Override
    protected JsonObject summary() {
        JsonObject o = super.summary();
        o.remove("clearedDownTo");
        return Json.put(o, "level", level);
    }
}
