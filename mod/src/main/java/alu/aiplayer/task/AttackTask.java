package alu.aiplayer.task;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

import net.minecraft.entity.Entity;
import net.minecraft.entity.EntityLivingBase;
import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.util.MathHelper;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Json;
import alu.aiplayer.bot.Odds;
import alu.aiplayer.bot.Reflex;
import alu.aiplayer.util.J;
import alu.aiplayer.world.EntityView;

/**
 * Kills the creatures it names. The fighting is the reflex's, by its own rules: this names them to it, waits, and
 * says how it went. A fight the reflex weighs as lost is not taken, and the task fails with the weighing.
 */
public final class AttackTask extends Task implements Reflex.Order {

    private static final int MAX = 16;
    private static final int TIME_LIMIT = 20 * 60 * 5;
    private static final int UNREACHABLE_LIMIT = 20 * 30;
    /** The reflex weighs a fight a few ticks after it hears of it. */
    private static final int WEIGHED_AFTER = 10;

    private final List<UUID> ids = new ArrayList<>();
    private final int dim;
    private final List<String> killed = new ArrayList<>();
    private int gone, left, ticks, lost, stuck;
    private boolean started;

    public AttackTask(JsonObject params) {
        super("attack", params);
        JsonArray list = J.array(params, "entities");
        if (list == null || list.size() == 0 || list.size() > MAX) throw new IllegalArgumentException("give entities: 1 to " + MAX + " of {uuid,dim} from world.entities");
        Integer in = null;
        for (JsonElement e : list) {
            JsonObject o = e.getAsJsonObject();
            if (!J.has(o, "dim")) throw new IllegalArgumentException("give each entity as {uuid,dim} from world.entities");
            int d = J.i(o, "dim", 0);
            if (in != null && in != d) throw new IllegalArgumentException("the entities must all be in one dimension");
            in = d;
            UUID id = EntityView.uuid(J.reqStr(o, "uuid"));
            if (!ids.contains(id)) ids.add(id);
        }
        dim = in;
        progressTotal = ids.size();
    }

    @Override
    public void start(Bot bot) {
        super.start(bot);
        if (bot.player().dimension != dim) {
            fail("wrong_dimension", "the targets were selected in dimension " + dim + ", the bot is in " + bot.player().dimension);
            return;
        }
        for (UUID id : ids) {
            Entity e = EntityView.find(bot.world(), id);
            if (e == null) continue;
            if (e instanceof EntityPlayer) {
                fail("invalid", "players are not attacked by this task");
                return;
            }
            if (!(e instanceof EntityLivingBase)) {
                fail("invalid", "not a living thing: " + id);
                return;
            }
            if (!withinTravel(MathHelper.floor_double(e.posX), MathHelper.floor_double(e.posZ))) return;
        }
        started = true;
        bot.reflex.designate(ids);
        phase = "weighing the fight";
    }

    @Override
    public void tick() {
        Reflex reflex = bot.reflex;
        gone = left = 0;
        boolean reachable = false;
        for (UUID id : ids) {
            String name = reflex.killed(id);
            if (name != null) {
                if (!killedIds.contains(id)) {
                    killedIds.add(id);
                    killed.add(name);
                }
                continue;
            }
            if (EntityView.find(bot.world(), id) == null) {
                gone++;
                continue;
            }
            if (reflex.spared(id)) {
                fail("denied", "the server keeps refusing the bot's hits on one of them (protection, or a mod that cancels the attack)");
                return;
            }
            left++;
            reachable |= !reflex.unreachable(id);
        }
        progressDone = killed.size();
        if (left == 0) {
            if (killed.isEmpty()) fail("not_found", "none of them is loaded and alive in dimension " + dim + "; they may have died, despawned or left loaded chunks");
            else done();
            return;
        }
        if (reflex.outmatched() && ++lost >= WEIGHED_AFTER) {
            JsonObject w = reflex.weighing(bot.player());
            int allies = J.i(w, "allies", 0);
            String withAllies = allies > 0 ? " alongside " + allies + " nearby squad bot" + (allies == 1 ? "" : "s") : "";
            fail(
                "outmatched",
                "the fight was weighed and is not one the bot wins: killing them takes about " + text(w, "secondsToKillThem")
                    + " s with " + J.str(w, "weapon", "an empty hand") + " (" + text(w, "hit") + " a hit)" + withAllies
                    + ", and they kill it in about "
                    + text(w, "secondsToBeKilled") + " s at " + text(w, "health") + " health. A fight is taken when the bot outlasts it "
                    + Odds.FIGHT + " times over",
                w);
            return;
        }
        if (!reflex.outmatched()) lost = 0;
        // A way that was not there is looked for again every few seconds; only finding one counts the time back down.
        stuck = reachable ? Math.max(0, stuck - 1) : stuck + 1;
        if (stuck > UNREACHABLE_LIMIT) {
            fail("out_of_reach", "found no way to get within melee or ranged sight of any of them in 30 seconds; killed so far: " + killed.size());
            return;
        }
        if (++ticks > TIME_LIMIT) {
            fail("stuck", "the fight did not end in 5 minutes; killed so far: " + killed.size());
            return;
        }
        phase = reflex.stance()
            .name()
            .toLowerCase();
    }

    private final List<UUID> killedIds = new ArrayList<>();

    private static String text(JsonObject o, String key) {
        JsonElement e = o.get(key);
        return e == null ? "?" : e.getAsString();
    }

    @Override
    protected JsonObject summary() {
        JsonArray names = new JsonArray();
        for (String name : killed) names.add(new JsonPrimitive(name));
        JsonObject out = Json.of("killed", names, "notFound", Json.some(gone), "alive", Json.some(left));
        if (online()) out.addProperty("health", J.round(bot.player().getHealth()));
        return out;
    }

    @Override
    public void cleanup() {
        if (started && bot != null) bot.reflex.undesignate();
    }
}
