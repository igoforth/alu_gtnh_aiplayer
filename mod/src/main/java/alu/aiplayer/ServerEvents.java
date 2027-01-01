package alu.aiplayer;

import java.util.HashMap;
import java.util.Map;
import java.util.WeakHashMap;

import net.minecraft.entity.Entity;
import net.minecraft.entity.item.EntityItem;
import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.item.ItemStack;
import net.minecraftforge.event.CommandEvent;
import net.minecraftforge.event.ServerChatEvent;
import net.minecraftforge.event.entity.item.ItemTossEvent;
import net.minecraftforge.event.entity.living.LivingAttackEvent;
import net.minecraftforge.event.entity.living.LivingDeathEvent;
import net.minecraftforge.event.entity.living.LivingHurtEvent;
import net.minecraftforge.event.entity.player.AttackEntityEvent;
import net.minecraftforge.event.entity.player.EntityInteractEvent;
import net.minecraftforge.event.entity.player.EntityItemPickupEvent;
import net.minecraftforge.event.entity.player.PlayerDropsEvent;
import net.minecraftforge.event.entity.player.PlayerInteractEvent;
import net.minecraftforge.event.world.BlockEvent;

import com.google.gson.JsonObject;

import cpw.mods.fml.common.eventhandler.Event;
import cpw.mods.fml.common.eventhandler.EventPriority;
import cpw.mods.fml.common.eventhandler.SubscribeEvent;
import cpw.mods.fml.common.gameevent.PlayerEvent;
import cpw.mods.fml.common.gameevent.TickEvent;
import cpw.mods.fml.relauncher.Side;

import alu.aiplayer.bot.BlockHighlights;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.BotManager;
import alu.aiplayer.bot.Handovers;
import alu.aiplayer.bot.ModClients;
import alu.aiplayer.brain.BrainSupervisor;
import alu.aiplayer.bridge.BridgeServer;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;
import alu.aiplayer.world.PlayerView;

/** Hooks into the server: drives bots every tick and turns game happenings into bridge events. */
public final class ServerEvents {

    private final BridgeServer bridge;
    private final BotManager bots;
    private final BrainHost brainHost;
    private final BrainSupervisor brains;
    private final Handovers handovers = new Handovers();
    /** The item entities players dropped that still lie in the world, and who dropped each. */
    private final Map<EntityItem, Dropper> dropped = new WeakHashMap<>();
    /** The dropped item a bot is about to take, and its stack before any of it went into the inventory. */
    private EntityItem taking;
    private ItemStack takingStack;
    private int questPartyTicks;

    private static final class Dropper {

        final String name;
        final boolean isBot;

        Dropper(String name, boolean isBot) {
            this.name = name;
            this.isBot = isBot;
        }
    }

    ServerEvents(BridgeServer bridge, BotManager bots, BrainHost brainHost, BrainSupervisor brains) {
        this.brainHost = brainHost;
        this.bridge = bridge;
        this.bots = bots;
        this.brains = brains;
    }

    private Bot botOf(Entity e) {
        return e instanceof EntityPlayer p ? bots.botOf(p) : null;
    }

    @SubscribeEvent
    public void onServerTick(TickEvent.ServerTickEvent event) {
        // End of tick is where the server would have handled this tick's client packets.
        if (event.phase != TickEvent.Phase.END) return;
        brainHost.pump();
        bridge.pump();
        bots.tick();
        BlockHighlights.tick();
        if (++questPartyTicks >= 60) {
            questPartyTicks = 0;
            alu.aiplayer.bot.QuestPartyRewards.reconcileAll(bots);
        }
        for (JsonObject given : handovers.tick()) bridge.emit("bot.given", given);
    }

    /** A player dropped a stack out of their inventory or their hand: remembered, in case a bot picks it up. */
    @SubscribeEvent(priority = EventPriority.LOWEST)
    public void onToss(ItemTossEvent event) {
        if (event.player == null || event.entityItem == null || event.player.worldObj.isRemote) return;
        dropped.put(event.entityItem, new Dropper(event.player.getCommandSenderName(), bots.isBot(event.player)));
    }

