package alu.aiplayer.task;

import java.util.ArrayList;
import java.util.List;

import net.minecraft.inventory.IInventory;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;

import com.google.gson.JsonArray;

import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.util.Kinds;

/** What a run of a block's slots holds. */
final class Slots {

    private Slots() {}

    /**
     * The stacks in the slots of a {first, count} range, null for an empty slot; nothing when the block has no
     * inventory or no such range.
     */
    static List<ItemStack> stacks(TileEntity te, int[] range) {
        List<ItemStack> out = new ArrayList<>();
        if (range != null && te instanceof IInventory inv) for (int i = 0; i < range[1]; i++) out.add(inv.getStackInSlot(range[0] + i));
        return out;
    }

    static void addTo(Kinds held, List<ItemStack> stacks) {
        for (ItemStack s : stacks) if (s != null && s.stackSize > 0) held.add(s, s.stackSize);
    }

    static JsonArray kinds(List<ItemStack> stacks) {
        Kinds held = new Kinds();
        addTo(held, stacks);
        return held.toJson();
    }

    /** What stays behind with a count of zero is a circuit or mould, not something waiting to be used. */
    static boolean holdAny(List<ItemStack> stacks, List<ItemFilter> filters) {
        for (ItemStack s : stacks) {
            if (s != null && s.stackSize > 0) for (ItemFilter f : filters) if (f.matches(s)) return true;
        }
        return false;
    }
}
