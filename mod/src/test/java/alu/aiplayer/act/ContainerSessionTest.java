package alu.aiplayer.act;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

import org.junit.jupiter.api.Test;

class ContainerSessionTest {

    @Test
    void stoppingATransferKeepsWhyItStopped() {
        ContainerSession session = new ContainerSession(null, 0, 64, 0);
        assertFalse(session.stop("the screen changed"));
        assertEquals("invalid", session.failCode);
        assertEquals("the screen changed", session.failMessage);
    }
}
