package alu.aiplayer.task;

import java.util.List;

import net.minecraft.entity.player.EntityPlayerMP;

import com.google.gson.JsonObject;

import alu.aiplayer.act.Inventories;
import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.bot.Json;
import alu.aiplayer.bot.Motion;
import alu.aiplayer.util.J;

/** Walks up to a player and tosses items to them. */
public final class GiveTask extends ChaseTask {

    private final List<ItemFilter> items;
    private int dropped;

    public GiveTask(JsonObject params) {
        super("give", params, 2);
        items = Inventories.filters(J.array(params, "items"));
        if (items.isEmpty()) throw new IllegalArgumentException("items must list what to hand over");
    }

    @Override
    protected String absent(EntityPlayerMP target) {
        return super.absent(target) == null ? null : player + " is not here";
    }

    @Override
    public void tick() {
        String absent = absent(findPlayer(player));
        if (absent != null) fail("unreachable", absent);
        else super.tick();
    }

    @Override
    protected void arrived(EntityPlayerMP target) {
        Motion.face(bot.player(), target.posX, target.posY + 1.0, target.posZ);
        dropped = Inventories.drop(bot, items);
        if (dropped == 0) fail("no_material", "the bot carries none of those items");
        else done();
    }

    /** Its summary is its own (what it dropped): what the walk did is added the way other tasks get it. */
    @Override
    protected boolean reportsTerrain() {
        return false;
    }

    @Override
    protected JsonObject summary() {
        return Json.of("dropped", dropped);
    }
}
