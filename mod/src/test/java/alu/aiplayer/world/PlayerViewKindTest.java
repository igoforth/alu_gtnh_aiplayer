package alu.aiplayer.world;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import org.junit.jupiter.api.Test;

class PlayerViewKindTest {

    @Test
    void gregTechPipesAndCablesAreNeitherMachinesNorContainers() {
        assertNull(PlayerView.kindOf(false, false, false, true, true, false, true));
        assertEquals("machine", PlayerView.kindOf(false, false, false, true, false, false, true));
        assertEquals("container", PlayerView.kindOf(false, false, false, false, false, false, true));
        assertEquals("me_terminal", PlayerView.kindOf(false, false, false, false, true, true, false));
        assertEquals("drawer_controller", PlayerView.kindOf(true, false, false, false, false, false, true));
        assertEquals("drawers", PlayerView.kindOf(false, true, false, false, false, false, true));
        assertEquals("deep_storage", PlayerView.kindOf(false, false, true, true, false, false, true));
    }
}
