package alu.aiplayer;

import java.util.HashMap;
import java.util.Map;

import net.minecraft.entity.Entity;
import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraftforge.event.ServerChatEvent;
import net.minecraftforge.event.entity.living.LivingAttackEvent;
import net.minecraftforge.event.entity.living.LivingDeathEvent;
import net.minecraftforge.event.entity.living.LivingHurtEvent;
import net.minecraftforge.event.entity.player.AttackEntityEvent;
import net.minecraftforge.event.entity.player.EntityInteractEvent;
import net.minecraftforge.event.entity.player.PlayerInteractEvent;
import net.minecraftforge.event.world.BlockEvent;

import com.google.gson.JsonObject;

import cpw.mods.fml.common.eventhandler.Event;
import cpw.mods.fml.common.eventhandler.EventPriority;
import cpw.mods.fml.common.eventhandler.SubscribeEvent;
import cpw.mods.fml.common.gameevent.PlayerEvent;
import cpw.mods.fml.common.gameevent.TickEvent;
import cpw.mods.fml.relauncher.Side;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.BotManager;
import alu.aiplayer.bot.ModClients;
import alu.aiplayer.brain.BrainSupervisor;
import alu.aiplayer.bridge.BridgeServer;
import alu.aiplayer.util.J;
import alu.aiplayer.world.PlayerView;

/** Hooks into the server: drives bots every tick and turns game happenings into bridge events. */
public final class ServerEvents {

    private final BridgeServer bridge;
    private final BotManager bots;
    private final BrainHost brainHost;
    private final BrainSupervisor brains;
    private final Map<String, Long> lastHurtEvent = new HashMap<>();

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
        // The same line is about to be delivered to every player, bots included; they need not hear it twice.
        bots.noteChatBroadcast(event.component == null ? null : event.component.getUnformattedText());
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
        if (bot == null) return;
        boolean refused = event.isCanceled() || event.useBlock == Event.Result.DENY;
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
        JsonObject data = J.obj("bot", bot.name, "cause", event.source == null ? "unknown" : event.source.getDamageType());
        bridge.emit("bot.death", data);
    }

    @SubscribeEvent(priority = EventPriority.LOWEST)
    public void onHurt(LivingHurtEvent event) {
        Bot bot = botOf(event.entityLiving);
        if (bot == null) return;
        long now = System.currentTimeMillis();
        Long last = lastHurtEvent.get(bot.name);
        if (last != null && now - last < 2000) return;
        lastHurtEvent.put(bot.name, now);
        JsonObject data = J.obj(
            "bot", bot.name, "source", event.source == null ? "unknown" : event.source.getDamageType(),
            "amount", J.round(event.ammount), "health", J.round(event.entityLiving.getHealth()));
        bridge.emit("bot.hurt", data);
    }
}
