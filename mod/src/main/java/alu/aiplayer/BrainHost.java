package alu.aiplayer;

import alu.aiplayer.brain.BrainSupervisor;
import alu.aiplayer.bridge.BridgeServer;

/** What the brain supervisor needs from the running server: bridge tokens, the bridge's address and the log. */
final class BrainHost implements BrainSupervisor.Host {

    private final ModConfig config;
    private final BridgeServer bridge;

    BrainHost(ModConfig config, BridgeServer bridge) {
        this.config = config;
        this.bridge = bridge;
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
