package alu.aiplayer.world.wiring;

import java.util.List;
import java.util.regex.Pattern;

import net.minecraft.block.BlockHopper;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.tileentity.TileEntityHopper;
import net.minecraft.world.World;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.act.Machines;
import alu.aiplayer.util.J;

/**
 * What brings things into a block by itself: the pipes, conduits, hoppers and pipeline outputs joined to its faces,
 * and the covers on them that move things in. A look at the block's own six faces, by the joins each piece keeps
 * ({@link Wiring}); no network is followed.
 */
public final class Feeds {

    private Feeds() {}

    private static final int[][] STEP = { { 0, -1, 0 }, { 0, 1, 0 }, { 0, 0, -1 }, { 0, 0, 1 }, { -1, 0, 0 }, { 1, 0, 0 } };

    /** Networks that carry no items or fluids: power, signals, data. */
    private static final Pattern NOT_GOODS = Pattern.compile("(?i)cable|wire|power|kinesis|redstone|structure|opencomputers|laser|data");
    /** Blocks of mods whose joins are not read that move things by themselves. */
    private static final Pattern MOVER = Pattern.compile("(?i)pipe|conduit|duct|tube|translocator|chute|funnel|transfernode|logistic");
    /** Parts on an ME cable's face that put nothing into the block they face. */
    private static final Pattern ME_NOT_IN = Pattern.compile("(?i)import|terminal|monitor|emitter|toggle|plane|anchor|fiber");

    /**
     * What feeds a machine by itself: for a multiblock's controller what feeds its input buses and input hatches
     * (each entry then says which, {@code into: {x, y, z, kind}}), for anything else what feeds the block through the
     * faces that take input.
     */
    public static JsonArray ofMachine(World w, TileEntity te) {
        if (!Machines.isMultiblock(te)) return into(w, te, Machines.inputFaces(te));
        JsonArray out = new JsonArray();
        for (TileEntity port : Machines.ports(te)) {
            String kind = Machines.portKind(port);
            if (!"input bus".equals(kind) && !"input hatch".equals(kind)) continue;
            for (JsonElement e : into(w, port, Machines.inputFaces(port))) {
                e.getAsJsonObject().add("into", J.put(J.pos(port.xCoord, port.yCoord, port.zCoord), "kind", kind));
                out.add(e);
            }
        }
        return out;
    }

    /**
     * What feeds the block through the faces in {@code faces} (a mask of sides): each
     * {x, y, z, name, kind, face, setting?} for a piece joined to that face of the block, or
     * {cover: true, face, id, meta, name, setting} for a cover on it. Power cables and what only takes things out
     * are left out.
     */
    public static JsonArray into(World w, TileEntity te, int faces) {
        JsonArray out = new JsonArray();
        for (int side = 0; side < 6; side++) {
            if ((faces & (1 << side)) == 0) continue;
            int x = te.xCoord + STEP[side][0], y = te.yCoord + STEP[side][1], z = te.zCoord + STEP[side][2];
            if (y < 0 || y > 255 || !w.blockExists(x, y, z)) continue;
            TileEntity n = w.getTileEntity(x, y, z);
            if (n == null) continue;
            int back = side ^ 1;
            String kind = null, setting = null;
            if (n instanceof TileEntityHopper) {
                int meta = n.getBlockMetadata();
                if (BlockHopper.getDirectionFromMetadata(meta) != back) continue;
                kind = "hopper";
                setting = BlockHopper.func_149917_c(meta) ? "points at it" : "points at it (locked by redstone)";
            } else {
                List<Segment> pieces = Wiring.segments(w, x, y, z);
                if (!pieces.isEmpty()) {
                    for (Segment s : pieces) {
                        if (s.medium.equals("ME cable")) {
                            // The cable itself carries nothing in; a bus or interface on the face towards the block does.
                            if (s.part[back] == null || ME_NOT_IN.matcher(s.part[back]).find()) continue;
                            kind = "ME " + s.part[back];
                            setting = "on the face towards it";
                        } else if (!NOT_GOODS.matcher(s.medium).find() && s.joined[back]) {
                            String note = s.note[back];
                            // Skip faces that only draw out of the target block rather than pushing into it.
                            if ("mode input".equals(note)
                                || (note != null && (note.startsWith("pipeline input") || note.startsWith("pulls items")))) {
                                continue;
                            }
                            kind = s.medium;
                            setting = note != null ? note : "joined";
                            if (s.idle && s.detail != null) setting += " (" + s.detail + ")";
                        } else continue;
                        break;
                    }
                    if (kind == null) continue;
                } else if (!Machines.isGregTech(n) && MOVER.matcher(n.getClass().getSimpleName()).find()) {
                    kind = "pipe";
                    setting = "its joins are not read";
                } else continue;
            }
            String name = Machines.name(n);
            out.add(
                J.put(
                    J.pos(x, y, z), "name", name != null ? name : Wiring.blockName(n), "kind", kind,
                    "face", Wiring.SIDES[side], "setting", setting));
        }
        for (JsonElement e : Machines.feedingCovers(te)) {
            JsonObject cover = e.getAsJsonObject();
            int side = java.util.Arrays.asList(Wiring.SIDES).indexOf(J.str(cover, "face", ""));
            if (side < 0) continue;
            cover.addProperty("cover", true);
            out.add(cover);
        }
        return out;
    }
}
