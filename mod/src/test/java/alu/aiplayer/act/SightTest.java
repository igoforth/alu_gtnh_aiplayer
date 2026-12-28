package alu.aiplayer.act;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;

import net.minecraft.util.AxisAlignedBB;
import net.minecraft.util.MathHelper;
import net.minecraft.util.Vec3;

import org.junit.jupiter.api.Test;

class SightTest {

    @Test
    void edgeAndCornerHitsStayInsideTargetCellInsteadOfHittingNeighbourBehindThinPipe() {
        // Standing at (10.5, 65, 11.5), eyes at y=66.62, clicking the north edge and corners of the top face of a
        // thin pipe at (10, 65, 10) while a full-cube machine sits at (10, 65, 9) and a floor sits at (10, 64, 10).
        double ex = 10.5, ey = 66.62, ez = 11.5;
        AxisAlignedBB northMachine = AxisAlignedBB.getBoundingBox(10, 65, 9, 11, 66, 10);
        AxisAlignedBB floor = AxisAlignedBB.getBoundingBox(10, 64, 10, 11, 65, 11);
        double[][] hits = {
            { 0.5, 1.0, 0.1 },
            { 0.1, 1.0, 0.1 },
            { 0.9, 1.0, 0.1 },
            { 0.5, 1.0, 0.0 },
            { 0.0, 1.0, 0.0 }
        };
        for (double[] hit : hits) {
            double[] end = Sight.rayTarget(ex, ey, ez, 10, 65, 10, 1, hit, Sight.CROSSHAIR_REACH);
            assertNotNull(end);
            assertEquals(10, MathHelper.floor_double(end[0]));
            assertEquals(65, MathHelper.floor_double(end[1]));
            assertEquals(10, MathHelper.floor_double(end[2]));
            Vec3 from = Vec3.createVectorHelper(ex, ey, ez);
            Vec3 to = Vec3.createVectorHelper(end[0], end[1], end[2]);
            assertNull(northMachine.calculateIntercept(from, to));
            assertNull(floor.calculateIntercept(from, to));
        }

        // An obstructing block directly above the pipe at (10, 66, 10) still intercepts the ray before it reaches the pipe.
        double[] end = Sight.rayTarget(ex, ey, ez, 10, 65, 10, 1, new double[] { 0.5, 1.0, 0.1 }, Sight.CROSSHAIR_REACH);
        AxisAlignedBB coverBlockAbove = AxisAlignedBB.getBoundingBox(10, 66, 10, 11, 67, 11);
        assertNotNull(
            coverBlockAbove.calculateIntercept(
                Vec3.createVectorHelper(ex, ey, ez),
                Vec3.createVectorHelper(end[0], end[1], end[2])));
    }

    @Test
    void upperEdgeHitOnSideFaceOfEyeLevelPipeDoesNotCrossIntoMachineAbove() {
        // Eye-level pipe at (10, 66, 10) under a machine at (10, 67, 10); bot stands south at (10.5, 65, 11.5)
        // and clicks the top edge of the south face (side=3) to wrench the UP connection open.
        double ex = 10.5, ey = 66.62, ez = 11.5;
        double[] end = Sight.rayTarget(ex, ey, ez, 10, 66, 10, 3, new double[] { 0.5, 0.9, 1.0 }, Sight.CROSSHAIR_REACH);
        assertNotNull(end);
        assertEquals(10, MathHelper.floor_double(end[0]));
        assertEquals(66, MathHelper.floor_double(end[1]));
        assertEquals(10, MathHelper.floor_double(end[2]));
        AxisAlignedBB machineAbove = AxisAlignedBB.getBoundingBox(10, 67, 10, 11, 68, 11);
        assertNull(
            machineAbove.calculateIntercept(
                Vec3.createVectorHelper(ex, ey, ez),
                Vec3.createVectorHelper(end[0], end[1], end[2])));
    }

    @Test
    void rejectsPointOnHiddenTopFaceWhenTestedAgainstSideFaceFromBelow() {
        // Eyes at y=66.62 (< 67.0) cannot see (0.5, 1.0, 0.1) on the UP face of (10, 66, 10), and testing that point
        // against SOUTH (face=3) must not accept a ray that exits the top boundary before entering the cell.
        double ex = 10.5, ey = 66.62, ez = 11.5;
        assertNull(Sight.rayTarget(ex, ey, ez, 10, 66, 10, 1, new double[] { 0.5, 1.0, 0.1 }, Sight.CROSSHAIR_REACH));
        assertNull(Sight.rayTarget(ex, ey, ez, 10, 66, 10, 3, new double[] { 0.5, 1.0, 0.1 }, Sight.CROSSHAIR_REACH));
    }
}
