package alu.aiplayer.task;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import net.minecraft.entity.item.EntityItem;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.inventory.Container;
import net.minecraft.inventory.IInventory;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.util.AxisAlignedBB;
import net.minecraft.world.World;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.act.Claims;
import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.act.Controls;
import alu.aiplayer.act.Inventories;
import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.act.Machines;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Json;
import alu.aiplayer.nav.Rules;
import alu.aiplayer.queue.BlockQueue;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Kinds;
import alu.aiplayer.util.Names;
import alu.aiplayer.world.WorldQueries;
import alu.aiplayer.world.wiring.Feeds;

/**
 * Runs a batch through a GregTech machine: puts the given items in and sees that it starts; with {@code collect} it
 * then waits while the machine works and brings back what comes out. If the machine does not start (no power, no such
 * recipe, a missing circuit or fluid) the inputs are taken out again and the task says so. What the machine made is
 * counted as it works (the rounds it finishes, by its own record of each recipe), apart from what is brought back:
 * its auto-output, a cover or a pipe may move the products on while it works, and the task follows them where a
 * player could: the containers they were pushed into, what dropped beside the machine, and fluid into containers the
 * bot carries.
 * <p>
 * The machine is used in turns ({@link alu.aiplayer.act.Turn}): the task waits for its own at the machine, and keeps
 * it until it ends; a batch it leaves running keeps the machine for the bot until its products are out. When its turn
 * comes it leaves a machine alone that is busy with something else (a recipe nobody in line started, inputs that are
 * not the bot's, something that feeds it by itself), unless told to {@code override}.
 * <p>
 * A single-block machine is loaded and emptied at the machine itself. A multiblock is named by its controller and
 * used the way a player uses one by hand: items into an input bus, cells of fluid into an input hatch, the
 * programmed circuit set on the bus, products out of the output buses.
 */
public final class ProcessTask extends TripTask {

    private static final int START_WAIT = 60;
    /** A multiblock looks for work about once a second and may first have to check its structure. */
    private static final int START_WAIT_MULTI = 200;
    private static final int DRAIN_WAIT = 60;

    private final int[] at;
    private final List<ItemFilter> inputs;
    /** Which inputs the recipe does not use up (a mould, a shape): {@code stays} on the input. */
    private final boolean[] stays;
    /** How many of each input are still to go in; after loading, what did not. */
    private int[] inputsLeft;
    private final List<ItemFilter> fluids;
    private final int circuit;
    private final int[] wantedBus;
    private final List<ItemFilter> expect;
    private final int limitTicks;

    private boolean multi;
    private boolean controllerInputs;
    private boolean monitoring;
    private int[] residentInputs;
    /** A machine known only by its screen; whether it is working is told from its contents changing. */
    private boolean plain;
    private long contents;
    private int unchanged;
    private int[] loadAt;
    private int[] hatchAt;
    private final List<int[]> unloadAt = new ArrayList<>();
    /** Chests an output bus hands its contents on to; looked into only for what the caller said to expect. */
    private final List<int[]> passedTo = new ArrayList<>();
    private final JsonArray passedToJson = new JsonArray();
    private int unloadIndex;
    private int oldCircuit = -1;
    private boolean circuitSet;

    private int stage;
    private int waited;
    private int idle;
    private boolean ran;
    private int put;
    private int poured;
    private int lastPoured;
    private Map<String, Integer> before;
    /** Actual receipts from the output collection stage, including partial pickups and stock already there. */
    private final List<Kinds> pickups = new ArrayList<>();
    private final ProcessFluids fluidReceipt = new ProcessFluids();
    private boolean timedOut;

    public ProcessTask(JsonObject params) {
        super("process", params);
        at = Params.pos(params, "machine");
        inputs = Inventories.filters(J.array(params, "inputs"));
        fluids = Inventories.filters(J.array(params, "fluids"));
        if (inputs.size() > 9 || fluids.size() > 4) {
            throw new IllegalArgumentException("inputs must list 0 to 9 items (fluids: up to 4 kinds of filled cells)");
        }
        Params.requireCounts(inputs, "each input needs a count");
        stays = new boolean[inputs.size()];
        JsonArray raw = J.array(params, "inputs");
        for (int i = 0; i < stays.length; i++) stays[i] = J.bool(raw.get(i).getAsJsonObject(), "stays", false);
        Params.requireCounts(fluids, "each fluid needs a count");
        circuit = J.has(params, "circuit") ? J.i(params, "circuit", 0) : -1;
        if (circuit > 24) throw new IllegalArgumentException("circuit is a number from 0 (none) to 24");
        wantedBus = J.has(params, "bus") ? Params.pos(params, "bus") : null;
        expect = Inventories.filters(J.array(params, "expect"));
        limitTicks = 20 * Params.clamp(J.i(params, "wait", 180), 5, 3600);
        collect = J.bool(params, "collect", false);
        override = J.bool(params, "override", false);
        failIfBusy = Params.failIfBusy(params);
        if (J.has(params, "expectFluids")) {
            expectFluids = new LinkedHashSet<>();
            for (JsonElement e : J.array(params, "expectFluids")) expectFluids.add(e.getAsString());
        } else expectFluids = null;
        observing = inputs.isEmpty() && fluids.isEmpty();
        if (observing) Params.requireCounts(expect, "observing existing work needs a count for each expected item");
    }

    /**
     * Whether the task waits for the machine and takes out what it made. Without it the task puts the inputs in,
     * sees that the machine has started, and goes: what a player does with a machine that takes minutes. Nothing is
     * collected then and the circuit setting stays as it was set; the products are taken out later, like out of
     * any container.
     */
    private final boolean collect;
    /** Whether a machine that is busy with something else is loaded all the same, once it is the bot's turn. */
    private final boolean override;
    /** Whether the task fails where it would wait: for its turn, and for a busy machine to be idle and empty. */
    private final boolean failIfBusy;
    /** Fluids to take into carried containers when collecting; null: the fluids the machine was seen to make. */
    private final Set<String> expectFluids;
    private boolean left;
    private JsonObject leftState;

    @Override
    public void start(Bot bot) {
        super.start(bot);
        if (!withinTravel(at[0], at[2])) return;
        TileEntity te = machine();
        if (te == null) {
            fail("unloaded", "that place is not loaded; go closer first", Json.pos(at));
            return;
        }
        if (!Machines.isRunnable(te)) {
            // Not a kind of machine this mod can read. It can still be used the way a player uses any machine:
            // put things into its screen, wait for what it holds to stop changing, take what it made.
            if (!(te instanceof IInventory)) {
                fail("invalid", "there is nothing at that position that things can be put into", Json.pos(at));
                return;
            }
            plain = true;
        }
        multi = Machines.isMultiblock(te);
        if (observing) {
            if (plain) {
                fail("invalid", "this machine's running recipe cannot be read; use its screen or withdraw to collect existing products");
                return;
            }
            loadAt = at;
            if (multi) for (TileEntity port : Machines.ports(te, "output bus")) unloadAt.add(Params.pos(port));
            if (unloadAt.isEmpty()) unloadAt.add(at);
            goTo(at);
            trip.beforeSession(() -> {
                busyBefore = Machines.working(machine());
                existingOutputs = outputContents();
                return true;
            }, "could not observe the machine");
            stage = 10;
            phase = "going to observe existing processing (no inputs added)";
            return;
        }
        if (!multi) {
            if (!fluids.isEmpty()) {
                fail("invalid", "fluids from cells are only poured into a multiblock's input hatch; this is a single-block machine");
                return;
            }
            loadAt = at;
            unloadAt.add(at);
        } else {
            String why = Machines.idleReason(te);
            List<TileEntity> buses = Machines.ports(te, "input bus");
            controllerInputs = buses.isEmpty() && wantedBus == null;
            if (!controllerInputs && (buses.isEmpty() || Machines.ports(te, "output bus")
                .isEmpty() && !inputs.isEmpty())) {
                fail(
                    "invalid",
                    "the multiblock has no usable " + (buses.isEmpty() ? "input" : "output")
                        + " bus"
                        + (why == null ? "" : ": " + why),
                    Machines.describe(te));
                return;
            }
            TileEntity bus = null;
            for (TileEntity b : buses) {
                if (wantedBus != null ? Arrays.equals(Params.pos(b), wantedBus) : bus == null || emptySlots(b) > emptySlots(bus)) bus = b;
            }
            if (bus == null && !controllerInputs) {
                fail("invalid", "bus is not one of this machine's input buses", Machines.describe(te));
                return;
            }
            loadAt = controllerInputs ? at : Params.pos(bus);
            if (controllerInputs && Machines.ports(te, "output bus").isEmpty()) unloadAt.add(at);
            for (TileEntity b : Machines.ports(te, "output bus")) {
                unloadAt.add(Params.pos(b));
                for (TileEntity next : WorldQueries.passesTo(b.getWorldObj(), b)) {
                    int[] pos = Params.pos(next);
                    passedTo.add(pos);
                    passedToJson.add(Json.put(Json.pos(pos), "name", WorldQueries.blockName(next.getBlockType(), next.getBlockMetadata())));
                }
            }
            if (!fluids.isEmpty()) {
                List<TileEntity> hatches = Machines.ports(te, "input hatch");
                if (hatches.isEmpty()) {
                    fail("invalid", "the multiblock has no input hatch to pour fluids into", Machines.describe(te));
                    return;
                }
                hatchAt = Params.pos(hatches.get(0));
            }
        }
        if (inputs.isEmpty()) {
            beginPouring();
        } else {
            phase = multi ? "going to the input bus" : "going to the machine";
            CountedDeposit plan = new CountedDeposit(inputs, false);
            inputsLeft = plan.left;
            goTo(loadAt).deposit(plan);
            if (controllerInputs) trip.session.processingSlots();
            // Read the baseline on arrival. Selecting a circuit is a player action; wait for the usable screen.
            trip.beforeSession(() -> {
                TileEntity m = machine();
                busyBefore = !plain && m != null && Machines.working(m);
                beginMonitoring();
                if (circuit < 0) return true;
                // A machine with no circuit setting has none: clearing it (0) is already done.
                if (Machines.circuit(tile(loadAt)) < 0) return circuit == 0;
                trip.session.beforeScreenDeposit(this::selectLoadCircuit,
                    "the open input screen did not allow the requested circuit setting; nothing was put in");
                return true;
            }, "this " + (multi ? "input bus" : "machine") + " has no programmed-circuit setting; nothing was put in");
        }
        if (trip != null) trip.gate(this::clearToLoad);
    }

