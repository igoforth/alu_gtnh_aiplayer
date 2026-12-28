package alu.aiplayer.world.wiring;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import org.junit.jupiter.api.Test;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.world.wiring.ProjectRedGraph.Endpoint;
import alu.aiplayer.world.wiring.ProjectRedGraph.Node;
import alu.aiplayer.world.wiring.ProjectRedGraph.WorldView;

class ProjectRedGraphTest {

    /** Rotation.rotateSide(side, r) from CodeChickenLib, matching TFaceOrient.absoluteDir(r). */
    private static final int[][] ROTATE_SIDE = {
        { 3, 4, 2, 5 }, // down (0): r0=south, r1=west, r2=north, r3=east
        { 3, 5, 2, 4 }, // up (1): r0=south, r1=east, r2=north, r3=west
        { 0, 5, 1, 4 }, // north (2): r0=down, r1=east, r2=up, r3=west
        { 0, 4, 1, 5 }, // south (3): r0=down, r1=west, r2=up, r3=east
        { 0, 2, 1, 3 }, // west (4): r0=down, r1=north, r2=up, r3=south
        { 0, 3, 1, 2 }, // east (5): r0=down, r1=south, r2=up, r3=north
    };

    private static final class FakeWorld implements WorldView {

        final Map<Long, List<Node>> wires = new HashMap<>();
        final Map<String, Endpoint> straightEnds = new HashMap<>();
        final Map<String, Endpoint> cornerEnds = new HashMap<>();
        final Map<String, Endpoint> internalEnds = new HashMap<>();
        final Map<String, Endpoint> undersideEnds = new HashMap<>();
        final Set<Long> unloaded = new HashSet<>();

        void put(Node n) {
            wires.computeIfAbsent(ProjectRedGraph.blockKey(n.x, n.y, n.z), k -> new ArrayList<>()).add(n);
        }

        @Override
        public boolean loaded(int x, int y, int z) {
            return y >= 0 && y <= 255 && !unloaded.contains(ProjectRedGraph.blockKey(x, y, z));
        }

        @Override
        public List<Node> wiresAt(int x, int y, int z) {
            return wires.getOrDefault(ProjectRedGraph.blockKey(x, y, z), Collections.emptyList());
        }

        @Override
        public Endpoint internalEnd(Node from, int r, int targetSlot) {
            return internalEnds.get(from.x + "," + from.y + "," + from.z + ":" + from.slot + "->" + targetSlot);
        }

        @Override
        public Endpoint centerEnd(Node from) {
            return internalEnds.get(from.x + "," + from.y + "," + from.z + ":" + from.slot + "->6");
        }

        @Override
        public Endpoint straightEnd(Node from, int rOrSide, int dir, int nx, int ny, int nz) {
            return straightEnds.get(from.x + "," + from.y + "," + from.z + ":" + from.slot + ":" + dir);
        }

        @Override
        public Endpoint cornerEnd(Node from, int r, int dir, int cx, int cy, int cz) {
            return cornerEnds.get(from.x + "," + from.y + "," + from.z + ":" + from.slot + ":" + dir);
        }

        @Override
        public Endpoint undersideEnd(Node from, int mx, int my, int mz, int mface) {
            return undersideEnds.get(mx + "," + my + "," + mz + ":" + mface);
        }
    }

    private static int bitForDir(int side, int targetDir) {
        int[] row = ROTATE_SIDE[side];
        for (int r = 0; r < 4; r++) if (row[r] == targetDir) return 1 << r;
        throw new IllegalArgumentException("side " + side + " has no dir " + targetDir);
    }

    private static Node bareWire(int x, int y, int z, int side, int signal, int corner, int straight, int inside,
        int open) {
        return Node.face(
            x, y, z, side, ProjectRedWiring.REDSTONE_MEDIUM, "Red Alloy Wire", -1, signal, true, ROTATE_SIDE[side],
            corner, straight, inside, open, 0xF, false, null);
    }

