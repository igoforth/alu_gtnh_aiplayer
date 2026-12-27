package alu.aiplayer.task;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Collections;

import org.junit.jupiter.api.Test;

class FluidTakerTest {

    @Test
    void nothingIsAcceptedWhereThereIsNoContainerOrNoFluid() {
        assertEquals(0, FluidTaker.accepts(null, null));
    }

    @Test
    void aTakerThatNeverReachedAScreenHasTakenNothingAndSaysItNeverLooked() {
        FluidTaker taker = new FluidTaker(null, Collections::emptySet);
        assertFalse(taker.looked);
        assertTrue(taker.taken.isEmpty());
        assertTrue(taker.stayed.isEmpty());
    }
}
