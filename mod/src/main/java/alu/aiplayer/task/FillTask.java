package alu.aiplayer.task;

import java.util.ArrayList;
import java.util.List;

import net.minecraft.world.World;

import com.google.gson.JsonObject;

import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.act.Placer;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.nav.Rules;
import alu.aiplayer.util.J;

/**
 * Places one kind of block in the empty cells of a box, bottom layer first: the whole box, only its six faces, or
 * only its four walls. Each block goes against one already there, so floating shapes with nothing to start from
 * are reported as skipped rather than built.
 */
public final class FillTask extends AreaTask {

    private final String shape;
    private ItemFilter item;
    /** The meta every block must come out with (which way stairs or logs face), or -1 for any. */
    private final int want;
    /** The neighbour every block is placed against and the way the bot looks as it clicks; -1 for any. */
    private final int against, look;
    /** Whether the item's variant was left to the bot and is still to be chosen (with {@link #want}). */
    private boolean open;
    private int stage;
    private boolean noTargets;

    public FillTask(JsonObject params) {
        super("fill", params);
        readBox(1, 254);
        shape = J.str(params, "shape", "solid");
        if (!shape.equals("solid") && !shape.equals("hollow") && !shape.equals("walls")) {
            throw new IllegalArgumentException("shape must be solid, hollow or walls");
        }
        item = new ItemFilter(J.reqStr(params, "item"), J.i(params, "meta", -1), -1);
        want = Params.blockMeta(params);
        open = want >= 0 && item.meta < 0;
        against = choice(params, "against", Placer.AGAINST);
        look = choice(params, "look", Placer.LOOKS);
        refuseBoth(want, against, look);
    }

    private boolean inShape(int x, int y, int z) {
        boolean side = x == x1 || x == x2 || z == z1 || z == z2;
        return shape.equals("solid") || side || shape.equals("hollow") && (y == y1 || y == y2);
    }

    @Override
    public void start(Bot bot) {
        super.start(bot);
        if (!withinTravel((x1 + x2) / 2, (z1 + z2) / 2)) return;
        // Whatever the bot has to dig through on the way, it must not be the blocks this task puts down.
        rule = Rules.outside(x1, y1, z1, x2, y2, z2);
        approach(rule);
    }

    @Override
    public void tick() {
        if (busyWithErrand()) return;
        if (stage == 0) {
            if (!atArea()) return;
            nav.stop();
            targets = findTargets();
            progressTotal = targets.size();
            noTargets = targets.isEmpty();
            phase = "placing";
            stage = 1;
            return;
        }
        if (stage == 2) {
            if (!tidying() && !finished()) done();
            return;
        }
        if (current != null) {
            if (open) {
                open = false;
                ItemFilter chosen = variant(item, want, current, "", why -> fail("invalid", why));
                if (chosen == null) return;
                item = chosen;
            }
            Act a = placeCell(current);
            if (a == Act.BUSY || a == Act.FAILED) return;
            if (a == Act.NEED_MATERIAL) {
                int missing = targets.size() + deferred.size() + 1;
                startSupply(item, missing, "out of " + item.label() + "; " + missing + " more needed");
                return;
            }
            settle(a);
            progressDone = placed;
        }
        if (!nextTarget()) stage = 2;
    }

    @Override
    protected ItemFilter itemFor(int[] cell) {
        return item;
    }

    @Override
    protected int wantFor(int[] cell) {
        return want;
    }

    @Override
    protected int againstFor(int[] cell) {
        return against;
    }

    @Override
    protected int lookFor(int[] cell) {
        return look;
    }

    @Override
    protected boolean keepsBlock(int x, int y, int z) {
        return inBox(x, y, z) && inShape(x, y, z);
    }

    @Override
    protected JsonObject summary() {
        JsonObject o = super.summary();
        if (noTargets) o.addProperty("placementNote", "no empty/replaceable cells in requested shape; existing blocks were left unchanged");
        return o;
    }

    private List<int[]> findTargets() {
        World w = bot.player().worldObj;
        List<int[]> out = new ArrayList<>();
        for (int y = y1; y <= y2; y++) {
            for (int x = x1; x <= x2; x++) {
                for (int z = z1; z <= z2; z++) {
                    if (!inShape(x, y, z) || !w.blockExists(x, y, z)) continue;
                    if (Placer.isReplaceable(w, x, y, z)) out.add(new int[] { x, y, z });
                }
            }
        }
        return out;
    }
}