    @Test
    void followsInsideCornerVerticalClimbUndersideCoverAndGateEndpointsAsOneNetwork() {
        // Mirrors the live boiler watchdog run:
        // (194,54,-623) down -> (195,54,-623) down+east inside corner -> (195,55,-623) east -> LV Tank cover on east,
        // and Pulse Former gate at (193,54,-623) west of (194,54,-623).
        FakeWorld w = new FakeWorld();
        // (194,54,-623) down: joins west (dir 4 -> Pulse Former) and east (dir 5 -> 195,54,-623 down)
        w.put(
            bareWire(
                194, 54, -623, 0, 14, 0, bitForDir(0, 4) | bitForDir(0, 5), 0, 0xF));
        w.straightEnds.put(
            "194,54,-623:0:4", new Endpoint(193, 54, -623, "Pulse Former", "east", null, "facing west"));

        // (195,54,-623) holds TWO wires in the same block: down (0) and east (5), joined internally
        w.put(bareWire(195, 54, -623, 0, 14, 0, bitForDir(0, 4), bitForDir(0, 5), 0xF));
        w.put(bareWire(195, 54, -623, 5, 15, 0, bitForDir(5, 1), bitForDir(5, 0), 0xF));

        // (195,55,-623) east: joins down to (195,54,-623) east, and mounts onto LV Fluid Tank at (196,55,-623) west face
        w.put(bareWire(195, 55, -623, 5, 15, 0, bitForDir(5, 0), 0, 0xF));
        w.undersideEnds.put(
            "196,55,-623:4",
            new Endpoint(196, 55, -623, "Basic Fluid Tank (LV)", "west", null, "cover: Activity Detector"));

        // Starting at (195,54,-623) (which holds two internally-connected wires) produces ONE network of 4 pieces
        JsonObject trace = ProjectRedGraph.trace(w, 195, 54, -623, null, 1024);
        assertNotNull(trace);
        assertTrue(trace.get("piece").getAsBoolean());
        JsonArray nets = trace.getAsJsonArray("networks");
        assertEquals(1, nets.size());

        JsonObject net = nets.get(0).getAsJsonObject();
        assertEquals("ProjectRed redstone wire", net.get("kind").getAsString());
        assertEquals(4, net.get("pieces").getAsInt());
        assertTrue(net.get("whole").getAsBoolean());
        assertEquals(14, net.getAsJsonObject("signal").get("min").getAsInt());
        assertEquals(15, net.getAsJsonObject("signal").get("max").getAsInt());

        JsonArray ends = net.getAsJsonArray("ends");
        assertEquals(2, ends.size());
        Set<String> endSummaries = new HashSet<>();
        for (int i = 0; i < ends.size(); i++) {
            JsonObject e = ends.get(i).getAsJsonObject();
            endSummaries.add(e.get("name").getAsString() + "@" + e.get("face").getAsString() + ":" + e.get("note").getAsString());
        }
        assertTrue(endSummaries.contains("Pulse Former@east:facing west"));
        assertTrue(endSummaries.contains("Basic Fluid Tank (LV)@west:cover: Activity Detector"));

        // describeBlock lists both wires in (195,54,-623) with their mounting sides
        JsonArray desc = ProjectRedGraph.describeBlock(w, 195, 54, -623);
        assertNotNull(desc);
        assertEquals(2, desc.size());
        assertEquals("Red Alloy Wire (down)", desc.get(0).getAsJsonObject().get("name").getAsString());
        assertEquals("Red Alloy Wire (east)", desc.get(1).getAsJsonObject().get("name").getAsString());
    }

    @Test
    void followsOutsideCornerDiagonalWrapAcrossAir() {
        // Wire on top of block (10,50,10) lives in cell (10,51,10) side=0 (down) and wraps north (dir=2) around the
        // ledge onto the north face of (10,50,10), which is cell (10,50,9) side=3 (south). (10,51,9) is empty air.
        FakeWorld w = new FakeWorld();
        w.put(bareWire(10, 51, 10, 0, 8, bitForDir(0, 2), 0, 0, 0xF));
        w.put(bareWire(10, 50, 9, 3, 7, bitForDir(3, 1), 0, 0, 0xF));

        JsonObject trace = ProjectRedGraph.trace(w, 10, 51, 10, null, 1024);
        assertNotNull(trace);
        JsonObject net = trace.getAsJsonArray("networks").get(0).getAsJsonObject();
        assertEquals(2, net.get("pieces").getAsInt());
        assertEquals(50, net.getAsJsonObject("min").get("y").getAsInt());
        assertEquals(9, net.getAsJsonObject("min").get("z").getAsInt());
    }

    @Test
    void reportsDifferentInsulatedColoursAndStripBlocksInNotJoined() {
        FakeWorld w = new FakeWorld();
        // White (colour 0) at (0,64,0) down and Orange (colour 1) at (1,64,0) down: adjacent, unjoined
        Node white = Node.face(
            0, 64, 0, 0, ProjectRedWiring.REDSTONE_MEDIUM, "White Insulated Wire", 0, 0, false, ROTATE_SIDE[0],
            0, 0, 0, 0xF, 0xF, false, null);
        Node orange = Node.face(
            1, 64, 0, 0, ProjectRedWiring.REDSTONE_MEDIUM, "Orange Insulated Wire", 1, 0, false, ROTATE_SIDE[0],
            0, 0, 0, 0xF, 0xF, false, null);
        w.put(white);
        w.put(orange);

        JsonObject trace = ProjectRedGraph.trace(w, 0, 64, 0, null, 1024);
        JsonObject net = trace.getAsJsonArray("networks").get(0).getAsJsonObject();
        assertEquals(1, net.get("pieces").getAsInt());
        JsonArray gaps = net.getAsJsonArray("notJoined");
        assertEquals(1, gaps.size());
        JsonObject gap = gaps.get(0).getAsJsonObject();
        assertEquals("east", gap.get("side").getAsString());
        assertFalse(gap.get("reachedAnotherWay").getAsBoolean());
        assertEquals("they are different colours", gap.get("why").getAsString());

        // Two bare wires in the same cell (0,65,0) on down (0) and east (5) separated by a microblock strip (open=0)
        w.put(bareWire(0, 65, 0, 0, 0, 0, 0, 0, 0));
        w.put(bareWire(0, 65, 0, 5, 0, 0, 0, 0, 0));
        JsonObject stripped = ProjectRedGraph.trace(w, 0, 65, 0, null, 1024);
        JsonArray strippedNets = stripped.getAsJsonArray("networks");
        assertEquals(2, strippedNets.size());
        JsonObject stripGap = strippedNets.get(0).getAsJsonObject().getAsJsonArray("notJoined").get(0).getAsJsonObject();
        assertEquals("blocked by a cover or strip in the block", stripGap.get("why").getAsString());
        assertNull(ProjectRedGraph.trace(w, 99, 64, 99, null, 1024));
    }
}
