package alu.aiplayer.task;

import java.util.HashSet;
import java.util.Set;

import net.minecraft.item.ItemStack;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.act.Inventories;
import alu.aiplayer.bot.Json;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;

/** Walks to a container and puts items in: the listed ones, or everything but tools, food and what to keep. */
public final class DepositTask extends ContainerTask {

    private final Set<String> keep;
    /** The slots of the container's screen to put into, as that screen numbers them; empty for any slot. */
    private final int[] slots;

    public DepositTask(JsonObject params) {
        super("deposit", params);
        keep = new HashSet<>(Params.strings(params, "keep"));
        if (bag != null && items.isEmpty()) throw new IllegalArgumentException("items must list what goes into the bag");
        JsonObject container = J.object(params, "container");
        JsonArray named = container == null ? null : J.array(container, "slots");
        slots = new int[named == null ? 0 : named.size()];
        for (int i = 0; i < slots.length; i++) {
            slots[i] = named.get(i).getAsInt();
            if (slots[i] < 0) throw new IllegalArgumentException("container.slots are slot numbers of the screen, from 0");
        }
    }

    /** Everything a bot does not need on its person. */
    private static ContainerSession.DepositPlan everythingBut(Set<String> keep) {
        return new ContainerSession.DepositPlan() {

            @Override
            public int wanted(ItemStack stack) {
                if (Inventories.isTool(stack) || Inventories.isFood(stack)) return 0;
                return keep.contains(Names.itemId(stack.getItem())) ? 0 : -1;
            }

            @Override
            public void moved(ItemStack type, int count) {}

            @Override
            public boolean wholeKind(ItemStack type, int carried) {
                return wanted(type) < 0;
            }
        };
    }

    @Override
    protected void prepare(ContainerSession session) {
        session.deposit(items.isEmpty() ? everythingBut(keep) : new CountedDeposit(items, true)).into(slots);
    }

    @Override
    protected void conclude(ContainerSession session) {
        if (session.splitSpaceRequired) fail("inventory_full", "partial drawer deposit needs one empty inventory slot to set aside the surplus before clicking the drawer; no extra items were deposited");
        else if (session.feedStalled) fail("container_full", "the slots being filled stopped emptying, so the rest was not put in and is still carried; leftInSlots is what sits in them");
        else if (session.containerFull) fail("container_full", session.meNetwork
            ? "the ME network did not take everything: its storage has no room for it, or its security does not let this player put things in; what it did not take is still carried"
            : "not everything fit into the container");
        else done();
    }

    @Override
    protected JsonObject summary() {
        if (trip == null) return null;
        JsonObject o = Json.of("moved", trip.session.moved, "freeSlots", freeSlots());
        if (trip.session.feedLeft != null) {
            JsonArray left = new JsonArray();
            for (ItemStack stack : trip.session.feedLeft) left.add(J.obj("id", Names.itemId(stack.getItem()), "meta", Names.meta(stack), "count", stack.stackSize, "name", Names.displayName(stack)));
            o.add("leftInSlots", left);
        }
        return o;
    }
}
