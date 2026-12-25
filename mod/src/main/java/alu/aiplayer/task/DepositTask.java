package alu.aiplayer.task;

import java.util.HashSet;
import java.util.Set;

import net.minecraft.item.ItemStack;

import com.google.gson.JsonObject;

import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.act.Inventories;
import alu.aiplayer.bot.Json;
import alu.aiplayer.util.Names;

/** Walks to a container and puts items in: the listed ones, or everything but tools, food and what to keep. */
public final class DepositTask extends ContainerTask {

    private final Set<String> keep;

    public DepositTask(JsonObject params) {
        super("deposit", params);
        keep = new HashSet<>(Params.strings(params, "keep"));
        if (bag != null && items.isEmpty()) throw new IllegalArgumentException("items must list what goes into the bag");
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
        session.deposit(items.isEmpty() ? everythingBut(keep) : new CountedDeposit(items, true));
    }

    @Override
    protected void conclude(ContainerSession session) {
        if (session.splitSpaceRequired) fail("inventory_full", "partial drawer deposit needs one empty inventory slot to set aside the surplus before clicking the drawer; no extra items were deposited");
        else if (session.containerFull) fail("container_full", session.meNetwork
            ? "the ME network did not take everything: its storage has no room for it, or its security does not let this player put things in; what it did not take is still carried"
            : "not everything fit into the container");
        else done();
    }

    @Override
    protected JsonObject summary() {
        return trip == null ? null : Json.of("moved", trip.session.moved, "freeSlots", freeSlots());
    }
}
