package alu.aiplayer.task;

import net.minecraft.entity.player.EntityPlayerMP;

import com.google.gson.JsonObject;

import alu.aiplayer.util.J;

/** Walks up to a player and stops there. */
public final class GotoPlayerTask extends ChaseTask {

    public GotoPlayerTask(JsonObject params) {
        super("goto_player", params, Params.clamp(J.i(params, "range", 2), 1, 16));
    }

    @Override
    protected void arrived(EntityPlayerMP target) {
        done();
    }
}
