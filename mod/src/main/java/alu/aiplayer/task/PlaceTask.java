package alu.aiplayer.task;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.act.Placer;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.util.J;

/**
 * Places a given list of blocks, lowest first, each from the bot's inventory. A cell may say which meta the block
 * must come out with ({@code blockMeta}: which way a stair or a log faces, which half a slab takes): the bot then
 * stands and clicks so that it does.
 */
public final class PlaceTask extends AreaTask {

    private final List<ItemFilter> items = new ArrayList<>();
    /** Per item index, the meta the block must come out with; -1 for any. */
    private final List<Integer> wants = new ArrayList<>();
    /** Per item index, whether the item's variant was left to the bot and is still to be chosen. */
    private final List<Boolean> open = new ArrayList<>();
    /** Per item index, the neighbour to click and the way to look as it clicks; -1 for any. */
    private final List<Integer> againsts = new ArrayList<>();
    private final List<Integer> looks = new ArrayList<>();
    /** The cells asked for: what ends up there stays, filler or not. */
    private final Set<Long> asked = new HashSet<>();
    private boolean finishing;

    public PlaceTask(JsonObject params) {
        super("place", params);
        for (JsonElement e : Params.blocks(params, "place")) {
            JsonObject o = e.getAsJsonObject();
            int[] p = Params.pos(o);
            // The fourth number is the index of the item this cell gets.
            targets.add(new int[] { p[0], p[1], p[2], items.size() });
            asked.add(key(p));
            int meta = J.i(o, "meta", -1);
            int want = Params.blockMeta(o);
            items.add(new ItemFilter(J.reqStr(o, "item"), meta, -1));
            wants.add(want);
            int against = choice(o, "against", Placer.AGAINST), look = choice(o, "look", Placer.LOOKS);
            refuseBoth(want, against, look);
            againsts.add(against);
            looks.add(look);
            open.add(want >= 0 && meta < 0);
        }
        progressTotal = targets.size();
    }

    @Override
    public void start(Bot bot) {
        super.start(bot);
        for (int[] t : targets) if (!withinTravel(t[0], t[2])) return;
    }

    @Override
    protected boolean keepsBlock(int x, int y, int z) {
        return asked.contains(key(x, y, z));
    }

    @Override
    public void tick() {
        if (busyWithErrand()) return;
        if (finishing) {
            // The climbing blocks put down to get up to the cells come down again before the task ends.
            if (!tidying() && !finished()) done();
            return;
        }
        if (current != null) {
            int i = current[3];
            if (open.set(i, false)) {
                // A cell whose variant was left open and that no variant suits is not placed now.
                int[] c = current;
                ItemFilter chosen = bot.player().worldObj.blockExists(c[0], c[1], c[2])
                    ? variant(items.get(i), wants.get(i), c, " in this cell", why -> noVariant(c, why))
                    : items.get(i);
                if (chosen == null) {
                    current = null;
                    return;
                }
                items.set(i, chosen);
            }
            ItemFilter item = items.get(i);
            Act a = placeCell(current);
            if (a == Act.BUSY || a == Act.FAILED) return;
            if (a == Act.NEED_MATERIAL) {
                startSupply(item, 1 + countSame(i), "the bot has no " + item.label());
                return;
            }
            settle(a);
            progressDone = placed;
        }
        if (!nextTarget()) finishing = true;
    }

    private void noVariant(int[] c, String why) {
        if (!Placer.lacksNeighbour(bot.player().worldObj, c[0], c[1], c[2])) {
            skip(c, why);
            return;
        }
        // A block that hangs on its neighbour comes out by what stands beside it, and a cell beside this
        // one is still empty: another cell of this task may put the block there. Asked again after that.
        open.set(c[3], true);
        waitsFor(c, why + " as things stand, and a block it could go against is missing beside it");
        deferred.add(c);
    }

    @Override
    protected ItemFilter itemFor(int[] cell) {
        return items.get(cell[3]);
    }

    @Override
    protected int wantFor(int[] cell) {
        return wants.get(cell[3]);
    }

    @Override
    protected int againstFor(int[] cell) {
        return againsts.get(cell[3]);
    }

    @Override
    protected int lookFor(int[] cell) {
        return looks.get(cell[3]);
    }

    private int countSame(int itemIndex) {
        ItemFilter f = items.get(itemIndex);
        int n = 0;
        for (int[] t : targets) {
            ItemFilter o = items.get(t[3]);
            if (o.item == f.item && o.meta == f.meta) n++;
        }
        return n;
    }
}
