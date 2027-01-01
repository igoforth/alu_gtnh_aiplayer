package alu.aiplayer.bot;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.List;
import java.util.UUID;

import net.minecraft.block.Block;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.world.GameRules;
import net.minecraft.world.World;
import net.minecraft.world.WorldServer;

/**
 * OpenBlocks graves, read reflectively when OpenBlocks is installed so the mod runs unchanged without it.
 *
 * <p>OpenBlocks schedules grave placement on the next world tick after {@code PlayerDropsEvent}, whereas a bot
 * respawns 30 ticks after dying, so by respawn time any {@code TileEntityGrave} is already placed in the death world.
 */
public final class Graves {

    public static final String GRAVE_BLOCK_ID = "OpenBlocks:grave";
    public static final String SPAWN_GRAVES_RULE = "openblocks:spawn_graves";

    private static final int DEFAULT_SPAWN_RANGE = 10;
    private static final int DEFAULT_MIN_Y = 6;
    private static final int DEFAULT_MAX_Y = 249;
    private static final long CLOCK_SKEW_MS = 1_000L;
    private static final long MAX_GRAVE_AGE_MS = 15_000L;

    private static volatile Access cached;

    private Graves() {}

    /** Whether OpenBlocks graves are enabled on this world (grave block registered, keepInventory off, gamerule on). */
    public static boolean enabled(World world) {
        if (world == null || Block.getBlockFromName(GRAVE_BLOCK_ID) == null) return false;
        GameRules rules = world.getGameRules();
        if (rules == null || rules.getGameRuleBooleanValue("keepInventory")) return false;
        return !rules.hasRule(SPAWN_GRAVES_RULE) || rules.getGameRuleBooleanValue(SPAWN_GRAVES_RULE);
    }

    /**
     * Finds the grave placed for a death at {@code (deathX, deathY, deathZ)} at {@code diedAtMs}, or {@code null} when
     * no grave was placed for this death.
     */
    public static int[] find(WorldServer world, UUID playerUuid, String playerName, int deathX, int deathY, int deathZ,
        long diedAtMs, boolean hadDrops) {
        if (world == null) return null;
        Block graveBlock = Block.getBlockFromName(GRAVE_BLOCK_ID);
        if (graveBlock == null) return null;
        Access access = access();
        int range = access.spawnRange();
        int minY = access.minY();
        int maxY = access.maxY();
        if (access.tileClass != null) {
            List<?> tiles = world.loadedTileEntityList;
            TileEntity best = null;
            long bestTime = Long.MIN_VALUE;
            int bestDist = Integer.MAX_VALUE;
            for (int i = 0; i < tiles.size(); i++) {
                Object raw = tiles.get(i);
                if (!(raw instanceof TileEntity te) || te.isInvalid() || !access.tileClass.isInstance(te)) continue;
                if (!access.ownedBy(te, playerUuid, playerName)) continue;
                if (access.deathTime != null) {
                    long t = access.deathTime(te);
                    if (!matchesDeathWindow(t, diedAtMs)) continue;
                    if (t >= bestTime) {
                        bestTime = t;
                        best = te;
                    }
                } else if (hadDrops && withinSearchBox(te.xCoord, te.yCoord, te.zCoord, deathX, deathY, deathZ, range, minY, maxY)) {
                    int dist = manhattan(te.xCoord, te.yCoord, te.zCoord, deathX, clampY(deathY, minY, maxY), deathZ);
                    if (dist < bestDist) {
                        bestDist = dist;
                        best = te;
                    }
                }
            }
            return best == null ? null : new int[] { best.xCoord, best.yCoord, best.zCoord };
        }
        if (!hadDrops) return null;
        return scanBlocks(world, graveBlock, deathX, deathY, deathZ, range, minY, maxY);
    }

    static boolean matchesDeathWindow(long graveDeathTime, long diedAtMs) {
        return graveDeathTime > 0 && graveDeathTime >= diedAtMs - CLOCK_SKEW_MS
            && graveDeathTime <= diedAtMs + MAX_GRAVE_AGE_MS;
    }

    static int clampY(int y, int minY, int maxY) {
        return Math.min(Math.max(y, minY), maxY);
    }

    static boolean withinSearchBox(int gx, int gy, int gz, int deathX, int deathY, int deathZ, int range, int minY,
        int maxY) {
        if (gy < minY || gy > maxY) return false;
        int half = Math.max(0, range / 2);
        int cy = clampY(deathY, minY, maxY);
        return Math.abs(gx - deathX) <= half && Math.abs(gy - cy) <= half && Math.abs(gz - deathZ) <= half;
    }

