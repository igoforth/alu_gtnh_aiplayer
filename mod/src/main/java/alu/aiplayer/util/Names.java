package alu.aiplayer.util;

import net.minecraft.block.Block;
import net.minecraft.item.Item;
import net.minecraft.item.ItemStack;

import com.google.gson.JsonObject;

/** Registry names and JSON descriptions of blocks and items. */
public final class Names {

    private Names() {}

    public static String blockId(Block block) {
        String id = Block.blockRegistry.getNameForObject(block);
        return id == null ? "unknown" : id;
    }

    public static String itemId(Item item) {
        String id = Item.itemRegistry.getNameForObject(item);
        return id == null ? "unknown" : id;
    }

    /** Returns null when no block has that registry name. */
    public static Block block(String id) {
        if (id == null || !Block.blockRegistry.containsKey(id)) return null;
        return (Block) Block.blockRegistry.getObject(id);
    }

    /** Returns null when no item has that registry name. */
    public static Item item(String id) {
        if (id == null || !Item.itemRegistry.containsKey(id)) return null;
        return (Item) Item.itemRegistry.getObject(id);
    }

    /** Meta as used for matching: damageable items (tools) all count as meta 0. */
    public static int meta(ItemStack stack) {
        return stack.isItemStackDamageable() ? 0 : stack.getItemDamage();
    }

    public static String displayName(ItemStack stack) {
        try {
            return stack.getDisplayName();
        } catch (Throwable t) {
            return itemId(stack.getItem());
        }
    }

    public static JsonObject describe(ItemStack stack) {
        JsonObject o = J.obj(
            "id", itemId(stack.getItem()), "meta", meta(stack), "count", stack.stackSize, "name", displayName(stack));
        Double left = durabilityLeft(stack);
        if (left != null) o.addProperty("durability", J.round(left));
        // meta remains the legacy item selector; raw damage distinguishes real crafting-remainder states.
        if (stack.isItemStackDamageable()) {
            J.put(o, "rawDamage", stack.getItemDamage(), "maxDamage", stack.getMaxDamage());
        }
        // A GregTech tool counts its wear in its own tag: the fraction alone rounds a nearly worn tool to 0.
        try {
            if (stack.hasTagCompound() && stack.getTagCompound().hasKey("GT.ToolStats", 10)) {
                net.minecraft.nbt.NBTTagCompound stats = stack.getTagCompound().getCompoundTag("GT.ToolStats");
                long max = stats.getLong("MaxDamage");
                if (max > 0) J.put(o, "wearUsed", stats.getLong("Damage"), "wearMax", max);
            }
        } catch (Throwable ignored) {}
        // Fluid cells keep their contents in NBT, not in their display name or meta. Ask the item's own
        // interface on a copy: a named "Large Fluid Cell" is not necessarily empty.
        try {
            ItemStack one = stack.copy();
            one.stackSize = 1;
            net.minecraftforge.fluids.FluidStack fluid;
            int capacity;
            if (one.getItem() instanceof net.minecraftforge.fluids.IFluidContainerItem container) {
                capacity = container.getCapacity(one);
                fluid = container.getFluid(one);
            } else {
                capacity = net.minecraftforge.fluids.FluidContainerRegistry.getContainerCapacity(one);
                fluid = net.minecraftforge.fluids.FluidContainerRegistry.getFluidForFilledItem(one);
            }
            if (capacity > 0) {
                JsonObject tank = J.obj("capacity", capacity, "amount", fluid == null ? 0 : fluid.amount);
                if (fluid != null && fluid.getFluid() != null) {
                    J.put(tank, "fluid", fluid.getFluid().getName(), "name", fluid.getLocalizedName());
                }
                o.add("fluidContainer", tank);
            }
        } catch (Throwable ignored) {}
        return o;
    }

    /** Remaining durability as 0..1, or null for things that do not wear out. */
    public static Double durabilityLeft(ItemStack stack) {
        try {
            Item item = stack.getItem();
            // GregTech tools keep their wear in their own tag instead of the vanilla damage value.
            if (stack.hasTagCompound() && stack.getTagCompound()
                .hasKey("GT.ToolStats", 10)) {
                net.minecraft.nbt.NBTTagCompound stats = stack.getTagCompound()
                    .getCompoundTag("GT.ToolStats");
                long max = stats.getLong("MaxDamage");
                if (max > 0) return Math.max(0.0, Math.min(1.0, 1.0 - (double) stats.getLong("Damage") / max));
            }
            if (stack.isItemStackDamageable() || item.showDurabilityBar(stack)) {
                double used = item.getDurabilityForDisplay(stack);
                return Math.max(0.0, Math.min(1.0, 1.0 - used));
            }
        } catch (Throwable ignored) {
            // Some modded items need client state to answer; treat them as not wearing out.
        }
        return null;
    }
}