    /** Before the game moves a dropped stack into a bot's inventory; how much of it went in is known only afterwards. */
    @SubscribeEvent(priority = EventPriority.LOWEST)
    public void onPickupStart(EntityItemPickupEvent event) {
        taking = null;
        takingStack = null;
        Dropper by = dropped.get(event.item);
        if (by == null || bots.botOf(event.entityPlayer) == null) return;
        if (by.name.equalsIgnoreCase(event.entityPlayer.getCommandSenderName())) return;
        ItemStack stack = event.item.getEntityItem();
        if (stack == null || stack.stackSize <= 0) return;
        taking = event.item;
        takingStack = stack.copy();
    }

    /** The game's own notice that a pickup happened: a bot took some or all of a stack a player had dropped. */
    @SubscribeEvent
    public void onPickedUp(PlayerEvent.ItemPickupEvent event) {
        if (event.pickedUp == null || event.pickedUp != taking) return;
        ItemStack before = takingStack;
        taking = null;
        takingStack = null;
        Bot bot = bots.botOf(event.player);
        Dropper by = dropped.get(event.pickedUp);
        if (bot == null || by == null) return;
        ItemStack left = event.pickedUp.getEntityItem();
        int taken = before.stackSize - (left == null ? 0 : Math.max(0, left.stackSize));
        if (taken <= 0) return;
        before.stackSize = taken;
        try {
            handovers.add(bot.name, by.name, by.isBot, Names.describe(before));
        } catch (RuntimeException | LinkageError e) {
            // An item that throws when described must not cost the bot its pickup.
            AiPlayerMod.LOG.warn("Cannot describe what {} picked up", bot.name, e);
        }
    }

