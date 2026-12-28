package alu.aiplayer.bot;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import java.util.Arrays;
import java.util.Collections;

import net.minecraft.util.AxisAlignedBB;

import org.junit.jupiter.api.Test;

class BotStepTest {

    @Test
    void liftsStepHeightFloorSinkBackOntoHighestSupportingSurface() {
        AxisAlignedBB floor = AxisAlignedBB.getBoundingBox(10, 63, 5, 11, 64, 6);
        AxisAlignedBB carpet = AxisAlignedBB.getBoundingBox(10, 64, 5, 11, 64.0625, 6);
        AxisAlignedBB wall = AxisAlignedBB.getBoundingBox(10, 64, 4, 11, 66, 5);

        // Sunk to 63.70 from oy=64.12 under a 2-high ceiling (stepHeight=0.5): recovers onto carpet (64.0625), ignoring wall top (66.0).
        Double top = Bot.unembedTop(Arrays.asList(floor, carpet, wall), 63.70, 64.12 + 0.5 + 0.001);
        assertEquals(64.0625, top, 1e-9);
    }

    @Test
    void ignoresFullHeightWallsWhenBodyDidNotSinkBelowFloor() {
        AxisAlignedBB wall = AxisAlignedBB.getBoundingBox(10, 64, 4, 11, 66, 5);
        assertNull(Bot.unembedTop(Collections.singletonList(wall), 64.0, 64.0 + 0.5 + 0.001));
    }
}
