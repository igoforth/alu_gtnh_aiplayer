package alu.aiplayer.world;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.util.MathHelper;
import net.minecraft.util.Vec3;
import net.minecraft.world.World;

import com.google.gson.JsonObject;

import alu.aiplayer.act.Sight;
import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;

/** Read-only eye-level observation. Called once on the server thread, without yielding or loading chunks. */
public final class FirstPersonSnapshot {

    private FirstPersonSnapshot() {}

    private static JsonObject vector(Vec3 v) {
        return J.obj("x", v.xCoord, "y", v.yCoord, "z", v.zCoord);
    }

    public static JsonObject capture(EntityPlayerMP player, int radius) {
        // world.blocks allows at most 64 cells per side; a centred integer radius r spans 2r+1.
        if (radius < 0 || radius > 31) throw RpcException.badRequest("radius must be between 0 and 31 (world.blocks side limit: 64)");
        long began = System.nanoTime();
        World w = player.worldObj;
        Vec3 eye = Sight.eyes(player), look = Sight.look(player);
        int x = MathHelper.floor_double(eye.xCoord), y = MathHelper.floor_double(eye.yCoord);
        int z = MathHelper.floor_double(eye.zCoord);
        JsonObject out = J.obj(
            "version", 1, "bot", player.getCommandSenderName(), "dim", w.provider.dimensionId, "tick", w.getTotalWorldTime(),
            "time", w.getWorldTime(), "capturedAt", System.currentTimeMillis());
        out.add("camera", J.obj(
            "eye", vector(eye), "look", vector(look), "yaw", player.rotationYaw, "pitch", player.rotationPitch));
        // WorldQueries.blocks checks blockExists before each read and marks missing chunks as '?'.
        J.put(out,
            "blocks", WorldQueries.blocks(w, x - radius, Math.max(0, y - radius), z - radius, x + radius, Math.min(255, y + radius), z + radius),
            "captureDurationMs", (System.nanoTime() - began) / 1_000_000.0);
        return out;
    }
}
