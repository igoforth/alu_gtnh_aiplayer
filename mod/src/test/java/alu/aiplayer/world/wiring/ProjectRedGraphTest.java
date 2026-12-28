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
        final Map<Long, List<Endpoint>> fullEnds = new HashMap<>();
        final Set<Long> normalCubes = new HashSet<>();
        final Set<Long> unloaded = new HashSet<>();

        void put(Node n) {
            wires.computeIfAbsent(ProjectRedGraph.blockKey(n.x, n.y, n.z), k -> new ArrayList<>()).add(n);
        }

        void putCube(int x, int y, int z) {
            normalCubes.add(ProjectRedGraph.blockKey(x, y, z));
        }

        @Override
        public boolean loaded(int x, int y, int z) {
            return y >= 0 && y <= 255 && !unloaded.contains(ProjectRedGraph.blockKey(x, y, z));
        }

        @Override
        public boolean normalCube(int x, int y, int z) {
            return normalCubes.contains(ProjectRedGraph.blockKey(x, y, z));
        }

        @Override
        public List<Node> wiresAt(int x, int y, int z) {
            return wires.getOrDefault(ProjectRedGraph.blockKey(x, y, z), Collections.emptyList());
        }

        @Override
        public List<Endpoint> fullBlockEnds(Node from) {
            return fullEnds.getOrDefault(ProjectRedGraph.blockKey(from.x, from.y, from.z), Collections.emptyList());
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

    private static Node floorGate(int x, int y, int z, String name, int signal, String detail, int straightToWires,
        int inDirsMask, int outDirsMask) {
        int gIn = 0, gOut = 0;
        for (int d = 2; d < 6; d++) {
            if ((inDirsMask & (1 << d)) != 0) gIn |= bitForDir(0, d);
            if ((outDirsMask & (1 << d)) != 0) gOut |= bitForDir(0, d);
        }
        return Node.gate(
            x, y, z, 0, ProjectRedWiring.REDSTONE_MEDIUM, name, signal, detail, ROTATE_SIDE[0], 0, straightToWires, 0,
            0xF, 0xF, gIn, gOut, 0, null);
    }

    @Test
    void followsMultiGateChainExtraUtilsTimerInsideCornerAndUndersideCoverFromAnyStart() {
        // Full multi-gate watchdog chain:
        // ExtraUtils Timer (191,54,-623) -> State Cell (192,54,-623) -> Pulse Former (193,54,-623)
        // -> Red Alloy Wire (194,54,-623 down) -> inside corner (195,54,-623 down+east) -> (195,55,-623 east)
        // -> LV Fluid Tank Activity Detector cover at (196,55,-623).
        // Note: in ProjectRed, touching RedstoneGateParts have straightMask=0 toward each other and toward full blocks!
        FakeWorld w = new FakeWorld();
        w.put(
            Node.fullBlock(
                191, 54, -623, ProjectRedWiring.REDSTONE_MEDIUM, "Redstone Clock", 15, true, "pulsing (15/15)",
                0x3F, 0x3F, 0x3F, 0, 0, 0, 0x3F, null));
        w.put(
            floorGate(
                192, 54, -623, "State Cell", 15, "facing east, in west, out east=15", 0,
                1 << 4, 1 << 5));
        w.put(
            floorGate(
                193, 54, -623, "Pulse Former", 0, "facing east, in west, out east=0", bitForDir(0, 5),
                1 << 4, 1 << 5));

        w.put(bareWire(194, 54, -623, 0, 14, 0, bitForDir(0, 4) | bitForDir(0, 5), 0, 0xF));
        w.put(bareWire(195, 54, -623, 0, 14, 0, bitForDir(0, 4), bitForDir(0, 5), 0xF));
        w.put(bareWire(195, 54, -623, 5, 15, 0, bitForDir(5, 1), bitForDir(5, 0), 0xF));
        w.put(bareWire(195, 55, -623, 5, 15, 0, bitForDir(5, 0), 0, 0xF));
        w.undersideEnds.put(
            "196,55,-623:4",
            new Endpoint(196, 55, -623, "Basic Fluid Tank (LV)", "west", null, "cover: Activity Detector"));

        // Starting directly on the State Cell gate (192,54,-623) walks all 7 pieces!
        JsonObject fromGate = ProjectRedGraph.trace(w, 192, 54, -623, null, 1024);
        assertNotNull(fromGate);
        assertTrue(fromGate.get("piece").getAsBoolean());
        JsonObject net = fromGate.getAsJsonArray("networks").get(0).getAsJsonObject();
        assertEquals(ProjectRedWiring.REDSTONE_MEDIUM, net.get("kind").getAsString());
        assertEquals(7, net.get("pieces").getAsInt());
        assertTrue(net.get("whole").getAsBoolean());
        assertEquals(0, net.getAsJsonObject("signal").get("min").getAsInt());
        assertEquals(15, net.getAsJsonObject("signal").get("max").getAsInt());

        // All 3 active devices (Timer, State Cell, Pulse Former) are reported in devices, and none are flagged deadEnds
        assertNull(net.get("deadEnds"));
        JsonArray devices = net.getAsJsonArray("devices");
        assertNotNull(devices);
        assertEquals(3, devices.size());

        JsonArray ends = net.getAsJsonArray("ends");
        assertEquals(1, ends.size());
        assertEquals("Basic Fluid Tank (LV)", ends.get(0).getAsJsonObject().get("name").getAsString());

        // Starting directly on the ExtraUtils Timer (191,54,-623) reaches the exact same 7-piece network
        JsonObject fromTimer = ProjectRedGraph.trace(w, 191, 54, -623, null, 1024);
        assertNotNull(fromTimer);
        assertEquals(7, fromTimer.getAsJsonArray("networks").get(0).getAsJsonObject().get("pieces").getAsInt());
    }

    @Test
    void isolatesNullCellCrossingAxesAndSplitsHybridBundledGate() {
        FakeWorld w = new FakeWorld();
        // Null Cell at (5,64,5) down: north-south axis on slot 0, west-east axis on slot 8 (CROSS_AXIS_OFFSET + 0)
        int nsMask = bitForDir(0, 2) | bitForDir(0, 3);
        int weMask = bitForDir(0, 4) | bitForDir(0, 5);
        w.put(
            Node.gate(
                5, 64, 5, 0, ProjectRedWiring.REDSTONE_MEDIUM, "Null Cell", 12, "isolated crossing axis north-south",
                ROTATE_SIDE[0], 0, nsMask, 0, 0xF, 0xF, 0, 0, nsMask, null));
        w.put(
            Node.gate(
                5, 64, 5, ProjectRedGraph.CROSS_AXIS_OFFSET, ProjectRedWiring.REDSTONE_MEDIUM, "Null Cell", 0,
                "isolated crossing axis west-east", ROTATE_SIDE[0], 0, weMask, 0, 0xF, 0xF, 0, 0, weMask, null));

        // North & South wires
        w.put(bareWire(5, 64, 4, 0, 12, 0, bitForDir(0, 3), 0, 0xF));
        w.put(bareWire(5, 64, 6, 0, 12, 0, bitForDir(0, 2), 0, 0xF));
        // West & East wires
        w.put(bareWire(4, 64, 5, 0, 0, 0, bitForDir(0, 5), 0, 0xF));
        w.put(bareWire(6, 64, 5, 0, 0, 0, bitForDir(0, 4), 0, 0xF));

        // Tracing from North wire (5,64,4) walks North -> NullCell(NS) -> South = 3 pieces, NOT West/East!
        JsonObject nsTrace = ProjectRedGraph.trace(w, 5, 64, 4, null, 1024);
        JsonObject nsNet = nsTrace.getAsJsonArray("networks").get(0).getAsJsonObject();
        assertEquals(3, nsNet.get("pieces").getAsInt());
        assertEquals(5, nsNet.getAsJsonObject("min").get("x").getAsInt());
        assertEquals(5, nsNet.getAsJsonObject("max").get("x").getAsInt());

        // Starting directly on the Null Cell at (5,64,5) traces BOTH isolated crossing lines (2 networks of 3 pieces)
        JsonObject crossTrace = ProjectRedGraph.trace(w, 5, 64, 5, null, 1024);
        assertEquals(2, crossTrace.getAsJsonArray("networks").size());

        // Hybrid Bus Converter at (20,64,20): redstone on north (dir 2), bundled cable on south (dir 3)
        w.put(
            Node.gate(
                20, 64, 20, 0, ProjectRedWiring.REDSTONE_MEDIUM, "Bus Converter", 7,
                "facing south, in north; bridges bundled cable", ROTATE_SIDE[0], 0, bitForDir(0, 2), 0, 0xF, 0xF,
                bitForDir(0, 2), 0, 0, null));
        w.put(
            Node.gate(
                20, 64, 20, 0, ProjectRedWiring.BUNDLED_MEDIUM, "Bus Converter", -1,
                "facing south, bundled south; bridges redstone circuit", ROTATE_SIDE[0], 0, bitForDir(0, 3), 0, 0xF,
                0xF, 0, bitForDir(0, 3), bitForDir(0, 3), null));
        w.put(bareWire(20, 64, 19, 0, 7, 0, bitForDir(0, 3), 0, 0xF));
        w.put(
            Node.face(
                20, 64, 21, 0, ProjectRedWiring.BUNDLED_MEDIUM, "Bundled Cable", -1, -1, false, ROTATE_SIDE[0], 0,
                bitForDir(0, 2), 0, 0xF, 0xF, false, null));

        JsonObject hybrid = ProjectRedGraph.trace(w, 20, 64, 20, null, 1024);
        assertEquals(2, hybrid.getAsJsonArray("networks").size());
    }

    @Test
    void followsComparatorThroughSolidBlockRelayTorchInverterAndDustStaircase() {
        // Chest at (0,64,12) behind Stone at (0,64,11) -> Comparator at (0,64,10) facing north (dir 2)
        // -> solid Stone relay cube at (0,64,9) -> Redstone Torch attached to north face of (0,64,9) at (0,64,8)
        // -> Redstone Dust at (0,64,7) climbing up diagonal step onto (0,65,6)!
        FakeWorld w = new FakeWorld();
        int compIn = 1 << 3; // south
        int compOut = 1 << 2; // north
        w.put(
            Node.fullBlock(
                0, 64, 10, ProjectRedWiring.REDSTONE_MEDIUM, "Redstone Comparator", 9, true,
                "compare mode, facing north, out 9/15", compIn | compOut, compIn, compOut, 0, 0, compOut, compIn,
                null));
        w.fullEnds.put(
            ProjectRedGraph.blockKey(0, 64, 10),
            Collections.singletonList(
                new Endpoint(0, 64, 12, "Chest", "north", null, "comparator reads fullness through Stone")));

        // Opaque solid block at (0,64,9) driven by Comparator's north output
        w.putCube(0, 64, 9);

        // Redstone Torch at (0,64,8) attached south (side 3 -> block 0,64,9)
        int torchAttach = 1 << 3;
        w.put(
            Node.fullBlock(
                0, 64, 8, ProjectRedWiring.REDSTONE_MEDIUM, "Redstone Torch", 0, true, "attached south (unlit)",
                0x3F, torchAttach, 0x3F & ~torchAttach, 0, 0, 1 << 1, torchAttach, null));

        // Redstone Dust at (0,64,7) stepping up north (dir 2) to Redstone Dust at (0,65,6)
        w.put(
            Node.fullBlock(
                0, 64, 7, ProjectRedWiring.REDSTONE_MEDIUM, "Redstone Dust", 0, false, null,
                0x3D, 0x3D, 0x3D, 1 << 2, 0, 1 << 0, 0x3F, null));
        w.put(
            Node.fullBlock(
                0, 65, 6, ProjectRedWiring.REDSTONE_MEDIUM, "Redstone Dust", 0, false, null,
                0x3D, 0x3D, 0x3D, 0, 1 << 3, 1 << 0, 0x3F, null));

        JsonObject trace = ProjectRedGraph.trace(w, 0, 64, 10, null, 1024);
        assertNotNull(trace);
        JsonObject net = trace.getAsJsonArray("networks").get(0).getAsJsonObject();
        assertEquals(4, net.get("pieces").getAsInt());
        assertEquals(6, net.getAsJsonObject("min").get("z").getAsInt());
        assertEquals(65, net.getAsJsonObject("max").get("y").getAsInt());
        JsonArray ends = net.getAsJsonArray("ends");
        assertEquals(1, ends.size());
        assertEquals("Chest", ends.get(0).getAsJsonObject().get("name").getAsString());
        assertEquals("comparator reads fullness through Stone", ends.get(0).getAsJsonObject().get("note").getAsString());
    }

    @Test
    void followsOutsideCornerDiagonalWrapAcrossAir() {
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
    void reportsDifferentColoursStripBlocksAndMismatchedGateSidesInNotJoined() {
        FakeWorld w = new FakeWorld();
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
        JsonObject gap = net.getAsJsonArray("notJoined").get(0).getAsJsonObject();
        assertEquals("east", gap.get("side").getAsString());
        assertFalse(gap.get("reachedAnotherWay").getAsBoolean());
        assertEquals("they are different colours", gap.get("why").getAsString());

        // Microblock strip between two same-cell wires
        w.put(bareWire(0, 65, 0, 0, 0, 0, 0, 0, 0));
        w.put(bareWire(0, 65, 0, 5, 0, 0, 0, 0, 0));
        JsonObject stripped = ProjectRedGraph.trace(w, 0, 65, 0, null, 1024);
        assertEquals(2, stripped.getAsJsonArray("networks").size());
        JsonObject stripGap = stripped.getAsJsonArray("networks").get(0).getAsJsonObject()
            .getAsJsonArray("notJoined").get(0).getAsJsonObject();
        assertEquals("blocked by a cover or strip in the block", stripGap.get("why").getAsString());

        // Two touching gates both expecting input on their shared edge (placed backwards)
        w.put(floorGate(10, 64, 0, "Pulse Former", 0, "facing west", 0, 1 << 5, 1 << 4));
        w.put(floorGate(11, 64, 0, "State Cell", 0, "facing east", 0, 1 << 4, 1 << 5));
        JsonObject backwards = ProjectRedGraph.trace(w, 10, 64, 0, null, 1024);
        JsonObject gateGap = backwards.getAsJsonArray("networks").get(0).getAsJsonObject()
            .getAsJsonArray("notJoined").get(0).getAsJsonObject();
        assertEquals("both gates expect input on that side; neither outputs there", gateGap.get("why").getAsString());

        assertNull(ProjectRedGraph.trace(w, 99, 64, 99, null, 1024));
    }
}