    // ---- a machine that is busy with something else --------------------------------------------------------

    /** The error code of a task that left a busy machine alone. */
    private static final String MACHINE_BUSY = "machine_busy";
    /** The block the bot's claim on the machine is kept at, once its turn has come. */
    private BlockQueue.Key ownKey;
    private int busyLooks;
    private String phaseBeforeBusy;
    /** What the machine was busy with when the bot loaded it all the same ({@code override}). */
    private JsonArray busyFound = new JsonArray();
    /** The bot whose claim lapsed with its products still in the machine, when the bot's turn came. */
    private JsonObject lapsed;

    @Override
    protected boolean keepsTurnAt(int[] where) {
        if (Arrays.equals(where, at) || Arrays.equals(where, loadAt) || Arrays.equals(where, hatchAt)) return true;
        for (int[] p : unloadAt) if (Arrays.equals(p, where)) return true;
        return false;
    }

    /**
     * Asked once the machine is the bot's, before anything is opened: whether it may be loaded. A machine busy with
     * something else is waited for until it is idle and empty, looked at once a second; what feeds it by itself does
     * not go away, so that fails at once, as everything does with {@code failIfBusy}. {@code override} loads it as
     * it is.
     */
    private ContainerTrip.Status clearToLoad() {
        if (busyLooks++ % 20 != 0) return ContainerTrip.Status.WORKING;
        TileEntity te = machine();
        if (te == null) return trip.refuse("invalid", "the machine is gone", Json.pos(at));
        if (ownKey == null) {
            ownKey = trip.held();
            JsonObject view = ownKey == null ? null : Claims.queue().view(ownKey, Claims.now());
            lapsed = view == null ? null : J.object(view, "lapsed");
        }
        JsonArray busy = busyWith(te);
        if (busy.size() == 0 || override) {
            busyFound = busy;
            if (phaseBeforeBusy != null) {
                phase = phaseBeforeBusy;
                note = "";
            }
            return ContainerTrip.Status.DONE;
        }
        boolean fed = false;
        List<String> why = new ArrayList<>();
        for (JsonElement e : busy) {
            fed |= "fed".equals(J.str(e.getAsJsonObject(), "reason", ""));
            why.add(J.str(e.getAsJsonObject(), "text", ""));
        }
        String said = String.join("; ", why);
        if (fed || failIfBusy) {
            JsonObject detail = plain ? Json.pos(at) : Machines.describe(te);
            if (detail == null) detail = Json.pos(at);
            detail.add("busy", busy);
            return trip.refuse(
                MACHINE_BUSY,
                "the machine is busy with something else: " + said
                    + ". Nothing was put in and its circuit was not changed"
                    + (fed ? "; what feeds it stays, so waiting does not change that" : "; without failIfBusy the task waits until it is idle and empty")
                    + ". override: true loads it as it is",
                detail);
        }
        if (phaseBeforeBusy == null) phaseBeforeBusy = phase;
        phase = "waiting for the machine to be idle and empty";
        note = said;
        return ContainerTrip.Status.WORKING;
    }

    /**
     * What the machine is busy with that is not this bot's: [{reason: "running" | "inputs" | "fed", text, …}].
     * Running a recipe and items in the input slots count unless the bot has a batch of its own in the machine, and
     * only for a machine this mod can read; what feeds it by itself always counts. The programmed circuit never
     * does.
     */
    private JsonArray busyWith(TileEntity te) {
        JsonArray out = new JsonArray();
        boolean own = ownKey != null && Claims.queue().runs(ownKey, bot.name);
        List<TileEntity> buses = multi ? Machines.ports(te, "input bus") : Collections.emptyList();
        if (!plain && !own) {
            if (Machines.working(te)) {
                JsonArray making = Machines.making(te);
                out.add(Json.of(
                    "reason", "running", "making", Json.some(making), "progress", Machines.progress(te), "maxProgress", Machines.maxProgress(te),
                    "text", "it is running a recipe that nobody in line started" + (making.size() > 0 ? " (making " + kindsText(making) + ")" : "")));
            }
            Kinds held = new Kinds();
            Slots.addTo(held, Slots.stacks(te, Machines.inputSlots(te)));
            for (TileEntity bus : buses) Slots.addTo(held, Slots.stacks(bus, Machines.inputSlots(bus)));
            if (!held.isEmpty()) {
                out.add(Json.of(
                    "reason", "inputs", "items", held.toJson(),
                    "text", "its input " + (multi ? "buses" : "slots") + " hold items that are not this bot's: " + kindsText(held.toJson())));
            }
        }
        JsonArray by = Feeds.ofMachine(te.getWorldObj(), te);
        if (by.size() > 0) {
            List<String> each = new ArrayList<>();
            for (JsonElement e : by) {
                JsonObject f = e.getAsJsonObject();
                JsonObject into = J.object(f, "into");
                String where = "on the " + J.str(f, "face", "?") + " face"
                    + (into == null ? "" : " of the " + J.str(into, "kind", "port") + " at (" + J.i(into, "x", 0) + ", " + J.i(into, "y", 0) + ", " + J.i(into, "z", 0) + ")");
                each.add(J.bool(f, "cover", false)
                    ? "the cover " + J.str(f, "name", "?") + " " + where + " (set to: " + J.str(f, "setting", "?") + ")"
                    : J.str(f, "name", "?") + " at (" + J.i(f, "x", 0) + ", " + J.i(f, "y", 0) + ", " + J.i(f, "z", 0) + ") " + where + " (" + J.str(f, "kind", "pipe") + ", " + J.str(f, "setting", "joined") + ")");
            }
            out.add(Json.of("reason", "fed", "by", by, "text", "something feeds it by itself: " + String.join(", ", each)));
        }
        return out;
    }

    /** After opening, before the first ingredient: use the circuit of this machine/bus, not another panel's. */
    private boolean selectLoadCircuit(Container screen) {
        TileEntity where = tile(loadAt);
        oldCircuit = Machines.circuit(where);
        if (oldCircuit < 0) return false;
        if (oldCircuit != circuit && !Controls.selectMachineCircuit(screen, where, circuit)) return false;
        // An earlier batch left running may own the current setting; keep its original restoration value.
        CircuitNote prior = bot.manager().circuitNoteAt(bot.name, bot.player().dimension, loadAt);
        if (prior != null && prior.set == oldCircuit) joined = prior;
        circuitSet = oldCircuit != circuit || joined != null;
        return true;
    }

