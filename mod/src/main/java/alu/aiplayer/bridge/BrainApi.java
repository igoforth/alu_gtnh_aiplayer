package alu.aiplayer.bridge;

import java.util.EnumSet;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.bridge.BridgeServer.Role;
import alu.aiplayer.brain.BrainSupervisor;
import alu.aiplayer.brain.Refused;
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
            brains.ready(caller.identity(), name, host, port);
            return new JsonObject();
        });

        // The squad is the leader's to run: who asks is decided by the token, so no other client can call a bot in.
        bridge.register("squad.list", EnumSet.of(Role.LEADER), (caller, p) -> brains.squadList());
        bridge.register("squad.start", EnumSet.of(Role.LEADER), (caller, p) -> {
            JsonObject create = J.object(p, "create");
            boolean byId = J.has(p, "id");
            if (byId == (create != null)) {
                throw RpcException.badRequest("squad.start takes either the id of a stored bot or create, with a new one");
            }
            try {
                if (create != null) {
                    return brains.squadCreate(
                        J.reqStr(create, "name"),
                        text(create, "job"),
                        text(create, "style"),
                        text(create, "skin"));
                }
                JsonObject set = J.object(p, "set");
                if (set == null && J.has(p, "set")) throw RpcException.badRequest("set must be an object");
                return brains.squadStart(
                    J.reqStr(p, "id"),
                    set == null ? null : text(set, "job"),
                    set == null ? null : text(set, "style"),
                    set == null ? null : text(set, "skin"));
            } catch (Refused e) {
                throw new RpcException(e.code, e.getMessage());
            }
        });
        bridge.register("squad.stop", EnumSet.of(Role.LEADER), (caller, p) -> {
            try {
                return brains.squadStop(J.reqStr(p, "id"));
            } catch (Refused e) {
                throw new RpcException(e.code, e.getMessage());
            }
        });
    }

    /** A field that may be left out (null) but, when given, is text. */
    private static String text(JsonObject o, String key) {
        JsonElement e = o.get(key);
        if (e == null) return null;
        // A field given as null is cleared, as an empty one is.
        if (e.isJsonNull()) return "";
        if (!e.isJsonPrimitive() || !e.getAsJsonPrimitive()
            .isString()) {
            throw RpcException.badRequest(key + " must be text");
        }
        return e.getAsString();
    }
}
