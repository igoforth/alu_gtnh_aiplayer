package alu.aiplayer.world.wiring;

import java.lang.reflect.Field;
import java.util.List;

import net.minecraft.tileentity.TileEntity;

/**
 * IndustrialCraft 2 cables. A cable works its joins out by itself from the blocks next to it; painted cables of two
 * different colours stay apart, and an unpainted one joins any.
 */
final class Ic2Wiring implements WiringReader {

    private final Class<?> cable;
    private final Field joins, paint;

    Ic2Wiring() throws Exception {
        cable = Class.forName("ic2.core.block.wiring.TileEntityCable");
        joins = cable.getField("connectivity");
        paint = cable.getField("color");
    }

    @Override
    public void read(TileEntity te, List<Segment> out) {
        if (!cable.isInstance(te)) return;
        try {
            Segment s = new Segment(this, "IC2 cable", Wiring.blockName(te), te);
            int mask = joins.getByte(te);
            // The cable's own bits run west, east, down, up, north, south.
            for (int i = 0; i < 6; i++) s.joined[i] = (mask & (1 << ((i + 2) % 6))) != 0;
            int colour = paint.getShort(te);
            if (colour != 0) s.colour = colour;
            out.add(s);
        } catch (Throwable t) {
            // a cable that cannot be read
        }
    }
}
