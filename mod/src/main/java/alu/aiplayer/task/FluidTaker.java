package alu.aiplayer.task;

import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.function.Supplier;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.inventory.Container;
import net.minecraft.inventory.Slot;
import net.minecraft.item.ItemStack;
import net.minecraftforge.fluids.FluidContainerRegistry;
import net.minecraftforge.fluids.FluidStack;
import net.minecraftforge.fluids.IFluidContainerItem;

import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.act.Controls;
import alu.aiplayer.act.Inventories;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.util.Kinds;

/**
 * Fills fluid containers the bot carries from the fluid slots of the open screen, the way a player does: a container
 * from the bot's own slots onto the cursor, a click on the fluid slot, the container back into the inventory. One
 * click a step. What was taken is what the slot's tank went down by across each click, read before and after it.
 */
final class FluidTaker {

    /** Clicks on fluid slots at one screen, at most: a stack of cells is filled one click a cell. */
    private static final int MAX_CLICKS = 128;

    private final Bot bot;
    private final Supplier<Set<String>> wanted;
    private Set<String> fluids;
    /** mB taken out of this screen's tanks, by fluid. */
    final Map<String, Long> taken = new LinkedHashMap<>();
    /** Why a wanted fluid, or the rest of it, stayed: by fluid; one reason each, the last met. */
    final Map<String, String> stayed = new LinkedHashMap<>();
    /** Whether the screen was reached at all. */
    boolean looked;
    private final Set<String> closedSlots = new HashSet<>();
    private final Set<String> unfit = new HashSet<>();
    private int clicks;
    private int steps;
    private boolean ended;

    /** @param wanted the fluids to take, asked once the screen is open (what the machine made is known by then) */
    FluidTaker(Bot bot, Supplier<Set<String>> wanted) {
        this.bot = bot;
        this.wanted = wanted;
    }

    /** One click. Returns false when there is nothing more to do here; the cursor is empty then. */
    boolean step(Container c) {
        if (ended) return false;
        EntityPlayerMP p = bot.player();
        try {
            if (work(p, c)) return true;
        } catch (RuntimeException e) {
            if (fluids != null) for (String fluid : fluids) stayed.putIfAbsent(fluid, "the screen did not take the click: " + e.getMessage());
        }
        if (p.inventory.getItemStack() != null) ContainerSession.emptyCursor(p, c);
        ended = true;
        return false;
    }

    private boolean work(EntityPlayerMP p, Container c) {
        if (!looked) {
            looked = true;
            fluids = wanted.get();
            // The cursor is the task's to use only when it starts out empty.
            if (fluids.isEmpty() || p.inventory.getItemStack() != null) return false;
            if (Controls.fluidSlots(c).isEmpty()) {
                for (String fluid : fluids) stayed.put(fluid, "its screen lists no fluid slot");
                return false;
            }
        }
        Controls.FluidSlot slot = null;
        for (Controls.FluidSlot s : Controls.fluidSlots(c)) {
            if (s.fluid == null || !fluids.contains(s.fluid.getFluid().getName()) || closedSlots.contains(s.panel + "\n" + s.key)) continue;
            if (!s.drains) {
                stayed.put(s.fluid.getFluid().getName(), "its fluid slot gives nothing to a container");
                continue;
            }
            slot = s;
            break;
        }
        if (slot == null || clicks >= MAX_CLICKS || ++steps > 4 * MAX_CLICKS) return false;
        String fluid = slot.fluid.getFluid().getName();
        ItemStack held = p.inventory.getItemStack();
        if (held == null) {
            Slot from = carriedFor(p, c, slot.fluid);
            if (from == null) {
                closedSlots.add(slot.panel + "\n" + slot.key);
                stayed.put(fluid, taken.containsKey(fluid) ? "no container carried takes the rest" : "no container carried takes it");
                return true;
            }
            c.slotClick(from.slotNumber, 0, 0, p);
            c.detectAndSendChanges();
            return true;
        }
        if (accepts(held, slot.fluid) <= 0) {
            // Full now, or the tank holds less than it takes: put down, and another container is looked for.
            ContainerSession.emptyCursor(p, c);
            c.detectAndSendChanges();
            return true;
        }
        if (held.stackSize > 1 && Inventories.freeSlots(p) < 2) {
            // Filled off a stack, each container lands in the inventory and the rest of the stack goes back after.
            stayed.put(fluid, "two free inventory slots are needed to fill containers off a stack");
            unfit.add(Kinds.key(held));
            ContainerSession.emptyCursor(p, c);
            c.detectAndSendChanges();
            return true;
        }
        clicks++;
        Controls.press(c, slot.panel, slot.key, 0, false);
        c.detectAndSendChanges();
        int now = 0;
        for (Controls.FluidSlot s : Controls.fluidSlots(c)) {
            if (s.panel.equals(slot.panel) && s.key.equals(slot.key) && s.fluid != null && s.fluid.isFluidEqual(slot.fluid)) now = s.fluid.amount;
        }
        int got = slot.fluid.amount - now;
        if (got > 0) {
            taken.merge(fluid, (long) got, Long::sum);
            stayed.remove(fluid);
        } else {
            // The click moved nothing: this kind of container is not tried here again.
            held = p.inventory.getItemStack();
            if (held != null) unfit.add(Kinds.key(held));
            stayed.put(fluid, "a click with the container on the cursor moved nothing");
            if (held != null) ContainerSession.emptyCursor(p, c);
            c.detectAndSendChanges();
        }
        return true;
    }

    /**
     * The slot of the screen that shows a container the bot carries (not one it wears) which takes some of this
     * fluid now; null when none does.
     */
    private Slot carriedFor(EntityPlayerMP p, Container c, FluidStack fluid) {
        for (Object o : c.inventorySlots) {
            Slot s = (Slot) o;
            ItemStack stack = s.getStack();
            if (stack == null || !carries(p, stack) || !s.canTakeStack(p) || unfit.contains(Kinds.key(stack))) continue;
            if (accepts(stack, fluid) > 0) return s;
        }
        return null;
    }

    /** Whether this very stack sits in one of the slots the bot carries things in. */
    private static boolean carries(EntityPlayerMP p, ItemStack stack) {
        ItemStack[] carried = p.inventory.mainInventory;
        for (int i = 0; i < carried.length && i < Inventories.CARRY_SLOTS; i++) if (carried[i] == stack) return true;
        return false;
    }

    /**
     * How many mB of the fluid one container of this stack takes now, by the item's own answer on a copy: a cell or
     * bucket takes its whole capacity or nothing, a tank item what fits.
     */
    static int accepts(ItemStack stack, FluidStack fluid) {
        if (stack == null || stack.getItem() == null || fluid == null) return 0;
        ItemStack one = stack.copy();
        one.stackSize = 1;
        try {
            if (one.getItem() instanceof IFluidContainerItem container) return container.fill(one, fluid.copy(), false);
            ItemStack filled = FluidContainerRegistry.fillFluidContainer(fluid.copy(), one);
            FluidStack inside = filled == null ? null : FluidContainerRegistry.getFluidForFilledItem(filled);
            return inside == null ? 0 : inside.amount;
        } catch (RuntimeException e) {
            return 0;
        }
    }
}
