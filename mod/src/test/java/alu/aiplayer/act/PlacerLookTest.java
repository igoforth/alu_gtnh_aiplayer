package alu.aiplayer.act;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class PlacerLookTest {

    private static int look(double tx, double ty, double tz) {
        return Placer.lookFrom(0.5, 1.62, 0.5, tx, ty, tz);
    }

    @Test
    void namesTheFourWaysRoundAsBlockSides() {
        assertEquals(2, look(0.5, 1.62, -4.0), "north is toward smaller z");
        assertEquals(3, look(0.5, 1.62, 5.0), "south");
        assertEquals(4, look(-4.0, 1.62, 0.5), "west is toward smaller x");
        assertEquals(5, look(5.0, 1.62, 0.5), "east");
    }

    @Test
    void aSteepLookIsUpOrDown() {
        assertEquals(0, look(0.5, -3.0, 1.0), "down");
        assertEquals(1, look(0.5, 6.0, 1.0), "up");
        assertEquals(3, look(0.5, 0.0, 3.5), "looking down at a floor two blocks off is still south");
    }

    @Test
    void aLookNearTheLineBetweenTwoCountsAsNeither() {
        assertEquals(-1, look(5.0, 1.62, 5.0), "between south and east");
        assertEquals(-1, look(0.5, -1.0, 1.7), "between south and down");
    }
}
