package alu.aiplayer.task;

import java.util.List;

import net.minecraft.item.ItemStack;

import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.act.ItemFilter;

/** Puts in the listed items, each up to its count (a count below zero: all there is). */
final class CountedDeposit implements ContainerSession.DepositPlan {

    private final List<ItemFilter> items;
    private final boolean wholeKinds;
    /** What of each is still to go in. */
    final int[] left;

    /** @param wholeKinds whether a drawer may take the whole inventory of a kind at once when all of it is to go in */
    CountedDeposit(List<ItemFilter> items, boolean wholeKinds) {
        this.items = items;
        this.wholeKinds = wholeKinds;
        left = Params.counts(items);
    }

    private int index(ItemStack stack) {
        for (int i = 0; i < left.length; i++) {
            if (left[i] != 0 && items.get(i)
                .matches(stack)) return i;
        }
        return -1;
    }

    @Override
    public int wanted(ItemStack stack) {
        int i = index(stack);
        if (i < 0) return 0;
        return left[i] < 0 ? -1 : Math.min(left[i], stack.stackSize);
    }

    @Override
    public void moved(ItemStack type, int count) {
        int i = index(type);
        if (i >= 0 && left[i] > 0) left[i] = Math.max(0, left[i] - count);
    }

    @Override
    public boolean wholeKind(ItemStack type, int carried) {
        int i = wholeKinds ? index(type) : -1;
        return i >= 0 && (left[i] < 0 || left[i] >= carried);
    }
}
