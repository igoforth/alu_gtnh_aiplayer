package alu.aiplayer.task;

import net.minecraft.util.AxisAlignedBB;

import com.google.gson.JsonObject;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Json;
import alu.aiplayer.nav.Rules;
import alu.aiplayer.util.J;

/** Picks up items lying on the ground around a point. */
public final class CollectTask extends Task {

    private final int x, y, z, radius;
    private final Travel travel;
    private Collector collector;

    public CollectTask(JsonObject params) {
        super("collect", params);
        x = J.reqCoord(params, "x");
        y = J.reqHeight(params, "y");
        z = J.reqCoord(params, "z");
        radius = Params.clamp(J.i(params, "radius", 8), 1, 32);
        travel = new Travel(params);
    }

    @Override
    public void start(Bot bot) {
        super.start(bot);
        if (!withinTravel(x, z)) return;
        phase = "collecting";
        AxisAlignedBB box = AxisAlignedBB
            .getBoundingBox(x - radius, y - radius, z - radius, x + radius + 1, y + radius + 1, z + radius + 1);
        collector = new Collector(bot, box, travel.dig ? Rules.NATURAL_ONLY : Rules.NO_BREAK, 20 * 60 * 5, travel.climb);
        travel.limitDrop(collector.nav);
    }

    @Override
    public void tick() {
        if (collector == null) return;
        boolean more = collector.tick();
        progressDone = collector.picked;
        if (!more) {
            if (collector.failCode != null) fail(collector.failCode, collector.failMessage);
            else done();
        }
    }

    @Override
    public void cleanup() {
        if (collector != null) collector.stop();
    }

    @Override
    protected JsonObject summary() {
        if (collector == null) return Json.of("pickedUpStacks", 0);
        return Json.of(
            "pickedUpStacks", collector.picked,
            "remaining", Json.some(collector.remaining()),
            "disappearedTargets", Json.some(collector.disappeared));
    }
}
