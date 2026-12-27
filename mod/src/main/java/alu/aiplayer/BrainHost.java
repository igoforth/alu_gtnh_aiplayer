package alu.aiplayer;

import java.util.concurrent.ConcurrentLinkedQueue;

import com.google.gson.JsonObject;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.BotManager;
import alu.aiplayer.brain.BrainSupervisor;
import alu.aiplayer.brain.Refused;
import alu.aiplayer.bridge.BridgeServer;
import alu.aiplayer.bridge.RpcException;

/**
 * What the brain supervisor needs from the running server: bridge tokens, the bridge's address, the log, and the
 * bots in the game. Made on the server thread.
 */
final class BrainHost implements BrainSupervisor.Host {

    private final ModConfig config;
    private final BridgeServer bridge;
    private final BotManager bots;
    private final Thread serverThread = Thread.currentThread();
    /** What the supervisor's own threads want done on the server thread. */
    private final ConcurrentLinkedQueue<Runnable> onServerThread = new ConcurrentLinkedQueue<>();

    BrainHost(ModConfig config, BridgeServer bridge, BotManager bots) {
        this.config = config;
        this.bridge = bridge;
        this.bots = bots;
    }

    /** Once a tick, on the server thread. */
    void pump() {
        Runnable r;
        while ((r = onServerThread.poll()) != null) {
            try {
                r.run();
            } catch (RuntimeException e) {
                AiPlayerMod.LOG.warn("A step the brain supervisor asked for failed", e);
            }
        }
    }

    @Override
    public void changed(JsonObject data) {
        // From another thread than the server's the bridge sends it with the next tick.
        bridge.emit("squad.changed", data);
    }

    @Override
    public void despawn(final String botName) {
        if (Thread.currentThread() != serverThread) {
            onServerThread.add(() -> despawn(botName));
            return;
        }
        Bot b = bots.find(botName);
        if (b != null && (b.online() || b.wantOnline)) bots.despawn(b);
    }

    @Override
    public void brainGone(final String botName) {
        if (Thread.currentThread() != serverThread) {
            onServerThread.add(() -> brainGone(botName));
            return;
        }
        Bot b = bots.find(botName);
        if (b == null) return;
        // A screen nobody works any more is closed, and the bot's turns at blocks are free.
        if (b.online() && b.tasks.idle()) alu.aiplayer.act.Screens.putAway(b);
        alu.aiplayer.act.Claims.gone(b.name);
    }

    @Override
    public void checkNewName(String name) {
        try {
            bots.checkNewName(name);
        } catch (RpcException e) {
            if (e.code.equals("bad_request")) throw new IllegalArgumentException(e.getMessage());
            throw new Refused(e.code, e.getMessage());
        }
    }

    @Override
    public Boolean botOnline(String name) {
        Bot b = bots.find(name);
        return b == null ? null : b.online();
    }

    @Override
    public String issueToken(boolean leader, String identity) {
        return bridge.issueToken(leader ? BridgeServer.Role.LEADER : BridgeServer.Role.MEMBER, identity);
    }

    @Override
    public void revokeToken(String token) {
        bridge.revokeToken(token);
    }

    @Override
    public String bridgeHost() {
        String host = config.bridgeHost.trim();
        // Listening on every address is not an address to connect to.
        if (host.isEmpty() || host.equals("0.0.0.0")) return "127.0.0.1";
        if (host.equals("::") || host.equals("[::]")) return "::1";
        return host;
    }

    @Override
    public int bridgePort() {
        return bridge.port();
    }

    @Override
    public void info(String line) {
        AiPlayerMod.LOG.info(line);
    }

    @Override
    public void warn(String line) {
        AiPlayerMod.LOG.warn(line);
    }
}
