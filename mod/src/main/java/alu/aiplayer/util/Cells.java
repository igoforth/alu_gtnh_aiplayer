package alu.aiplayer.util;

import net.minecraft.tileentity.TileEntity;
import net.minecraft.world.World;

/** Block positions and the cells next to them. */
public final class Cells {

    private Cells() {}

    /** The step to the cell on each side of a block, by the game's number of the side (0 down .. 5 east). */
    public static final int[][] SIDES = { { 0, -1, 0 }, { 0, 1, 0 }, { 0, 0, -1 }, { 0, 0, 1 }, { -1, 0, 0 }, { 1, 0, 0 } };

    /** Whether the cell is within the world's height and in a loaded chunk, so that looking at it loads nothing. */
    public static boolean loaded(World w, int x, int y, int z) {
        return y >= 0 && y <= 255 && w.blockExists(x, y, z);
    }

    /** The tile entity in a cell; null when there is none or the cell is not loaded. */
    public static TileEntity tile(World w, int x, int y, int z) {
        return loaded(w, x, y, z) ? w.getTileEntity(x, y, z) : null;
    }
}