    private static int emptySlots(TileEntity bus) {
        return Collections.frequency(Slots.stacks(bus, Machines.inputSlots(bus)), null);
    }

    private TileEntity tile(int[] p) {
        EntityPlayerMP pl = bot.player();
        return pl.worldObj.blockExists(p[0], p[1], p[2]) ? pl.worldObj.getTileEntity(p[0], p[1], p[2]) : null;
    }

    private TileEntity machine() {
        return tile(at);
    }

    private void beginPouring() {
        phase = "pouring fluids into the input hatch";
        // A hatch takes one cell at a time and empties it over the next moments; one cell per visit of its slot.
        goTo(hatchAt).deposit(new CountedDeposit(fluids, false));
        trip.beforeSession(() -> { if (!monitoring) beginMonitoring(); return true; }, "could not observe before pouring");
        stage = 5;
    }

    /** What the machine's tanks (a multiblock's output hatches) hold, to tell afterwards whether that changed. */
    private JsonArray fluidState() {
        try {
            TileEntity m = machine();
            if (m == null) return new JsonArray();
            if (multi) {
                JsonArray hatches = new JsonArray();
                for (TileEntity hatch : Machines.ports(m, "output hatch")) hatches.add(Machines.describePort(hatch));
                if (hatches.size() > 0) return hatches;
                // A controller with no output hatches can have tanks of its own.
            }
            return Machines.tanks(m);
        } catch (Throwable t) {
            return new JsonArray();
        }
    }

    private void beginMonitoring() {
        fluidReceipt.start(fluidState());
        TileEntity te = machine();
        if (te instanceof IInventory) contents = fingerprint((IInventory) te);
        residentInputs = inputCounts();
        lookAround();
        monitoring = true;
        observeMachine();
    }

    /** Start watching before the first deposit click: a fast recipe can finish before loading closes its GUI. */
    private void observeMachine() {
        TileEntity te = machine();
        if (plain || te == null) return;
        watchRounds(te);
        if (Machines.working(te)) {
            sawWorking = true;
            ran = true;
            if (making == null || making.size() == 0) making = Machines.making(te);
        }
        if (ran && !tripped && Machines.wasShutdown(te)) {
            tripped = true;
            tripReason = Machines.stallReason(te);
        }
    }

    private void beginWaiting() {
        // For unreadable machines, loading itself is not evidence that processing started.
        if (plain && machine() instanceof IInventory) contents = fingerprint((IInventory) machine());
        before = carried();
        phase = "waiting for the machine";
        stage = 1;
        waited = 0;
    }

    // ---- what the machine does while it is watched, and where its products go ------------------------------

    /** Recipe runs the machine was seen to finish while the task watched it. */
    private int rounds;
    /** What those runs made, by the machine's own record of each recipe as it started it. */
    private final Kinds made = new Kinds();
    private int lastProgress, lastMax;
    private Object lastToken;
    private JsonArray lastMaking;

    /**
     * Called every tick while the machine works: a run has ended when the recipe it was on is gone, its progress went
     * back, or it holds the products of a new recipe. A stopped multiblock can discard unfinished work. A GT basic
     * machine switched off in mid-round can still run its last tick and deliver; switching off prevents the next start.
     */
    private void watchRounds(TileEntity te) {
        int max = Machines.maxProgress(te), progress = Machines.progress(te);
        Object token = max > 0 ? Machines.recipeToken(te) : null;
        boolean lastTickFinished = Machines.isProcessor(te) && max == 0 && lastProgress == lastMax - 1;
        boolean ended = lastMax > 0 && (lastTickFinished || (Machines.allowedToWork(te)
            && (max == 0 || (progress >= 0 && progress < lastProgress) || (token != null && lastToken != null && token != lastToken))));
        if (ended) {
            rounds++;
            fluidReceipt.completed();
            if (lastMaking != null) for (JsonElement e : lastMaking) made.add(e.getAsJsonObject());
        }
        if (max <= 0) lastMaking = null;
        else if (ended || lastMaking == null || token != lastToken) {
            lastMaking = Machines.making(te);
            fluidReceipt.recipe(Machines.recipeFluids(te));
        }
        lastMax = max;
        lastProgress = progress;
        lastToken = token;
    }

    /**
     * The containers around the machine (around a multiblock's output buses): where its products land when its
     * auto-output, a cover or a pipe moves them on. Each {x, y, z, side, fromX, fromY, fromZ}, with what it held
     * once the machine was loaded.
     */
    private final List<int[]> around = new ArrayList<>();
    private final List<Map<String, JsonObject>> aroundBefore = new ArrayList<>();
    /** Products found in those containers at the end: [{x, y, z, name, side?, bus?, items}]. */
    private JsonArray elsewhere = new JsonArray();
    /** Nothing was collected despite a completed round: configuration is a clue, not proof of a destination. */
    private boolean uncollected;

    private void lookAround() {
        around.clear();
        aroundBefore.clear();
        World w = bot.player().worldObj;
        Set<String> skip = new HashSet<>();
        skip.add(at[0] + "," + at[1] + "," + at[2]);
        for (int[] p : unloadAt) skip.add(p[0] + "," + p[1] + "," + p[2]);
        for (int[] from : multi ? unloadAt : java.util.Collections.singletonList(at)) {
            TileEntity source = tile(from);
            if (source == null) continue;
            for (int[] p : WorldQueries.around(w, source)) {
                if (!skip.add(p[0] + "," + p[1] + "," + p[2])) continue;
                around.add(new int[] { p[0], p[1], p[2], p[3], from[0], from[1], from[2] });
                aroundBefore.add(WorldQueries.holds(w, w.getTileEntity(p[0], p[1], p[2])));
            }
        }
    }

    /**
     * What turned up in the containers around the machine while it ran: the kinds it made (for a machine whose
     * recipes cannot be read, any kind that is not one of the inputs), by how many more of each there are now.
     */
    private JsonArray foundAround() {
        JsonArray out = new JsonArray();
        World w = bot.player().worldObj;
        Set<String> kinds = new HashSet<>(made.keys());
        if (making != null) for (JsonElement e : making) kinds.add(Kinds.key(e.getAsJsonObject()));
        for (int i = 0; i < around.size(); i++) {
            int[] p = around.get(i);
            TileEntity t = w.blockExists(p[0], p[1], p[2]) ? w.getTileEntity(p[0], p[1], p[2]) : null;
            if (t == null) continue;
            Map<String, JsonObject> was = aroundBefore.get(i);
            JsonArray items = new JsonArray();
            for (Map.Entry<String, JsonObject> e : WorldQueries.holds(w, t)
                .entrySet()) {
                if (plain ? names(inputs, e.getKey()) : !kinds.contains(e.getKey())) continue;
                JsonObject had = was.get(e.getKey());
                int more = J.i(e.getValue(), "count", 0) - J.i(had, "count", 0);
                if (more > 0) items.add(Json.put(Json.copy(e.getValue(), new JsonObject()), "count", more));
            }
            if (items.size() == 0) continue;
            String name = Machines.name(t);
            JsonObject c = Json.put(
                J.pos(p[0], p[1], p[2]),
                "name", J.prim(name != null ? name : WorldQueries.blockName(t.getBlockType(), t.getBlockMetadata())),
                "side", p[3] >= 0 ? Machines.SIDES[p[3]] : null,
                "bus", multi ? J.pos(p[4], p[5], p[6]) : null,
                "items", items);
            out.add(c);
        }
        return out;
    }

    /** Whether one of the filters is for this kind ("id@meta"). */
    private static boolean names(List<ItemFilter> filters, String key) {
        int at = key.lastIndexOf('@');
        ItemStack probe = null;
        for (ItemFilter f : filters) {
            if (f.meta < 0 ? key.startsWith(f.id + "@") : key.equals(f.id + "@" + f.meta)) return true;
            if (f.ore != null && at > 0) {
                if (probe == null) {
                    net.minecraft.item.Item it = Names.item(key.substring(0, at));
                    if (it != null) {
                        try {
                            probe = new ItemStack(it, 1, Integer.parseInt(key.substring(at + 1)));
                        } catch (NumberFormatException ignored) {}
                    }
                }
                if (probe != null && f.matches(probe)) return true;
            }
        }
        return false;
    }

