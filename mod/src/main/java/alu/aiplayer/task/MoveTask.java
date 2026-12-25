package alu.aiplayer.task;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.server.MinecraftServer;

import com.google.gson.JsonObject;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.bot.Json;
import alu.aiplayer.nav.Goal;
import alu.aiplayer.nav.Navigator;
import alu.aiplayer.nav.Rules;
import alu.aiplayer.util.J;

/** Base for tasks that are mostly about walking somewhere. */
abstract class MoveTask extends Task {

    protected Navigator nav;
    protected final Travel travel;
    /** False keeps a bot that may fly on foot. */
    private final boolean fly;

    MoveTask(String type, JsonObject params) {
        super(type, params);
        travel = new Travel(params);
        fly = J.bool(params, "fly", true);
    }

    @Override
    public void start(alu.aiplayer.bot.Bot bot) {
        super.start(bot);
        nav = travel.navigator(bot);
        nav.flight(fly);
        // Not allowed to stack blocks, a walk that finds no way finds out whether stacking them would have done.
        nav.explainClimbing(!travel.climb);
    }

    @Override
    public void cleanup() {
        if (nav != null) nav.stop();
    }

    protected void walkTo(int[] at, int range) {
        nav.go(Goal.near(at[0], at[1], at[2], range), Rules.NATURAL_ONLY, travel.climb);
    }

    /** Why the navigator failed, in words: with climbing not allowed, whether stacking blocks would have done. */
    protected String navProblem() {
        if (nav.climbingBlocksWouldTake <= 0) return nav.failMessage;
        String carry = Rules.scaffold(bot.player()) == null
            ? "; the bot carries none of the blocks it climbs with (" + String.join(", ", AiPlayerMod.config().fillerBlocks)
                + ")"
            : "";
        // What stops the walk on foot first: that is what was asked. That stacking blocks would do comes after.
        return "no way to get there" + (nav.closest == null ? "" : ": " + nav.closest)
            + "; a way that stacks " + nav.climbingBlocksWouldTake + " blocks to climb on exists (climb: true allows it)"
            + carry;
    }

    /** Fails the task with the navigator's reason. */
    protected void failNav() {
        JsonObject detail = nav.failDetail;
        if (nav.failBlock != null || nav.climbingBlocksWouldTake > 0) {
            detail = Json.put(
                detail == null ? new JsonObject() : detail,
                "block", nav.failBlock,
                "climbingBlocksWouldTake", Json.some(nav.climbingBlocksWouldTake));
        }
        fail(nav.failCode, navProblem(), detail);
    }

    protected static EntityPlayerMP findPlayer(String name) {
        return MinecraftServer.getServer()
            .getConfigurationManager()
            .func_152612_a(name);
    }

    @Override
    protected boolean reportsTerrain() {
        return true;
    }

    /** Where the bot is, and what the walk put down to climb on or dug out of the way. */
    @Override
    protected JsonObject summary() {
        if (!online()) return null;
        JsonObject o = Json.of("block", bot.block());
        if (nav != null) nav.changes()
            .addTo(o, bot.player().worldObj);
        return o;
    }
}
