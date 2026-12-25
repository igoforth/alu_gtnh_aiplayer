package alu.aiplayer.world.wiring;

import java.lang.reflect.Method;
import java.util.List;

import net.minecraft.tileentity.TileEntity;

/**
 * Galacticraft aluminium wire, oxygen pipes and hydrogen pipes. Each works out by itself which of the blocks next to
 * it it is joined to.
 */
final class GalacticraftWiring implements WiringReader {

    private final Class<?> connection;
    private final Method adjacent;

    GalacticraftWiring() throws Exception {
        connection = Class.forName("micdoodle8.mods.galacticraft.api.transmission.tile.INetworkConnection");
        adjacent = connection.getMethod("getAdjacentConnections");
    }

    @Override
    public void read(TileEntity te, List<Segment> out) {
        if (!connection.isInstance(te)) return;
        String type = te.getClass()
            .getSimpleName();
        String medium = type.contains("Wire") ? "Galacticraft wire"
            : type.contains("Hydrogen") ? "Galacticraft hydrogen pipe"
            : type.contains("Pipe") ? "Galacticraft oxygen pipe"
            : null;
        if (medium == null) return;
        try {
            Object[] next = (Object[]) adjacent.invoke(te);
            Segment s = new Segment(this, medium, Wiring.blockName(te), te);
            for (int i = 0; i < 6 && i < next.length; i++) s.joined[i] = next[i] != null;
            out.add(s);
        } catch (Throwable t) {
            // a wire that cannot be read
        }
    }
}