    /**
     * Inside each bot's own tick, after the mods' handlers of that tick (they run at the normal priority): what the
     * client parts of those mods would do now (see ModClients), such as lifting a player who holds jump.
     */
    @SubscribeEvent(priority = EventPriority.LOW)
    public void onPlayerTick(TickEvent.PlayerTickEvent event) {
        if (event.phase != TickEvent.Phase.START || event.side != Side.SERVER) return;
        Bot bot = bots.botOf(event.player);
        if (bot != null && bot.player() == event.player) {
            ModClients.tick(bot, (EntityPlayerMP) event.player);
        }
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public void onChat(ServerChatEvent event) {
        if (event.player == null) return;
        bots.heardChat(event.player);
        JsonObject data = J.obj(
            "player", event.username, "uuid", event.player.getUniqueID().toString(), "message", event.message,
            "isBot", bots.isBot(event.player));
        // "This chest", "over there": words that only mean something from where the speaker stands.
        if (!bots.isBot(event.player)) {
            try {
                data.add("speaker", PlayerView.describe(event.player));
            } catch (RuntimeException | LinkageError e) {
                // A block that throws when looked at must not cost the speaker their message or their connection.
                AiPlayerMod.LOG.warn("Cannot describe where {} stands and looks", event.username, e);
            }
        }
        bridge.emit("chat", data);
        BlockHighlights.onBotPublicChat(event, bots);
        // The same line is about to be delivered to every player, bots included; they need not hear it twice.
        bots.noteChatBroadcast(event.component == null ? null : event.component.getUnformattedText());
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public void onCommand(CommandEvent event) {
        BlockHighlights.onBotWhisperCommand(event, bots);
    }

    @SubscribeEvent
    public void onLogin(PlayerEvent.PlayerLoggedInEvent event) {
        // The first person to join starts the leader's brain; nobody leaving stops it.
        if (!bots.isBot(event.player)) brains.ensureLeader();
        emitPlayer("player.join", event.player);
    }

    @SubscribeEvent
    public void onLogout(PlayerEvent.PlayerLoggedOutEvent event) {
        emitPlayer("player.leave", event.player);
    }

    private void emitPlayer(String name, EntityPlayer player) {
        if (bots.isBot(player)) return;
        JsonObject data = J.obj("player", player.getCommandSenderName(), "uuid", player.getUniqueID().toString());
        bridge.emit(name, data);
    }

    /**
     * Remembers whether a bot's right-click on a block was refused by anything (land claims, mostly), and keeps a
     * block in its hand from going into the cell it stands in.
     */
    @SubscribeEvent(priority = EventPriority.LOWEST, receiveCanceled = true)
    public void onInteract(PlayerInteractEvent event) {
        boolean right = event.action == PlayerInteractEvent.Action.RIGHT_CLICK_BLOCK;
        if (!right && event.action != PlayerInteractEvent.Action.LEFT_CLICK_BLOCK) return;
        Bot bot = bots.botOf(event.entityPlayer);
        boolean refused = event.isCanceled() || event.useBlock == Event.Result.DENY;
        if (bot == null) {
            // A player's click that may open the block's screen: whoever has it open holds the block.
            if (right && !refused && !event.entityPlayer.worldObj.isRemote) alu.aiplayer.act.Claims.playerClicked(event.entityPlayer, event.x, event.y, event.z);
            return;
        }
        if (right && bot.conn()
            .holdsBlockBack()) event.useItem = Event.Result.DENY;
        if (right) bot.noteInteraction(event.x, event.y, event.z, refused);
        else bot.notePunch(event.x, event.y, event.z, refused);
    }

    @SubscribeEvent(priority = EventPriority.LOWEST, receiveCanceled = true)
    public void onEntityInteract(EntityInteractEvent event) {
        Bot bot = bots.botOf(event.entityPlayer);
        if (bot != null) bot.conn().noteEntityEvent(event.target, event.isCanceled(), false);
    }

    @SubscribeEvent(priority = EventPriority.LOWEST, receiveCanceled = true)
    public void onEntityAttack(AttackEntityEvent event) {
        Bot bot = bots.botOf(event.entityPlayer);
        if (bot != null) bot.conn().noteEntityEvent(event.target, event.isCanceled(), false);
    }

    @SubscribeEvent(priority = EventPriority.LOWEST, receiveCanceled = true)
    public void onEntityDamage(LivingAttackEvent event) {
        if (event.source == null) return;
        Bot bot = botOf(event.source.getEntity());
        if (bot != null) bot.conn().noteEntityEvent(event.entityLiving, event.isCanceled(), true);
    }

    /** Remembers when something refused a block a bot tried to place. */
    @SubscribeEvent(priority = EventPriority.LOWEST, receiveCanceled = true)
    public void onPlace(BlockEvent.PlaceEvent event) {
        if (!event.isCanceled()) return;
        Bot bot = bots.botOf(event.player);
        if (bot != null) bot.notePlacementRefused();
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public void onDeath(LivingDeathEvent event) {
        Bot bot = botOf(event.entityLiving);
        if (bot == null) return;
        bot.noteDeath(
            event.entityLiving.dimension,
            event.entityLiving.posX,
            event.entityLiving.posY,
            event.entityLiving.posZ);
        JsonObject data = J.obj(
            "bot", bot.name,
            "cause", event.source == null ? "unknown" : event.source.getDamageType(),
            "dim", event.entityLiving.dimension,
            "pos", J.pos(event.entityLiving.posX, event.entityLiving.posY, event.entityLiving.posZ));
        alu.aiplayer.act.Claims.gone(bot.name);
        bridge.emit("bot.death", data);
    }

    /**
     * Registered in {@code FMLServerStartingEvent}, so this runs after mods' {@code NORMAL} drop handlers (Baubles,
     * Tinkers', Soulbound) and right before OpenBlocks' {@code LOW} grave handler clears {@code event.drops}.
     */
    @SubscribeEvent(priority = EventPriority.NORMAL)
    public void onPlayerDrops(PlayerDropsEvent event) {
        Bot bot = bots.botOf(event.entityPlayer);
        if (bot != null && !event.drops.isEmpty()) bot.noteDrops();
    }

    @SubscribeEvent(priority = EventPriority.LOWEST, receiveCanceled = true)
    public void onPlayerDropsEnd(PlayerDropsEvent event) {
        if (!event.isCanceled()) return;
        Bot bot = bots.botOf(event.entityPlayer);
        if (bot != null) bot.noteDropsCanceled();
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public void onHurt(LivingHurtEvent event) {
        Bot bot = botOf(event.entityLiving);
        if (bot == null) return;
        if (event.source != null) bot.reflex.struckBy(event.source.getEntity());
        // The hit has not landed yet: the bot tells the brain at the end of the tick, with the health it is left with.
        bot.hurt(event.source == null ? "unknown" : event.source.getDamageType(), event.ammount);
    }
}