    @Override
    public void tick() {
        if (observing) {
            tickObservation();
            return;
        }
        if (monitoring) observeMachine();
        if (stage == 21) {
            if (drops.tick()) return;
            endDrops();
            return;
        }
        boolean walking = stage != 1 && stage != 6 && trip != null;
        ContainerTrip.Status st = walking ? trip.tick() : ContainerTrip.Status.DONE;
        if (st == ContainerTrip.Status.WORKING) return;
        boolean failed = st == ContainerTrip.Status.FAILED;
        switch (stage) {
            case 0: { // loading
                if (failed) {
                    restoreCircuit();
                    fail(trip);
                    return;
                }
                TileEntity te = machine();
                if (!(te instanceof IInventory)) {
                    fail("invalid", "the machine is gone", Json.pos(at));
                    return;
                }
                put = trip.session.moved;
                noteLoading();
                if (put <= 0) {
                    restoreCircuit();
                    fail(
                        "invalid",
                        "none of the inputs went in: they are not in the inventory, or the input "
                            + (multi ? "bus is full" : "slots are occupied"),
                        Machines.describe(te));
                    return;
                }
                if (hatchAt != null) beginPouring();
                else beginWaiting();
                break;
            }
            case 5: // cells into the hatch
                if (failed) {
                    restoreCircuit();
                    fail(trip);
                    return;
                }
                lastPoured = trip.session.moved;
                poured += lastPoured;
                if (poured == 0) {
                    phase = "taking the inputs back";
                    notStarted = "no cell went into the input hatch: there is none in the inventory, or the hatch's slot is occupied";
                    takeBackOwn(3);
                    return;
                }
                waited = 0;
                stage = 6;
                break;
            case 6: // the hatch empties the cells one a tick, as long as it has room for the fluid
                if (++waited < Math.max(DRAIN_WAIT, 4 * lastPoured) && !hatchDrained()) return;
                collect(hatchAt);
                stage = 7;
                break;
            case 7: // the empty cells are back; now any full ones the hatch had no room for
                collect(hatchAt).fromInputSlots();
                stage = 8;
                break;
            case 8: // full cells that came back were not poured after all
                poured -= trip.session.moved;
                beginWaiting();
                break;
            case 1: { // working
                TileEntity te = machine();
                if (!(te instanceof IInventory)) {
                    fail("invalid", "the machine is gone");
                    return;
                }
                waited++;
                boolean active;
                if (plain) {
                    long now = fingerprint((IInventory) te);
                    unchanged = now == contents ? unchanged + 1 : 0;
                    ran |= now != contents;
                    contents = now;
                    // Still "working" for a while after the last change: a furnace takes ten seconds an item.
                    active = ran && unchanged < 240;
                } else {
                    active = Machines.isActive(te);
                    if (!takenBack && !busyBefore && otherRecipe() != null) {
                        // It is making none of what these inputs are for: what is still in its input slots comes back
                        // out at once, the way a player stops a machine seen making the wrong thing.
                        takenBack = true;
                        phase = "taking the inputs back: the machine is making something else";
                        takeBackOwn(9);
                        return;
                    }
                }
                ran |= active;
                idle = active ? 0 : idle + 1;
                // Left to run: the active flag lingers a moment after a recipe ends, so it counts only once a recipe
                // is seen running, or the inputs were taken (a recipe short enough to start and end between two looks).
                boolean started = plain || sawWorking || (ran && (fingerprint((IInventory) te) != contents || inputsUsedUp()));
                if (!collect && started) {
                    // It runs (a machine this mod cannot read is taken at its word once the things are in).
                    left = true;
                    leftState = plain ? null : Machines.describe(te);
                    // The setting stays: every round still to come needs it. Set back when the bot collects.
                    noteCircuit();
                    done();
                    return;
                }
                if (!ran && waited > (multi || plain ? START_WAIT_MULTI : START_WAIT)) {
                    // It never started. Take the inputs back out rather than leave them sitting there.
                    phase = "taking the inputs back";
                    notStarted = plain ? null : Machines.stallReason(te);
                    takeBackOwn(3);
                } else {
                    // While a single-block machine waits out GT's 100-tick powerfail stutter cooldown, maxProgress
                    // stays > 0 even though inputs were already consumed into its pending output buffer.
                    boolean inRound = !plain && Machines.maxProgress(te) > 0;
                    boolean finishedInputs = ran && !inRound && idle > (multi ? 40 : 15) && inputsUsedUp();
                    boolean stalledOrIdle = ran && ((!plain && Machines.wasShutdown(te)) || idle > (inRound ? 120 : 100));
                    if (finishedInputs || stalledOrIdle || waited > limitTicks) {
                        timedOut = waited > limitTicks;
                        phase = "collecting the output";
                        unloadIndex = 0;
                        ContainerSession outputs = collect(unloadAt.get(0));
                        // A single-block machine's tank is on the screen its output slots are on.
                        if (!multi) outputs.thenOnScreen(takerAt(at)::step);
                        pickups.add(outputs.received);
                        stage = 2;
                    }
                }
                break;
            }
            case 2: { // unloading, one output place after another
                if (failed && unloadIndex + 1 >= unloadAt.size() + passedTo.size()) {
                    restoreCircuit();
                    fail(trip);
                    return;
                }
                if (++unloadIndex < unloadAt.size()) {
                    pickups.add(collect(unloadAt.get(unloadIndex)).received);
                    return;
                }
                int beyond = unloadIndex - unloadAt.size();
                List<ItemFilter> still = beyond < passedTo.size() ? stillExpected() : Collections.emptyList();
                if (!still.isEmpty()) {
                    phase = "looking where the output bus passes things on";
                    pickups.add(goTo(passedTo.get(beyond)).withdraw(still).received);
                    return;
                }
                nextRoute();
                break;
            }
            case 20: // a container the machine pushed products into
                if (failed) pushed.failure = trip.failCode + ": " + trip.failMessage;
                nextRoute();
                break;
            case 22: // an output hatch's screen
                if (failed) takers.get(takers.size() - 1).failure = trip.failCode + ": " + trip.failMessage;
                nextRoute();
                break;
            case 4:
                noteReturned(failed);
                finish();
                break;
            case 9: // taking back what has not gone into the other recipe; the machine finishes the round it is on
                noteReturned(failed);
                if (!collect) {
                    // Not left running on the wrong thing, and not waited on either: the round it is on is its own.
                    restoreCircuit();
                    elsewhere = foundAround();
                    failOtherRecipe(true);
                    return;
                }
                // Back to watching: once the round it is on has ended its products are collected as usual, and the
                // task ends as failed (finish).
                phase = "waiting for the round it is on";
                stage = 1;
                break;
            default: { // inputs taken back after the machine did not start
                noteReturned(failed);
                restoreCircuit();
                elsewhere = foundAround();
                TileEntity te = machine();
                fail(
                    "invalid",
                    "no recipe start was observed"
                        + (notStarted != null ? ": " + expandPeriod(notStarted)
                            : ": check power, circuit, fluid and recipe compatibility.")
                        + (inputs.isEmpty() ? "" : " returnedInputs lists only inputs actually taken back; inputsNotReturned may have been consumed, moved on, or remain in the machine."),
                    te == null || plain ? null : Machines.describe(te));
                break;
            }
        }
    }

    /** Zero added inputs means watching/collecting existing processing, never claiming to start our own batch. */
    private final boolean observing;
    private JsonArray existingOutputs = new JsonArray();
    private boolean observationStopped;
    private JsonObject pickupLimited;
    private String observationStopReason;

    private JsonArray outputContents() {
        Kinds held = new Kinds();
        for (int[] pos : unloadAt) {
            TileEntity te = tile(pos);
            Slots.addTo(held, Slots.stacks(te, Machines.outputSlots(te)));
        }
        return held.toJson();
    }

