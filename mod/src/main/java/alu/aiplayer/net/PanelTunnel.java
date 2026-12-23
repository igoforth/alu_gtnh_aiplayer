package alu.aiplayer.net;

import java.net.InetSocketAddress;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.network.NetHandlerPlayServer;
import net.minecraft.network.play.server.S3FPacketCustomPayload;
import net.minecraft.server.MinecraftServer;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.ModConfig;
import alu.aiplayer.brain.BrainSupervisor;
import alu.aiplayer.tunnel.Frames;
import alu.aiplayer.tunnel.PanelAccess;
import alu.aiplayer.tunnel.PanelRelay;
import alu.aiplayer.tunnel.Pipe;
import alu.aiplayer.tunnel.TunnelKey;
import cpw.mods.fml.common.eventhandler.SubscribeEvent;
import cpw.mods.fml.common.gameevent.PlayerEvent;
import cpw.mods.fml.common.gameevent.TickEvent;
import cpw.mods.fml.common.network.FMLEventChannel;
import cpw.mods.fml.common.network.FMLNetworkEvent;
import cpw.mods.fml.common.network.NetworkRegistry;
import io.netty.buffer.ByteBuf;

/**
 * The panel through the game connection, the server's side. A player whose client has this mod asks for the panel
 * ({@code /aipanel} there); when {@code panelAccess} in aiplayer.json lets that player in, what the player's
 * browser asks of a port on the player's own computer is relayed here and on to the leader's panel on this machine.
 * Nobody has to open the panel's port to the outside, and the player needs no password: the game has already made
 * sure who it is.
 * <p>
 * The panel is talked to on threads of the tunnel's own, so no packet's handling waits on it; the question of who
 * may come in is put to the server thread, where the operator list is read.
 */
public final class PanelTunnel implements PanelRelay.Target {

    /** How often the server looks again at who it has let in, in ticks. */
    private static final int LOOK_AGAIN = 100;

    private final FMLEventChannel channel = NetworkRegistry.INSTANCE.newEventDrivenChannel(Frames.CHANNEL);
    private final Map<UUID, Session> sessions = new ConcurrentHashMap<>();
    private final ConcurrentLinkedQueue<Runnable> onServerThread = new ConcurrentLinkedQueue<>();
    /** Players whose hello is being answered; another from them meanwhile is not taken. */
    private final Set<UUID> asking = ConcurrentHashMap.newKeySet();
    private volatile ModConfig config;
    private volatile BrainSupervisor brains;
    private int ticks;

    private static final class Session {

        /** As the player was when let in. Dying replaces it, but its connection and its name stay the same. */
        final EntityPlayerMP player;
        final PanelRelay relay;

        Session(EntityPlayerMP player, PanelRelay relay) {
            this.player = player;
            this.relay = relay;
        }
    }

    public PanelTunnel() {
        channel.register(this);
    }

    /** The channel, for the client's side to listen on as well. */
    public FMLEventChannel channel() {
        return channel;
    }

    public void serverStarting(ModConfig config, BrainSupervisor brains) {
        this.config = config;
        this.brains = brains;
    }

    public void serverStopping() {
        brains = null;
        for (UUID id : new ArrayList<>(sessions.keySet())) end(id, null);
        onServerThread.clear();
        asking.clear();
    }

    @Override
    public InetSocketAddress panel() {
        BrainSupervisor b = brains;
        return b == null ? null : b.panelAddress();
    }

    @Override
    public String key() {
        BrainSupervisor b = brains;
        String token = b == null ? null : b.leaderToken();
        // Without a brain of the mod's own there is no panel to reach either; a key nothing accepts will do.
        return token == null ? "" : TunnelKey.of(token);
    }

