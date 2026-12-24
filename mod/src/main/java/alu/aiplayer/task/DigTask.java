package alu.aiplayer.task;

import java.util.HashSet;
import java.util.Set;

import net.minecraft.block.Block;
import net.minecraft.world.World;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.nav.NavWorld;
import alu.aiplayer.nav.Rules;

/** Breaks a given list of blocks, nearest first. */
public final class DigTask extends AreaTask {

    private final Set<Long> named = new HashSet<>();

    @Override
    protected boolean named(int x, int y, int z) {
        return named.contains(key(x, y, z));
    }

    public DigTask(JsonObject params) {
        super("dig", params);
        for (JsonElement e : Params.blocks(params, "dig")) {
            int[] p = Params.pos(e.getAsJsonObject());
            targets.add(p);
            named.add(key(p));
        }
        progressTotal = targets.size();
        rule = new NavWorld.BreakRule() {

            @Override
            public boolean mayBreak(World w, int x, int y, int z, Block block) {
                return named(x, y, z) || Rules.isNatural(block);
            }

            @Override
            public boolean isJob(World w, int x, int y, int z, Block block) {
                return named(x, y, z);
            }
        };
    }

    @Override
    public void start(Bot bot) {
        super.start(bot);
        for (int[] t : targets) if (!withinTravel(t[0], t[2])) return;
    }

    @Override
    public void tick() {
        if (busyWithErrand()) return;
        if (current != null) {
            Act a = digCell(current);
            if (a == Act.BUSY || a == Act.FAILED) return;
            if (a == Act.UNREACHABLE) skip(current, "unreachable");
            progressDone++;
            current = null;
        }
        if (inventoryFull() && !relieveInventory(null)) return;
        if (targets.isEmpty()) {
            done();
            return;
        }
        current = takeNearest(targets, false);
    }
}