    static int manhattan(int x1, int y1, int z1, int x2, int y2, int z2) {
        return Math.abs(x1 - x2) + Math.abs(y1 - y2) + Math.abs(z1 - z2);
    }

    private static int[] scanBlocks(WorldServer world, Block graveBlock, int deathX, int deathY, int deathZ, int range,
        int minY, int maxY) {
        int half = Math.max(0, range / 2);
        int cy = clampY(deathY, minY, maxY);
        int[] best = null;
        int bestDist = Integer.MAX_VALUE;
        for (int dx = -half; dx <= half; dx++) {
            for (int dy = -half; dy <= half; dy++) {
                int y = cy + dy;
                if (y < minY || y > maxY) continue;
                for (int dz = -half; dz <= half; dz++) {
                    int x = deathX + dx;
                    int z = deathZ + dz;
                    if (!world.blockExists(x, y, z) || world.getBlock(x, y, z) != graveBlock) continue;
                    int dist = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
                    if (dist < bestDist) {
                        bestDist = dist;
                        best = new int[] { x, y, z };
                    }
                }
            }
        }
        return best;
    }

    private static Access access() {
        Access a = cached;
        if (a == null) {
            a = Access.resolve();
            cached = a;
        }
        return a;
    }

    private static final class Access {

        final Class<?> tileClass;
        final Field ownerId;
        final Field deathTime;
        final Method getUsername;
        final Field spawnRange;
        final Field minY;
        final Field maxY;

        private Access(Class<?> tileClass, Field ownerId, Field deathTime, Method getUsername, Field spawnRange,
            Field minY, Field maxY) {
            this.tileClass = tileClass;
            this.ownerId = ownerId;
            this.deathTime = deathTime;
            this.getUsername = getUsername;
            this.spawnRange = spawnRange;
            this.minY = minY;
            this.maxY = maxY;
        }

        static Access resolve() {
            Class<?> tile = findClass("openblocks.common.tileentity.TileEntityGrave");
            Field owner = findField(tile, "ownerId", UUID.class);
            Field time = findField(tile, "deathTime", long.class);
            Method user = findMethod(tile, "getUsername");
            Class<?> cfg = findClass("openblocks.Config");
            Field range = findField(cfg, "graveSpawnRange", int.class);
            Field min = findField(cfg, "minGraveY", int.class);
            Field max = findField(cfg, "maxGraveY", int.class);
            return new Access(tile, owner, time, user, range, min, max);
        }

        boolean ownedBy(TileEntity te, UUID playerUuid, String playerName) {
            if (ownerId != null) {
                try {
                    Object v = ownerId.get(te);
                    if (v instanceof UUID id) return id.equals(playerUuid);
                } catch (ReflectiveOperationException ignored) {}
            }
            if (getUsername != null && playerName != null) {
                try {
                    Object v = getUsername.invoke(te);
                    if (v instanceof String s) return s.equalsIgnoreCase(playerName);
                } catch (ReflectiveOperationException ignored) {}
            }
            return false;
        }

        long deathTime(TileEntity te) {
            if (deathTime == null) return -1L;
            try {
                return deathTime.getLong(te);
            } catch (ReflectiveOperationException e) {
                return -1L;
            }
        }

        int spawnRange() {
            return staticInt(spawnRange, DEFAULT_SPAWN_RANGE);
        }

        int minY() {
            return staticInt(minY, DEFAULT_MIN_Y);
        }

        int maxY() {
            return staticInt(maxY, DEFAULT_MAX_Y);
        }

        private static int staticInt(Field f, int fallback) {
            if (f == null) return fallback;
            try {
                return f.getInt(null);
            } catch (ReflectiveOperationException e) {
                return fallback;
            }
        }

        private static Class<?> findClass(String name) {
            try {
                return Class.forName(name);
            } catch (Throwable t) {
                return null;
            }
        }

        private static Field findField(Class<?> cls, String name, Class<?> type) {
            if (cls == null) return null;
            try {
                Field f = cls.getDeclaredField(name);
                if (!type.isAssignableFrom(f.getType())) return null;
                f.setAccessible(true);
                return f;
            } catch (Throwable t) {
                return null;
            }
        }

        private static Method findMethod(Class<?> cls, String name) {
            if (cls == null) return null;
            try {
                return cls.getMethod(name);
            } catch (Throwable t) {
                return null;
            }
        }
    }
}