    private void tickObservation() {
        TileEntity te = machine();
        if (te == null) {
            fail("invalid", "the machine is gone");
            return;
        }
        if (stage == 10) {
            if (!tripDone()) return;
            before = carried();
            fluidReceipt.start(fluidState());
            phase = "observing existing processing (not a batch started by this task)";
            stage = 11;
        }
        waited++;
        if (Machines.working(te)) {
            sawWorking = true;
            ran = true;
            making = Machines.making(te);
            idle = 0;
        } else idle++;
        watchRounds(te);
        boolean matchesCurrent = expect.isEmpty() || making == null || making.size() == 0;
        if (making != null) for (JsonElement e : making) if (isExpected(Kinds.key(e.getAsJsonObject()))) matchesCurrent = true;
        if (!matchesCurrent) {
            if (trip != null) trip.stop();
            fail("invalid", "the existing machine recipe does not make the expected items; no inputs or circuit were changed; observed: " + kindsText(making));
            return;
        }
        timedOut = waited > limitTicks;
        observationStopped = timedOut || idle > (multi ? START_WAIT_MULTI : START_WAIT);
        if (stage == 12) {
            if (!tripDone()) return;
            // Preserve the first blocked pickup before moving to another bus (which replaces trip).
            // A later bus may satisfy the goal, but it must not hide why earlier stock could not be taken.
            if (trip.session.pickupLimited && pickupLimited == null) {
                pickupLimited = Json.put(trip.pickupLimit(), "container", Json.pos(unloadAt.get(unloadIndex)));
            }
            if (++unloadIndex < unloadAt.size() && !stillExpected().isEmpty()) {
                collectObserved();
                return;
            }
            if (pickupLimited != null && !stillExpected().isEmpty()) {
                observationStopReason = "pickup_limited";
                fail("invalid", "cannot collect the requested count without taking extra: an output slot's smallest native pickup was "
                    + J.i(pickupLimited, "minimum", 0) + ", but only " + J.i(pickupLimited, "wanted", 0)
                    + " more were requested there. That stack was left untouched; outputs lists only what was actually collected; still missing: "
                    + kindsText(missingOutputs()));
                return;
            }
            if (observationStopped || stillExpected().isEmpty()) { finishObservation(); return; }
            stage = 11;
        }
        if (!collect && (sawWorking || existingOutputs.size() > 0)) {
            // Observation only: no "left/started" success flag or circuit watch for somebody else's processing.
            leftState = Machines.describe(te);
            done();
            return;
        }
        boolean available = false;
        for (JsonElement e : outputContents()) if (isExpected(Kinds.key(e.getAsJsonObject()))) available = true;
        if (!expect.isEmpty() && !unloadAt.isEmpty() && (available || observationStopped)) {
            unloadIndex = 0;
            collectObserved();
            stage = 12;
        } else if (observationStopped) {
            finishObservation();
        }
    }

    private JsonArray missingOutputs() {
        JsonArray missing = new JsonArray();
        for (ItemFilter f : stillExpected()) {
            JsonObject item = Names.describe(new ItemStack(f.item, f.count, Math.max(0, f.meta)));
            if (f.meta < 0) item.remove("meta");
            missing.add(item);
        }
        return missing;
    }

    /** Completing the observation is not the same thing as completing a requested collection. */
    private void finishObservation() {
        if (collect && !expect.isEmpty() && !stillExpected().isEmpty()) {
            TileEntity te = machine();
            String why = te == null || plain ? null : Machines.stallReason(te);
            observationStopReason = timedOut ? "wait_limit" : "machine_idle";
            fail(
                "invalid",
                "observation stopped "
                    + (timedOut ? "at the wait limit" : "because the machine is idle" + (why != null ? " (" + why + ")" : ""))
                    + " before the requested outputs were collected; still missing: " + kindsText(missingOutputs())
                    + ". outputs lists what was actually collected; no inputs, circuit or mould were changed",
                te == null || plain ? null : Machines.describe(te));
            return;
        }
        // A later output bus supplied the goal despite an earlier slot's pickup limit.
        pickupLimited = null;
        if (collect) bot.manager().collectedAt(bot, at);
        done();
    }

    private void collectObserved() {
        // Output slots only; never resident moulds.
        pickups.add(goTo(unloadAt.get(unloadIndex)).withdraw(stillExpected()).boundedWithdrawal().received);
    }

    // ---- collecting: where the products went besides the output slots ------------------------------------------

    /** Blocks around the machine in which dropped products are looked for: about what a player standing at it sees. */
    private static final int DROP_RANGE = 3;
    private static final int DROP_TICKS = 20 * 30;

    /** A container the machine pushed products into, and what was taken back out of it. */
    private static final class Pushed {

        final JsonObject place;
        Kinds received;
        String failure;

        Pushed(JsonObject place) {
            this.place = place;
        }
    }

    private java.util.ArrayDeque<Pushed> pushedLeft;
    private final List<Pushed> pushedDone = new ArrayList<>();
    private Pushed pushed;
    private boolean dropsLooked;
    private Collector drops;
    private Map<String, Integer> beforeDrops;
    private JsonArray pickedUp = new JsonArray();
    private JsonArray dropsLeft = new JsonArray();
    private String dropsFailure;
    private java.util.ArrayDeque<int[]> hatchesLeft;

    /** One screen's fluid slots worked for the bot's containers, and where that screen is. */
    private static final class Taker {

        final int[] at;
        final FluidTaker taker;
        /** The fluids this place could give that were asked for; null until its screen was looked at. */
        Set<String> wanted;
        /** Plumbing stands against it and the fluid was not named: left alone. */
        boolean unasked;
        String failure;

        Taker(int[] at, FluidTaker taker) {
            this.at = at;
            this.taker = taker;
        }
    }

    private final List<Taker> takers = new ArrayList<>();

    /** Fills carried containers from the fluid slots of the screen at this block, once that screen is open. */
    private FluidTaker takerAt(int[] where) {
        Taker[] own = new Taker[1];
        own[0] = new Taker(where, new FluidTaker(bot, () -> fluidsWantedAt(own[0])));
        takers.add(own[0]);
        return own[0].taker;
    }

    /**
     * The fluids to take at a place: the ones named, or else what the machine was seen to make. A tank that pipes or
     * hoppers stand against may feed a line: its fluid is taken only when it was named.
     */
    private Set<String> fluidsWantedAt(Taker t) {
        t.wanted = expectFluids != null ? expectFluids : fluidReceipt.madeKinds();
        TileEntity te = tile(t.at);
        if (expectFluids != null || t.wanted.isEmpty() || te == null || WorldQueries.attached(te.getWorldObj(), te).size() == 0) return t.wanted;
        t.unasked = true;
        return Collections.emptySet();
    }

    /** mB of a fluid in the tanks at a block (an output hatch, or a machine's own). */
    private long fluidAt(int[] where, String fluid) {
        TileEntity te = tile(where);
        if (te == null) return 0;
        long total = 0;
        JsonArray tanks = Machines.tanks(te);
        if (Machines.portKind(te) != null) {
            tanks = new JsonArray();
            tanks.add(Machines.describePort(te));
        }
        for (JsonElement e : tanks) {
            JsonObject tank = e.getAsJsonObject();
            if (fluid.equals(J.str(tank, "fluid", null))) total += J.i(tank, "amount", 0);
        }
        return total;
    }

    /** Whether a dropped stack is a product: of a kind the machine made, or for a machine that cannot be read, expected. */
    private boolean isProduct(ItemStack stack) {
        String key = Kinds.key(stack);
        if (plain) return isExpected(key);
        if (made.keys().contains(key)) return true;
        if (making != null) for (JsonElement e : making) if (Kinds.key(e.getAsJsonObject()).equals(key)) return true;
        return false;
    }

