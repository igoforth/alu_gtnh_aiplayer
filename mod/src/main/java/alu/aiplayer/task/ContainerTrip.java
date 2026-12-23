package alu.aiplayer.task;

import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.act.Drawers;
import alu.aiplayer.act.Machines;
import alu.aiplayer.act.Sight;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.nav.Goal;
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
    private final Navigator nav;
    private boolean arrived;
    private boolean frontChecked;
    private boolean approachingMachineFace;
    private final Bot bot;
    private final int x, y, z;
    /** What the walk may dig out of its way: natural blocks when the task was allowed to dig, nothing otherwise. */
    private final alu.aiplayer.nav.NavWorld.BreakRule travelRule;
    String failCode;
    String failMessage;
    com.google.gson.JsonObject failDetail;
    /**
     * Read-only checks on arrival, before the native open. Returning false ends the trip as invalid.
     * Settings that change the machine belong in the session, after a successful open.
     */
    private java.util.function.BooleanSupplier beforeSession;
    private String beforeSessionRefusal;

    void beforeSession(java.util.function.BooleanSupplier step, String refusal) {
        beforeSession = step;
        beforeSessionRefusal = refusal;
    }

    /** No walking: the container is an item the bot carries and opens in its hand. */
    ContainerTrip(Bot bot, alu.aiplayer.act.ItemFilter opener) {
        this.bot = bot;
        this.x = 0;
        this.y = 0;
        this.z = 0;
        session = new ContainerSession(bot, opener);
        nav = null;
        travelRule = Rules.NO_BREAK;
        arrived = true;
        frontChecked = true;
    }

    /**
     * @param dig whether the walk may dig natural blocks out of its way. It never stacks blocks to climb: that would
     *            use up the goods.
     */
    ContainerTrip(Bot bot, int x, int y, int z, boolean dig) {
        this.bot = bot;
        this.x = x;
        this.y = y;
        this.z = z;
        session = new ContainerSession(bot, x, y, z);
        travelRule = dig ? Rules.NATURAL_ONLY : Rules.NO_BREAK;
        nav = new Navigator(bot);
        nav.terrain(dig, false);
        nav.go(Goal.reach(x, y, z, false), travelRule, false);
    }

    /** To the block, and opening it by a click on one face (sneaking or not): see {@link ContainerSession#via}. */
    ContainerTrip(Bot bot, int x, int y, int z, int side, boolean sneak, boolean dig) {
        this.bot = bot;
        this.x = x;
        this.y = y;
        this.z = z;
        session = new ContainerSession(bot, x, y, z).via(side, sneak);
        travelRule = dig ? Rules.NATURAL_ONLY : Rules.NO_BREAK;
        nav = new Navigator(bot);
        nav.terrain(dig, false);
        nav.go(side >= 2 ? Goal.reachFacing(x, y, z, side) : Goal.reach(x, y, z, false), travelRule, false);
        frontChecked = true;
    }

    /** The largest drop the walk plans, where the task was given one. Call before the first tick. */
    void maxDrop(int blocks) {
        nav.maxDrop(blocks);
    }

    Status tick() {
        if (!arrived) {
            Navigator.Status st = nav.tick();
            if (st == Navigator.Status.WORKING) return Status.WORKING;
            if (st == Navigator.Status.FAILED) {
                failCode = nav.failCode;
                failMessage = (approachingMachineFace ? "cannot reach a machine face without operating a cover: " : "cannot get to the container: ") + nav.failMessage;
                failDetail = nav.failDetail;
                return Status.FAILED;
            }
            arrived = true;
            if (!frontChecked) {
                // Drawers are only used from the front; being within reach behind one is not enough.
                frontChecked = true;
                net.minecraft.tileentity.TileEntity te = bot.player().worldObj.getTileEntity(x, y, z);
                if (Drawers.is(te) && !Drawers.inFront(bot.player(), x, y, z, Drawers.front(te))) {
                    nav.go(Goal.reachFacing(x, y, z, Drawers.front(te)), travelRule, false);
                    arrived = false;
                    return Status.WORKING;
                }
                // For an unspecified face the target is the machine, never a filter on its side.
                int faces = Machines.machineAccessFaces(te);
                if (faces == 0) {
                    failCode = "unreachable";
                    failMessage = "no machine face is known to pass a click without operating a cover; nothing was clicked";
                    return Status.FAILED;
                }
                if (faces > 0 && Sight.visibleFace(bot.player(), x, y, z, faces) == null) {
                    approachingMachineFace = true;
                    nav.go(Sight.seeingFaces(bot.player().worldObj, x, y, z, faces), travelRule, false);
                    arrived = false;
                    return Status.WORKING;
                }
                // So is a terminal on a cable: it is clicked on the face it is on.
                int terminal = alu.aiplayer.act.MeNetworks.terminalSide(te, bot.player());
                if (terminal >= 2 && !Drawers.inFront(bot.player(), x, y, z, terminal)) {
                    nav.go(Goal.reachFacing(x, y, z, terminal), travelRule, false);
                    arrived = false;
                    return Status.WORKING;
                }
            }
        }
        if (beforeSession != null) {
            java.util.function.BooleanSupplier step = beforeSession;
            beforeSession = null;
            if (!step.getAsBoolean()) {
                failCode = "invalid";
                failMessage = beforeSessionRefusal;
                return Status.FAILED;
            }
        }
        ContainerSession.Status st = session.tick();
        if (st == ContainerSession.Status.WORKING) return Status.WORKING;
        if (st == ContainerSession.Status.FAILED) {
            failCode = "out_of_reach".equals(session.failCode) ? "unreachable" : session.failCode;
            failMessage = session.failMessage;
            failDetail = session.failDetail;
            return Status.FAILED;
        }
        return Status.DONE;
    }

    void stop() {
        if (nav != null) nav.stop();
        session.abort();
    }
}
