package alu.aiplayer.act;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;

import org.junit.jupiter.api.Test;

import com.google.gson.JsonObject;

import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;

class ScreensTest {

    @Test
    void aRefusalAfterAScreenWasClosedSaysWhichOneAndKeepsItsCode() {
        RpcException refused = new RpcException("out_of_reach", "the block is out of reach; go next to it first");
        RpcException told = Screens.afterClosing(refused, J.obj("screen", "ContainerChest"));
        assertEquals("out_of_reach", told.code);
        assertEquals("the block is out of reach; go next to it first; the screen that was open (ContainerChest) was closed first", told.getMessage());
    }

    @Test
    void aRefusalWithNoScreenClosedIsLeftAsItIs() {
        RpcException refused = RpcException.badRequest("side is one of down, up, north, south, west, east");
        assertSame(refused, Screens.afterClosing(refused, null));
        // Only the cursor was emptied: no screen to name
        assertSame(refused, Screens.afterClosing(refused, new JsonObject()));
    }
}