    /**
     * Goes on to the next place the products may be, after the output slots: the containers the machine pushed them
     * into, what lies dropped around it, a multiblock's output hatches. Then what the bot put in and the recipe did
     * not use up (a mould, a surplus) comes back out too; anything else in there was there before and stays.
     */
    private void nextRoute() {
        if (pushed != null) {
            pushedDone.add(pushed);
            pushed = null;
        }
        if (pushedLeft == null) {
            pushedLeft = new java.util.ArrayDeque<>();
            for (JsonElement e : foundAround()) {
                JsonObject place = e.getAsJsonObject();
                // A machine, bus or pipe beside it is the next step of a line: what went in there is the line's.
                if (!Machines.isGregTech(tile(new int[] { J.i(place, "x", 0), J.i(place, "y", 0), J.i(place, "z", 0) }))) pushedLeft.add(new Pushed(place));
            }
        }
        while (!pushedLeft.isEmpty()) {
            Pushed next = pushedLeft.poll();
            List<ItemFilter> take = new ArrayList<>();
            for (JsonElement e : next.place.getAsJsonArray("items")) {
                JsonObject item = e.getAsJsonObject();
                // What turned up beside a machine that cannot be read is taken only when it was expected.
                if (plain && !isExpected(Kinds.key(item))) continue;
                take.add(new ItemFilter(J.str(item, "id", ""), J.i(item, "meta", 0), J.i(item, "count", 0)));
            }
            if (take.isEmpty()) continue;
            phase = "taking the products out of where the machine pushed them";
            pushed = next;
            pushed.received = goTo(new int[] { J.i(next.place, "x", 0), J.i(next.place, "y", 0), J.i(next.place, "z", 0) }).withdraw(take).received;
            stage = 20;
            return;
        }
        if (!dropsLooked) {
            dropsLooked = true;
            if (beginDrops()) return;
        }
        if (hatchesLeft == null) {
            hatchesLeft = new java.util.ArrayDeque<>();
            TileEntity m = machine();
            if (multi && m != null) for (TileEntity hatch : Machines.ports(m, "output hatch")) {
                String fluid = J.str(Machines.describePort(hatch), "fluid", null);
                if (fluid != null && (expectFluids != null ? expectFluids : fluidReceipt.madeKinds()).contains(fluid)) hatchesLeft.add(Params.pos(hatch));
            }
        }
        if (!hatchesLeft.isEmpty()) {
            int[] hatch = hatchesLeft.poll();
            phase = "filling carried containers at an output hatch";
            FluidTaker taker = takerAt(hatch);
            goTo(hatch).thenOnScreen(taker::step);
            stage = 22;
            return;
        }
        if (inputs.isEmpty()) finish();
        else takeBackOwn(4);
    }

    /** Sets out to pick up the products lying around the machine; false when none lie there. */
    private boolean beginDrops() {
        EntityPlayerMP p = bot.player();
        int[] low = unloadAt.get(0).clone(), high = unloadAt.get(0).clone();
        for (int[] from : unloadAt) for (int axis = 0; axis < 3; axis++) {
            low[axis] = Math.min(low[axis], from[axis]);
            high[axis] = Math.max(high[axis], from[axis]);
        }
        AxisAlignedBB box = AxisAlignedBB.getBoundingBox(
            low[0] - DROP_RANGE, low[1] - DROP_RANGE, low[2] - DROP_RANGE,
            high[0] + DROP_RANGE + 1, high[1] + DROP_RANGE + 1, high[2] + DROP_RANGE + 1);
        boolean any = false;
        for (Object o : p.worldObj.getEntitiesWithinAABB(EntityItem.class, box)) {
            EntityItem e = (EntityItem) o;
            if (!e.isDead && e.getEntityItem() != null && isProduct(e.getEntityItem())) any = true;
        }
        if (!any) return false;
        phase = "picking up the products dropped around the machine";
        beforeDrops = carried();
        trip = null;
        drops = new Collector(bot, box, Params.walkDig(params) ? Rules.NATURAL_ONLY : Rules.NO_BREAK, DROP_TICKS, false, this::isProduct);
        stage = 21;
        return true;
    }

    private void endDrops() {
        dropsFailure = drops.failCode == null ? null : drops.failCode + ": " + drops.failMessage;
        dropsLeft = drops.remaining();
        drops = null;
        Map<String, Integer> now = carried();
        Set<String> seen = new HashSet<>();
        for (ItemStack s : bot.player().inventory.mainInventory) {
            if (s == null || !isProduct(s) || !seen.add(Kinds.key(s))) continue;
            int more = now.get(Kinds.key(s)) - beforeDrops.getOrDefault(Kinds.key(s), 0);
            if (more > 0) pickedUp.add(Json.put(Kinds.of(s), "count", more));
        }
        nextRoute();
    }

    /** What was taken where the machine had pushed it: [{x, y, z, name, items, failure?}]. */
    private JsonArray pushedJson() {
        JsonArray out = new JsonArray();
        for (Pushed p : pushedDone) {
            JsonObject o = Json.copy(p.place, new JsonObject());
            o.remove("side");
            o.remove("bus");
            out.add(Json.put(o, "items", p.received.toJson(), "failure", p.failure));
        }
        return out;
    }

    /** Fluid that went into carried containers: [{fluid, amount, x, y, z}], by the tank it came out of. */
    private JsonArray fluidsTaken() {
        JsonArray out = new JsonArray();
        for (Taker t : takers) for (Map.Entry<String, Long> e : t.taker.taken.entrySet()) {
            out.add(Json.put(Json.pos(t.at), "fluid", e.getKey(), "amount", e.getValue()));
        }
        return out;
    }

    /** Wanted fluid still in a tank the task went to, and why it stayed: [{fluid, amount, x, y, z, reason}]. */
    private JsonArray fluidsLeft() {
        JsonArray out = new JsonArray();
        for (Taker t : takers) {
            Set<String> wanted = t.wanted != null ? t.wanted : expectFluids != null ? expectFluids : fluidReceipt.madeKinds();
            for (String fluid : wanted) {
                long amount = fluidAt(t.at, fluid);
                if (amount <= 0) continue;
                String reason = t.failure != null ? t.failure
                    : t.unasked ? "pipes or hoppers stand against this tank and the fluid was not named"
                    : !t.taker.looked ? "the fluid slots of its screen were not reached"
                    : t.taker.stayed.getOrDefault(fluid, "not taken");
                out.add(Json.put(Json.pos(t.at), "fluid", fluid, "amount", amount, "reason", reason));
            }
        }
        return out;
    }

    private String notStarted;
    /** The machine shut itself down mid-batch (e.g. a multiblock losing power). */
    private boolean tripped;
    private String tripReason;
    /** At least one consumable input placed by this task remained unconsumed when the machine stopped. */
    private boolean hadUnconsumedInputs;
    /** It was seen making none of what was expected, and what had not gone in was taken back out. */
    private boolean takenBack;
    /**
     * It was running a recipe when the bot came to put the inputs in: what it is first seen making may be that one,
     * so that alone does not stop the batch.
     */
    private boolean busyBefore;

    /**
     * What the machine was seen making when none of it is what the caller expects ({@code expect}): it runs another
     * recipe than the one the inputs were for (one that what is in it fits too: the programmed circuit it has, things
     * already in it or fed by a pipe). Null when nothing is expected, it was not seen making anything, it cannot be
     * read, or some of it is expected.
     */
    private JsonArray otherRecipe() {
        if (plain || expect.isEmpty()) return null;
        Kinds seen = new Kinds();
        for (String k : made.keys()) if (isExpected(k)) return null;
        for (JsonElement e : made.toJson()) seen.add(e.getAsJsonObject());
        if (making != null) for (JsonElement e : making) {
            JsonObject o = e.getAsJsonObject();
            if (isExpected(Kinds.key(o))) return null;
            if (!seen.keys()
                .contains(Kinds.key(o))) seen.add(o);
        }
        return seen.isEmpty() ? null : seen.toJson();
    }

    private boolean isExpected(String key) {
        return names(expect, key);
    }

    private static String kindsText(JsonArray list) {
        List<String> kinds = new ArrayList<>();
        for (JsonElement e : list) {
            JsonObject o = e.getAsJsonObject();
            kinds.add(
                (o.has("count") ? o.get("count").getAsInt() + "x " : "") + (o.has("name") ? o.get("name").getAsString() : "")
                    + " ["
                    + o.get("id").getAsString()
                    + (o.has("meta") ? ":" + o.get("meta").getAsInt() : "")
                    + "]");
        }
        return String.join(", ", kinds);
    }

    private static String circuitText(int number) {
        return number == 0 ? "none" : String.valueOf(number);
    }

