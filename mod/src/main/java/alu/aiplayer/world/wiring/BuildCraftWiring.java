package alu.aiplayer.world.wiring;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.List;

import net.minecraft.item.Item;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraftforge.common.util.ForgeDirection;

/**
 * BuildCraft pipes and Logistics Pipes, which keep their joins the same way: one flag per side, worked out by the
 * pipe itself from what is next to it. Nothing toggles a join by hand; two pipes side by side stay apart because of
 * what they are (stone and cobblestone, two colours) or because a plug, gate or facade is in the way.
 */
final class BuildCraftWiring implements WiringReader {

    /** One of the two mods' pipe tiles; null fields when that mod is not there. */
    private static final class Family {

        Class<?> tile;
        Field joins, pipe, item;
        Method type, colour, blocked;
    }

    private final Family buildCraft = new Family(), logistics = new Family();
    private Method bans;

    BuildCraftWiring() throws Exception {
        Class<?> dir = ForgeDirection.class;
        try {
            Family f = buildCraft;
            Class<?> c = Class.forName("buildcraft.transport.TileGenericPipe");
            f.joins = c.getField("pipeConnectionsBuffer");
            f.pipe = c.getField("pipe");
            f.type = c.getMethod("getPipeType");
            f.colour = c.getMethod("getPipeColor");
            f.blocked = c.getMethod("hasBlockingPluggable", dir);
            f.item = Class.forName("buildcraft.transport.Pipe")
                .getField("item");
            f.tile = c;
            bans = Class.forName("buildcraft.transport.PipeConnectionBans")
                .getMethod("canPipesConnect", Class.class, Class.class);
        } catch (Throwable absent) {
            // BuildCraft is not installed, or not in a form this knows: Logistics Pipes is still read
        }
        try {
            Family f = logistics;
            Class<?> c = Class.forName("logisticspipes.pipes.basic.LogisticsTileGenericPipe");
            f.joins = c.getField("pipeConnectionsBuffer");
            f.pipe = c.getField("pipe");
            f.item = Class.forName("logisticspipes.pipes.basic.CoreUnroutedPipe")
                .getField("item");
            f.tile = c;
            try {
                f.blocked = c.getMethod("hasBlockingPluggable", dir);
            } catch (NoSuchMethodException withoutBuildCraft) {
                // the method is only there beside BuildCraft
            }
        } catch (Throwable absent) {
            // Logistics Pipes is not installed, or not in a form this knows
        }
        if (buildCraft.tile == null && logistics.tile == null) throw new ClassNotFoundException("no pipes");
    }

    private Family of(TileEntity te) {
        if (buildCraft.tile != null && buildCraft.tile.isInstance(te)) return buildCraft;
        return logistics.tile != null && logistics.tile.isInstance(te) ? logistics : null;
    }

    @Override
    public void read(TileEntity te, List<Segment> out) {
        Family f = of(te);
        if (f == null) return;
        try {
            Object pipe = f.pipe.get(te);
            if (pipe == null) return;
            String medium = "Logistics pipe";
            if (f == buildCraft) {
                Object type = f.type.invoke(te);
                if (type == null) return;
                medium = "BuildCraft " + type.toString()
                    .toLowerCase() + " pipe";
            }
            String name = pipe.getClass()
                .getSimpleName();
            Object item = f.item.get(pipe);
            if (item instanceof Item) name = new ItemStack((Item) item).getDisplayName();
            Segment s = new Segment(this, medium, name, te);
            boolean[] joins = (boolean[]) f.joins.get(te);
            for (int i = 0; i < 6; i++) s.joined[i] = joins[i];
            if (f.colour != null) s.colour = ((Number) f.colour.invoke(te)).intValue();
            out.add(s);
        } catch (Throwable t) {
            // a pipe that cannot be read
        }
    }

    private static boolean blocked(Family f, TileEntity te, int side) throws Exception {
        return f.blocked != null && (Boolean) f.blocked.invoke(te, ForgeDirection.getOrientation(side));
    }

    @Override
    public String apart(Segment a, int side, Segment b) {
        try {
            TileEntity ta = (TileEntity) a.handle, tb = (TileEntity) b.handle;
            Family fa = of(ta), fb = of(tb);
            if (blocked(fa, ta, side) || blocked(fb, tb, side ^ 1))
                return "a plug, gate or facade is on that side";
            if (a.colour >= 0 && b.colour >= 0 && a.colour != b.colour) return "they are different colours";
            if (fa == buildCraft && fb == buildCraft && !(Boolean) bans.invoke(
                null,
                fa.pipe.get(ta)
                    .getClass(),
                fb.pipe.get(tb)
                    .getClass()))
                return "these two kinds of pipe never join each other";
        } catch (Throwable t) {
            // no reason known
        }
        return null;
    }
}
