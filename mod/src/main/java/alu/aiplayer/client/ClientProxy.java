package alu.aiplayer.client;

import alu.aiplayer.CommonProxy;
import alu.aiplayer.net.PanelTunnel;

/** What only a game client has. Named in {@code AiPlayerMod} by a string, so a dedicated server never loads it. */
public final class ClientProxy extends CommonProxy {

    @Override
    public void init(PanelTunnel tunnel) {
        PanelClient.install(tunnel.channel());
    }
}
