package alu.aiplayer.bridge;

import java.util.EnumSet;

import com.google.gson.JsonObject;

import alu.aiplayer.bridge.BridgeServer.Role;
import alu.aiplayer.brain.BrainSupervisor;
import alu.aiplayer.util.J;

/**
 * The bridge methods of managed mode, which only brains the mod started itself may call. Who calls is known from
 * the token it said hello with, never from anything in the request.
 */
public final class BrainApi {

    private BrainApi() {}

    public static void register(BridgeServer bridge, final BrainSupervisor brains) {
        bridge.register("brain.ready", EnumSet.of(Role.LEADER, Role.MEMBER), (caller, p) -> {
            String name = J.reqStr(p, "name");
            JsonObject panel = J.object(p, "panel");
            if (panel == null) throw RpcException.badRequest("missing field: panel");
            String host = J.reqStr(panel, "host");
            int port = J.reqInt(panel, "port");
            if (name.length() > 64 || host.length() > 255 || port < 0 || port > 65535) {
                throw RpcException.badRequest("name, panel.host or panel.port is not what a brain would send");
            }
            brains.ready(caller.identity, name, host, port);
            return new JsonObject();
        });
    }
}