    /**
     * Ends the task as failed: the machine made something else than what the inputs were for. Called once the
     * circuit is restored and outputs / elsewhere are read, so the result says what came back and where its products
     * went.
     */
    private void failOtherRecipe(boolean roundStillOn) {
        List<String> wanted = new ArrayList<>();
        for (ItemFilter f : expect) {
            JsonObject named = Names.describe(new ItemStack(f.item, 1, Math.max(0, f.meta)));
            wanted.add(
                (f.count > 0 ? f.count + "x " : "") + (named.has("name") ? named.get("name").getAsString() + " " : "") + "[" + f.label() + "]");
        }
        TileEntity where = plain ? null : tile(loadAt);
        int now = where == null ? -1 : Machines.circuit(where);
        String setting;
        if (circuit >= 0 && oldCircuit >= 0) {
            boolean earlier = joined != null && circuit == joined.set;
            setting = "; it ran with programmed circuit " + circuitText(circuit)
                + " as this task set it ("
                + (earlier
                    ? "it stays so for the earlier batch left in this machine, and goes back to "
                        + circuitText(joined.was)
                        + " once that is done"
                    : "set back to " + circuitText(oldCircuit) + " now")
                + ")";
        } else if (now >= 0) {
            setting = "; its programmed circuit is " + circuitText(now) + ", which this task did not set";
        } else {
            setting = "";
        }
        fail(
            "invalid",
            "the machine ran another recipe than the one these inputs were for: it made (or was making) "
                + kindsText(otherRecipe())
                + ", none of "
                + String.join(", ", wanted)
                + "; what was in it fits that recipe too"
                + (busyBefore ? " (it was already running a recipe when the inputs went in)" : "")
                + setting
                + ". returnedInputs lists what was actually taken back"
                + (roundStillOn
                    ? "; the round it was on when that was seen finishes in the machine, and what it makes stays in it"
                        + " (or goes where its auto-output sends it)"
                    : "")
                + ". The result says what it made, where that went and what came back");
    }

    /** What the machine set out to make when it was first seen working. */
    private JsonArray making;
    /** Whether it was seen running a recipe (not just with its active flag up). */
    private boolean sawWorking;

    private static JsonArray receipts(List<Kinds> sessions) {
        Kinds got = new Kinds();
        for (Kinds pickup : sessions) for (JsonElement e : pickup.toJson()) got.add(e.getAsJsonObject());
        return got.toJson();
    }

    /** How many items of this kind a list of {id, meta, count} has. */
    private static int count(JsonArray list, ItemFilter f) {
        int n = 0;
        for (JsonElement e : list) {
            JsonObject item = e.getAsJsonObject();
            if (f.id.equals(J.str(item, "id", "")) && (f.meta < 0 || f.meta == J.i(item, "meta", 0))) n += J.i(item, "count", 0);
        }
        return n;
    }

    /** Expected items still to pick up. Neither a returned input nor a pickup elsewhere fills the request. */
    private List<ItemFilter> stillExpected() {
        List<ItemFilter> out = new ArrayList<>();
        JsonArray received = receipts(pickups);
        for (ItemFilter f : expect) {
            int want = f.count <= 0 ? 64 : f.count - count(received, f);
            if (want > 0) out.add(new ItemFilter(f.id, f.meta, want));
        }
        return out;
    }

    private void finish() {
        restoreCircuit();
        // A circuit an earlier batch of this bot's left set here goes back too, now that the bot is at the machine.
        bot.manager().collectedAt(bot, at);
        elsewhere = foundAround();
        TileEntity te = machine();
        if (otherRecipe() != null) {
            // It made things, and none of them is what the inputs were for: not done, whatever came back.
            failOtherRecipe(false);
        } else if (!timedOut && !plain && (tripped || (te != null && Machines.wasShutdown(te)))) {
            String why = tripReason != null ? tripReason : te == null ? null : Machines.stallReason(te);
            fail(
                "invalid",
                "the machine shut itself down before the batch finished"
                    + (why != null ? ": " + expandPeriod(why) : ".")
                    + " Completed outputs and remaining inputs were collected.",
                te == null ? null : Machines.describe(te));
        } else if (!timedOut && !plain && te != null && Machines.maxProgress(te) > 0) {
            String why = Machines.stallReason(te);
            fail(
                "invalid",
                "the machine stalled mid-recipe: "
                    + expandPeriod(why != null ? why : "insufficient power or steam")
                    + " Completed outputs and remaining inputs were collected; the round in progress remains stalled in the machine.",
                Machines.describe(te));
        } else if (!timedOut && !plain && hadUnconsumedInputs && te != null && Machines.stallReason(te) != null) {
            fail(
                "invalid",
                "the machine stopped with unconsumed inputs remaining: "
                    + expandPeriod(Machines.stallReason(te))
                    + " Completed outputs and remaining inputs were collected.",
                Machines.describe(te));
        } else if (receipts(pickups).size() > 0) {
            done();
        } else if (rounds > 0 || elsewhere.size() > 0) {
            uncollected = true;
            done();
        } else if (timedOut && sawWorking) {
            done();
        } else {
            fail("invalid", "no item was collected, no matching item gain was found nearby, and no recipe completion was observed",
                plain ? null : Machines.describe(te));
        }
    }

    private static String expandPeriod(String text) {
        return text.endsWith(".") || text.endsWith("!") ? text : text + ".";
    }

    /** An earlier batch of this bot's on the same circuit setting, still watched to be set back. */
    private CircuitNote joined;
    /** What the circuit goes back to once a batch left running is done, or -1. */
    private int setBackTo = -1;

    /** A task that was canceled or broken off could not set the circuit back itself: what went in may still need it. */
    @Override
    public void cleanup() {
        super.cleanup();
        if (drops != null) drops.stop();
        // Not when the bot only goes offline: the task then starts afresh.
        if (finished()) noteCircuit();
        // A batch left in the machine keeps the machine for the bot until its products are out: one that was not
        // waited for, one that was still going when the wait ran out.
        if (state == State.DONE && !observing && ownKey != null && put + poured > 0 && online()) {
            TileEntity te = machine();
            if (left || timedOut || (te != null && !plain && Machines.working(te))) Claims.queue().run(ownKey, bot.name, Claims.now());
        }
    }

    /** What the circuit this task set is still to go back to, or -1. */
    private int circuitBefore() {
        int was = joined != null && circuit == joined.set ? joined.was : oldCircuit;
        return circuitSet && was != circuit ? was : -1;
    }

    /**
     * The circuit this task set stays for the rounds still to come (a batch left running), or for what a canceled task
     * left in the machine. The bot sets it back to what it was when it is next at the machine to take things out and
     * the batch is done ({@link CircuitNote}), and says so then (machine.circuit); until then it stays.
     */
    private void noteCircuit() {
        int was = circuitBefore();
        circuitSet = false;
        if (was < 0) return;
        List<ItemFilter> usedUp = new ArrayList<>();
        for (int i = 0; i < inputs.size(); i++) if (!stays[i]) usedUp.add(inputs.get(i));
        bot.manager()
            .noteCircuit(new CircuitNote(bot.name, id, startDim, at, loadAt, circuit, was), usedUp);
        setBackTo = was;
    }

    private final List<Kinds> inputPickups = new ArrayList<>();
    private boolean returnAttempted;
    private String returnFailure;

    private void noteReturned(boolean failed) {
        if (trip == null) return;
        if (failed) returnFailure = trip.failCode + ": " + trip.failMessage;
        else if (trip.session.inventoryFull) returnFailure = "inventory_full: no capacity for the remaining input pickup";
        else if (trip.session.pickupLimited) returnFailure = "pickup_limited: remaining input cannot be taken without extra";
    }

    private int[] inputCounts() {
        int[] counts = new int[inputs.size()];
        TileEntity te = tile(loadAt);
        if (!(te instanceof IInventory inv)) return counts;
        int[] slots = Machines.inputSlots(te);
        // For controllers whose roles are declared by their GUI, conservatively preserve all resident stock.
        if (slots == null) slots = new int[] { 0, inv.getSizeInventory() };
        for (ItemStack s : Slots.stacks(te, slots)) {
            for (int i = 0; i < counts.length; i++) if (inputs.get(i).matches(s)) counts[i] += s.stackSize;
        }
        return counts;
    }

    /**
     * Takes back out of the input slots what the bot put in and the machine has not used, as many of each as it
     * put in. What was in there before (a mould someone keeps there) is theirs and stays.
     */
    private void takeBackOwn(int next) {
        stage = next;
        returnAttempted = true;
        List<ItemFilter> own = new ArrayList<>();
        int[] now = inputCounts();
        for (int i = 0; i < inputs.size(); i++) {
            int n = inputsLeft == null ? inputs.get(i).count : inputs.get(i).count - inputsLeft[i];
            n = Math.min(n, Math.max(0, now[i] - (residentInputs == null ? 0 : residentInputs[i])));
            if (n > 0) {
                if (!stays[i]) hadUnconsumedInputs = true;
                own.add(inputs.get(i).withCount(n));
            }
        }
        if (own.isEmpty()) {
            trip = null;
            return;
        }
        inputPickups.add(goTo(loadAt).withdraw(own).returnIngredients().received);
    }

