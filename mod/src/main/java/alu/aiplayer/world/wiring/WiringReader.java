package alu.aiplayer.world.wiring;

import java.util.List;

import net.minecraft.block.Block;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.world.World;

/**
 * Reads one mod's cables, pipes, conduits or networked devices: which blocks are pieces of a network, and what each
 * piece is joined to. It only reads. A reader whose mod is missing, or in a form it does not know, finds no pieces.
 */
interface WiringReader {

    /** Adds the pieces this block cell holds (including blocks without a tile entity); none when not this mod's. */
    default void read(World w, int x, int y, int z, Block block, int meta, TileEntity te, List<Segment> out) {
        if (te != null) read(te, out);
    }

    /** Adds the pieces this tile entity holds, for readers whose pieces always have one. */
    default void read(TileEntity te, List<Segment> out) {}

    /**
     * Why two pieces of one medium that sit side by side do not join as they are, when the reader can tell (their
     * colours, their tiers, a closed face); null when it cannot.
     */
    default String apart(Segment a, int side, Segment b) {
        return a.colour >= 0 && b.colour >= 0 && a.colour != b.colour ? "they are different colours" : null;
    }

    /**
     * Whether a piece keeps a join that someone set on a side with nothing there to take it (a pipe end wrenched open
     * toward air). False for the mods that work their joins out from what is next to the piece.
     */
    default boolean keepsJoins() {
        return false;
    }

    default boolean keepsJoins(Segment s) {
        return keepsJoins();
    }

    /** Whether the piece would take a join to this adjacent block, which is not a piece of its medium, on that side. */
    default boolean couldJoin(Segment s, World w, int x, int y, int z, TileEntity te, int side, Block nb, int nmeta,
        TileEntity neighbour) {
        return neighbour != null && couldJoin(s, te, side, neighbour);
    }

    default boolean couldJoin(Segment s, TileEntity te, int side, TileEntity neighbour) {
        return false;
    }

    /** Note to attach to an external endpoint reached from {@code s} across {@code side}, or {@code s.note[side]}. */
    default String endNote(Segment s, World w, int x, int y, int z, int side, int nx, int ny, int nz) {
        return s.note[side];
    }
}