    @SubscribeEvent
    public void onPacket(FMLNetworkEvent.ServerCustomPacketEvent event) {
        if (!(event.handler instanceof NetHandlerPlayServer)) return;
        EntityPlayerMP player = ((NetHandlerPlayServer) event.handler).playerEntity;
        ByteBuf payload = event.packet.payload();
        byte[] frame = new byte[payload.readableBytes()];
        payload.getBytes(payload.readerIndex(), frame);
        switch (Frames.type(frame)) {
            case Frames.HELLO:
                if (asking.add(player.getUniqueID())) onServerThread.add(() -> hello(player));
                break;
            case Frames.DATA:
            case Frames.CLOSE:
                Session session = sessions.get(player.getUniqueID());
                if (session != null) session.relay.frame(frame);
                else if (Frames.type(frame) == Frames.DATA && Frames.stream(frame) > 0) {
                    send(player, Frames.close(Frames.stream(frame)));
                }
                break;
            default:
                break;
        }
    }

    @SubscribeEvent
    public void onTick(TickEvent.ServerTickEvent event) {
        if (event.phase != TickEvent.Phase.END || config == null) return;
        Runnable r;
        while ((r = onServerThread.poll()) != null) r.run();
        if (++ticks % LOOK_AGAIN != 0) return;
        List<Session> open = new ArrayList<>(sessions.values());
        for (Session s : open) {
            PanelAccess.Decision d = decide(s.player);
            if (d == PanelAccess.Decision.ALLOWED || d == PanelAccess.Decision.IF_OWNER) {
                s.relay.ownerOnly(d == PanelAccess.Decision.IF_OWNER);
            } else {
                end(s.player.getUniqueID(), "The AI player's panel is no longer open to you on this server.");
            }
        }
    }

    @SubscribeEvent
    public void onLogout(PlayerEvent.PlayerLoggedOutEvent event) {
        asking.remove(event.player.getUniqueID());
        end(event.player.getUniqueID(), null);
    }

    /** On the server thread. */
    private void hello(EntityPlayerMP player) {
        PanelAccess.Decision decision = decide(player);
        if (decision == PanelAccess.Decision.OFF || decision == PanelAccess.Decision.REFUSED) {
            asking.remove(player.getUniqueID());
            send(
                player,
                Frames.welcome(
                    false,
                    decision == PanelAccess.Decision.OFF
                        ? "This server does not give out the AI player's panel through the game."
                        : "You are not among those this server opens the AI player's panel to."));
            return;
        }
        boolean ownerOnly = decision == PanelAccess.Decision.IF_OWNER;
        String name = player.getCommandSenderName();
        // The panel is asked off the server thread: it says whether the player is an owner, and whether it is there.
        Pipe.THREADS_POOL.execute(() -> {
            int status = PanelRelay.probe(this, name, ownerOnly);
            asking.remove(player.getUniqueID());
            if (status == 403) {
                send(player, Frames.welcome(false, "Only the AI player's owners may open its panel on this server."));
            } else if (status != 200) {
                send(player, Frames.welcome(false, "The AI player's panel is not running right now."));
            } else {
                Session session = new Session(player, new PanelRelay(name, frame -> send(player, frame), this, ownerOnly));
                Session before = sessions.put(player.getUniqueID(), session);
                if (before != null) before.relay.close();
                AiPlayerMod.LOG.info("{} opened the AI player's panel through the game", name);
                send(player, Frames.welcome(true, ""));
            }
        });
    }

    /** On the server thread. */
    private PanelAccess.Decision decide(EntityPlayerMP player) {
        boolean op = MinecraftServer.getServer()
            .getConfigurationManager()
            .func_152596_g(player.getGameProfile());
        return PanelAccess.decide(config.panelAccess, config.panelWhitelist, player.getCommandSenderName(), op);
    }

    private void end(UUID id, String message) {
        Session s = sessions.remove(id);
        if (s == null) return;
        s.relay.close();
        if (message != null) send(s.player, Frames.welcome(false, message));
    }

    /** Straight onto the player's connection, which takes packets from any thread. */
    private static void send(EntityPlayerMP player, byte[] frame) {
        player.playerNetServerHandler.sendPacket(new S3FPacketCustomPayload(Frames.CHANNEL, frame));
    }
}