    /** What did not go in, each {id, meta, name, count, carried}; empty when everything did. */
    private final JsonArray notPut = new JsonArray();
    /** What the input slots held right after loading, when something did not go in: what may be in the way. */
    private JsonArray slotsHeld;

    private void noteLoading() {
        if (inputsLeft == null) return;
        for (int i = 0; i < inputs.size(); i++) {
            if (inputsLeft[i] <= 0) continue;
            ItemFilter f = inputs.get(i);
            JsonObject o = Kinds.of(new ItemStack(f.item, 1, Math.max(0, f.meta)));
            if (f.meta < 0) o.remove("meta");
            o.addProperty("count", inputsLeft[i]);
            o.addProperty("carried", Inventories.count(bot.player(), f));
            notPut.add(o);
        }
        if (notPut.size() == 0) return;
        TileEntity where = tile(loadAt);
        slotsHeld = Slots.kinds(Slots.stacks(where, where == null ? null : Machines.inputSlots(where)));
    }

    /** Leaves the circuit setting the way it was found; someone else may rely on it. */
    private void restoreCircuit() {
        if (!circuitSet) return;
        circuitSet = false;
        // An earlier batch of this bot's, left running, still needs the setting it found: that batch's watch sets
        // it back once it is done, to what it was before both.
        if (joined != null && circuit == joined.set) return;
        TileEntity where = tile(loadAt);
        if (where != null && oldCircuit >= 0) Machines.setCircuit(where, oldCircuit);
    }

    /** A number that changes whenever anything in the machine's slots does. */
    private static long fingerprint(IInventory inv) {
        long h = 17;
        try {
            for (int i = 0; i < inv.getSizeInventory(); i++) {
                ItemStack st = inv.getStackInSlot(i);
                h = h * 31 + (st == null ? 0
                    : (long) net.minecraft.item.Item.getIdFromItem(st.getItem()) * 65536L + st.getItemDamage() * 131L + st.stackSize);
            }
        } catch (Throwable ignored) {}
        return h;
    }

    private boolean hatchDrained() {
        TileEntity te = tile(hatchAt);
        int[] in = Machines.inputSlots(te);
        return in == null || !(te instanceof IInventory) || ((IInventory) te).getStackInSlot(in[0]) == null;
    }

    private ContainerSession collect(int[] where) {
        return goTo(where).withdrawAll();
    }

    private boolean inputsUsedUp() {
        TileEntity te = tile(loadAt);
        return !Slots.holdAny(Slots.stacks(te, Machines.inputSlots(te)), inputs);
    }

    /** What the bot carries more of now than when it finished loading the machine. */
    private JsonArray gained() {
        JsonArray out = new JsonArray();
        if (before == null) return out;
        Map<String, Integer> now = carried();
        Set<String> seen = new HashSet<>();
        for (ItemStack s : bot.player().inventory.mainInventory) {
            if (s == null || !seen.add(Kinds.key(s))) continue;
            int more = now.get(Kinds.key(s)) - before.getOrDefault(Kinds.key(s), 0);
            if (more <= 0) continue;
            JsonObject o = Names.describe(s);
            o.remove("durability");
            out.add(Json.put(o, "count", more));
        }
        return out;
    }

    /** Adds what did not go in, and what may have been in the way. */
    private void loadingFacts(JsonObject o) {
        if (notPut.size() > 0) Json.put(o, "notPut", notPut, "inputSlots", slotsHeld);
    }

    private JsonArray makingFact() {
        return making == null ? null : Json.some(making);
    }

    @Override
    protected JsonObject summary() {
        JsonObject o = Json.of("put", put);
        if (finished() && !left && online() && (monitoring || before != null)) {
            fluidReceipt.report(o, fluidState(), observing);
        }
        JsonObject r = observing ? observed(o) : left ? leftRunning(o) : processed(o);
        // What it was busy with when it was loaded all the same, and whose products were still in it.
        return Json.put(r, "busy", Json.some(busyFound), "lapsed", lapsed);
    }

    private JsonObject observed(JsonObject o) {
        JsonArray missing = before != null && !expect.isEmpty() ? missingOutputs() : null;
        return Json.put(
            o,
            "observedExisting", true,
            "alreadyWorking", busyBefore,
            "startedByTask", false,
            "existingOutputs", existingOutputs,
            "outputs", receipts(pickups),
            "pickupLimited", pickupLimited,
            "observedRounds", rounds,
            "observedMade", made.toJson(),
            "making", making,
            "timedOut", Json.flag(timedOut),
            "requestedOutputsCollected", missing == null ? null : missing.size() == 0,
            "missingOutputs", missing,
            "stopReason", observationStopReason,
            "machine", leftState,
            "note", "No inputs were added and no circuit or mould was changed. This task observed existing processing, not a batch it started. existingOutputs were present on arrival; observedRounds/observedMade are only completions seen while watching, not ownership or proof of the requested number of rounds. outputs are the expected items actually collected (including any already present), at most the requested counts."
                + (collect ? "" : " Observation ended without waiting or collecting; production is not complete."));
    }

    private JsonObject leftRunning(JsonObject o) {
        Json.put(
            o,
            "cellsPoured", Json.some(poured),
            "left", true,
            "note", plain
                ? "the things are in and the task ended without waiting; whether this machine started cannot be"
                    + " read. What it makes stays in it until it is taken out"
                : "the machine has started and the task ended without waiting for it. What it makes stays in"
                    + " it until it is taken out (withdraw with the machine as the container); what was put in"
                    + " and is not used up, such as a mould, stays in it too",
            "machine", leftState,
            "making", makingFact(),
            "circuit", circuit < 0 || oldCircuit < 0 ? null
                : Json.of("now", circuit, "was", setBackTo >= 0 ? setBackTo : oldCircuit, "setBack", Json.flag(setBackTo >= 0)));
        loadingFacts(o);
        return Json.put(o, "freeSlots", freeSlots());
    }

    private JsonObject processed(JsonObject o) {
        JsonArray collected = receipts(pickups);
        // Preserve the public outputs field for older scripts; it is neither a pickup log nor a production tally.
        Json.put(
            o,
            "cellsPoured", Json.some(poured),
            "outputs", before != null && online() ? gained() : new JsonArray(),
            "outputsBasis", "positiveInventoryDeltaSinceLoad",
            "collected", collected);
        if (returnAttempted) {
            JsonArray returnedInputs = receipts(inputPickups);
            JsonArray notReturned = new JsonArray();
            for (int i = 0; i < inputs.size(); i++) {
                ItemFilter f = inputs.get(i);
                int n = f.count - (inputsLeft == null ? f.count : inputsLeft[i]) - count(returnedInputs, f);
                if (n > 0) notReturned.add(Json.put(f.toJson(), "count", n));
            }
            Json.put(o, "returnedInputs", returnedInputs, "inputsNotReturned", notReturned, "returnFailure", returnFailure);
        }
        loadingFacts(o);
        int circuitWas = finished() ? circuitBefore() : -1;
        Json.put(
            o,
            "circuit", circuitWas < 0 ? null : Json.of("now", circuit, "was", circuitWas, "setBack", true),
            "making", makingFact(),
            "rounds", Json.some(rounds),
            "made", Json.some(made.toJson()),
            "takenNearby", Json.some(pushedJson()),
            "pickedUp", Json.some(pickedUp),
            "dropsLeft", Json.some(dropsLeft),
            "dropsFailure", dropsFailure,
            "fluidsTaken", Json.some(fluidsTaken()),
            "fluidsLeft", online() ? Json.some(fluidsLeft()) : null,
            "elsewhere", Json.some(elsewhere));
        TileEntity te = uncollected || elsewhere.size() > 0 ? machine() : null;
        // How things leave this machine by themselves: its own auto-output, and what is plumbed into it.
        if (te != null) Json.put(o, "autoOutput", Machines.autoOutput(te), "attached", Json.some(WorldQueries.attached(te.getWorldObj(), te)));
        return Json.put(
            o,
            "note", uncollected && plain
                ? "nothing could be taken out of the machine, and while it ran, things that are not among the inputs turned"
                    + " up in the containers around it (elsewhere). Its recipes cannot be read, so that they came from it"
                    + " is likely, not certain"
                : null,
            "passedTo", collected.size() == 0 ? Json.some(passedToJson) : null,
            "timedOut", Json.flag(timedOut),
            "freeSlots", freeSlots());
    }
}
