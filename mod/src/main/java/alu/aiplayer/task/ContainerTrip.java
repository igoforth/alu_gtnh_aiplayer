package alu.aiplayer.task;

import java.util.function.BooleanSupplier;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.tileentity.TileEntity;

import com.google.gson.JsonObject;

import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.act.Drawers;
import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.act.Machines;
import alu.aiplayer.act.MeNetworks;
import alu.aiplayer.act.Sight;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Json;
import alu.aiplayer.nav.Goal;
import alu.aiplayer.nav.NavWorld;
import alu.aiplayer.nav.Navigator;
import alu.aiplayer.nav.Rules;

/** Walks to a container and runs one session at it. */
final class ContainerTrip {

    enum Status {
        WORKING,
        DONE,
        FAILED
    }

    final ContainerSession session;
    /** Null when there is no walk. */
    final Navigator nav;
    private boolean arrived;
    private boolean frontChecked;
    private boolean approachingMachineFace;
    private final Bot bot;
    private final int[] at;
    /** What the walk may dig out of its way: natural blocks when the task was allowed to dig, nothing otherwise. */
    private final NavWorld.BreakRule travelRule;
    String failCode;
    String failMessage;
    JsonObject failDetail;
    /**
     * Read-only checks on arrival, before the native open. Returning false ends the trip as invalid.
     * Settings that change the machine belong in the session, after a successful open.
     */
    private BooleanSupplier beforeSession;
    private String beforeSessionRefusal;

    void beforeSession(BooleanSupplier step, String refusal) {
        beforeSession = step;
        beforeSessionRefusal = refusal;
    }

    /** No walking: the container is an item the bot carries and opens in its hand. */
    ContainerTrip(Bot bot, ItemFilter opener) {
        this.bot = bot;
        at = null;
        session = new ContainerSession(bot, opener);
        nav = null;
        travelRule = Rules.NO_BREAK;
        arrived = true;
    }

    /**
     * @param dig whether the walk may dig natural blocks out of its way. It never stacks blocks to climb: that would
     *            use up the goods.
     */
    ContainerTrip(Bot bot, int[] at, boolean dig) {
        this(bot, at, new ContainerSession(bot, at[0], at[1], at[2]), Goal.reach(at[0], at[1], at[2], false), dig);
    }

    /** To the block, and opening it by a click on one face (sneaking or not): see {@link ContainerSession#via}. */
    ContainerTrip(Bot bot, int[] at, int side, boolean sneak, boolean dig) {
        this(
            bot,
            at,
            new ContainerSession(bot, at[0], at[1], at[2]).via(side, sneak),
            side >= 2 ? Goal.reachFacing(at[0], at[1], at[2], side) : Goal.reach(at[0], at[1], at[2], false),
            dig);
        frontChecked = true;
    }

    private ContainerTrip(Bot bot, int[] at, ContainerSession session, Goal goal, boolean dig) {
        this.bot = bot;
        this.at = at;
        this.session = session;
        travelRule = dig ? Rules.NATURAL_ONLY : Rules.NO_BREAK;
        nav = new Navigator(bot);
        nav.terrain(dig, false);
        nav.go(goal, travelRule, false);
    }

    /** What the session could not take without taking too much; for a result's pickupLimited. */
    JsonObject pickupLimit() {
        return Json.of("minimum", session.smallestPickup, "wanted", session.wantedPickup);
    }

    private Status fail(String code, String message, JsonObject detail) {
        failCode = code;
        failMessage = message;
        failDetail = detail;
        return Status.FAILED;
    }

    Status tick() {
        if (!arrived) {
            Navigator.Status st = nav.tick();
            if (st == Navigator.Status.WORKING) return Status.WORKING;
            if (st == Navigator.Status.FAILED) {
                String what = approachingMachineFace ? "cannot reach a machine face without operating a cover: " : "cannot get to the container: ";
                return fail(nav.failCode, what + nav.failMessage, nav.failDetail);
            }
            if (!frontChecked) {
                frontChecked = true;
                Goal front = front();
                if (front != null) {
                    nav.go(front, travelRule, false);
                    return Status.WORKING;
                }
                if (failCode != null) return Status.FAILED;
            }
            arrived = true;
        }
        if (beforeSession != null) {
            BooleanSupplier step = beforeSession;
            beforeSession = null;
            if (!step.getAsBoolean()) return fail("invalid", beforeSessionRefusal, failDetail);
        }
        return switch (session.tick()) {
            case WORKING -> Status.WORKING;
            case FAILED -> fail("out_of_reach".equals(session.failCode) ? "unreachable" : session.failCode, session.failMessage, session.failDetail);
            default -> Status.DONE;
        };
    }

    /** Where to stand instead, when being within reach here is not enough to use the block; null when it is. */
    private Goal front() {
        EntityPlayerMP p = bot.player();
        int x = at[0], y = at[1], z = at[2];
        TileEntity te = p.worldObj.getTileEntity(x, y, z);
        // Drawers are only used from the front; being within reach behind one is not enough.
        if (Drawers.is(te) && !Drawers.inFront(p, x, y, z, Drawers.front(te))) return Goal.reachFacing(x, y, z, Drawers.front(te));
        // For an unspecified face the target is the machine, never a filter on its side.
        int faces = Machines.machineAccessFaces(te);
        if (faces == 0) {
            fail("unreachable", "no machine face is known to pass a click without operating a cover; nothing was clicked", null);
            return null;
        }
        if (faces > 0 && Sight.visibleFace(p, x, y, z, faces) == null) {
            approachingMachineFace = true;
            return Sight.seeingFaces(p.worldObj, x, y, z, faces);
        }
        // So is a terminal on a cable: it is clicked on the face it is on.
        int terminal = MeNetworks.terminalSide(te, p);
        return terminal >= 2 && !Drawers.inFront(p, x, y, z, terminal) ? Goal.reachFacing(x, y, z, terminal) : null;
    }

    void stop() {
        if (nav != null) nav.stop();
        session.abort();
    }
}
