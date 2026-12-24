package alu.aiplayer.world.wiring;

import java.util.List;

import net.minecraft.tileentity.TileEntity;

/**
 * Reads one mod's cables, pipes or conduits: which blocks are pieces of a network, and what each piece is joined to.
 * It only reads. A reader whose mod is missing, or in a form it does not know, finds no pieces.
 */
interface WiringReader {

    /** Adds the pieces this block holds, none when it is not one of this mod's. */
    void read(TileEntity te, List<Segment> out);

    /**
     * Why two pieces of one medium that sit side by side do not join as they are, when the reader can tell (their
     * colours, their tiers); null when it cannot.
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

    /** Whether the piece would take a join to this block, which is not a piece of its medium, on that side. */
    default boolean couldJoin(Segment s, TileEntity te, int side, TileEntity neighbour) {
        return false;
    }
}
