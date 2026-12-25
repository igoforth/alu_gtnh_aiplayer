package alu.aiplayer.task;

import net.minecraft.entity.player.EntityPlayerMP;

import com.google.gson.JsonObject;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.nav.Navigator;
import alu.aiplayer.util.J;

/** Base for walking up to a player, re-aiming as the player moves. */
abstract class ChaseTask extends MoveTask {

    private static final int TIME_LIMIT = 20 * 60 * 5;
    protected final String player;
    private final int range;
    private int[] goal;
    private int ticks;

    ChaseTask(String type, JsonObject params, int range) {
        super(type, params);
        player = J.reqStr(params, "player");
        this.range = range;
    }

    /** Why the player ({@code target}, null when offline) cannot be walked to; null when it can. */
    protected String absent(EntityPlayerMP target) {
        if (target == null) return "player is not online: " + player;
        return target.dimension == bot.player().dimension ? null : player + " is in another dimension";
    }

    /** The bot is within range. */
    protected abstract void arrived(EntityPlayerMP target);

    @Override
    public void start(Bot bot) {
        super.start(bot);
        phase = "walking";
        aim(findPlayer(player));
    }

    private boolean aim(EntityPlayerMP target) {
        String absent = absent(target);
        if (absent != null) {
            fail("unreachable", absent);
            return false;
        }
        goal = Bot.feet(target);
        walkTo(goal, range);
        return true;
    }

    @Override
    public void tick() {
        EntityPlayerMP target = findPlayer(player);
        // Re-aiming discards a search in progress; against a target that keeps moving that would never end.
        if (absent(target) == null && target.getDistanceSq(goal[0] + 0.5, goal[1], goal[2] + 0.5) > 9.0 && !nav.planning()) aim(target);
        if (++ticks > TIME_LIMIT) {
            fail("stuck", "could not catch up with " + player);
            return;
        }
        Navigator.Status st = nav.tick();
        if (st == Navigator.Status.ARRIVED) arrived(target);
        else if (st == Navigator.Status.FAILED) failNav();
    }
}
