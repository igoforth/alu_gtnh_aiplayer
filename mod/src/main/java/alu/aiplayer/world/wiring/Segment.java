package alu.aiplayer.world.wiring;

/**
 * One piece of one network in one block: a cable, a pipe, one of the conduits a bundle holds, or a device that joins
 * and passes on that network directly (an OpenComputers component, a hopper, a long-distance pipeline endpoint). A
 * block that carries several networks at once has one of these for each.
 */
public final class Segment {

    /** What kind of network this is a piece of. Pieces join only within one medium ("GregTech cable"). */
    public final String medium;
    /** The piece's own name, as a player reads it. */
    public final String name;
    /** Per side (0 down .. 5 east): whether this piece is joined to what is there. */
    public final boolean[] joined = new boolean[6];
    /** Per side: something to know about that join ("input disabled"), or null. */
    public final String[] note = new String[6];
    /** Per side: the name of a device that sits on that face inside the block itself and is joined to the piece. */
    public final String[] part = new String[6];
    /** Its paint, for the mods where pieces of different colours stay apart; -1 when it has none. */
    public int colour = -1;
    /** True when the network does not serve this piece now (no power, no channel, redstone-locked, disabled). */
    public boolean idle;
    /** True when this piece is a functional device in the network rather than a passive cable or pipe run. */
    public boolean device;
    /** Optional summary of this piece's own state or role ("subtract mode, out 7/15", "2x3 screen", "locked"). */
    public String detail;

    final WiringReader reader;
    /** The reader's own object for the piece. */
    final Object handle;

    Segment(WiringReader reader, String medium, String name, Object handle) {
        this.reader = reader;
        this.medium = medium;
        this.name = name;
        this.handle = handle;
    }
}
