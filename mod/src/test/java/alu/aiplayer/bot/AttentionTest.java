package alu.aiplayer.bot;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import org.junit.jupiter.api.Test;

class AttentionTest {

    @Test
    void looksAtASpeakerForAWhile() {
        Attention a = new Attention();
        assertNull(a.target(0));
        a.heard("ian", 10);
        assertEquals("ian", a.target(10 + Attention.HEARD_TICKS - 1));
        assertNull(a.target(10 + Attention.HEARD_TICKS));
    }

    @Test
    void itsOwnPublicChatIsSaidToWhomItLastTalkedWith() {
        Attention a = new Attention();
        a.spoke(5);
        assertNull(a.target(5));
        a.heard("ian", 10);
        long later = 10 + Attention.HEARD_TICKS + 50;
        assertNull(a.target(later));
        a.spoke(later);
        assertEquals("ian", a.target(later + Attention.SPOKE_TICKS - 1));
        assertNull(a.target(later + Attention.SPOKE_TICKS));
        long muchLater = 10 + Attention.PARTNER_TICKS;
        a.spoke(muchLater);
        assertNull(a.target(muchLater));
    }

    @Test
    void aReplyDoesNotCutTheLookShort() {
        Attention a = new Attention();
        a.heard("ian", 0);
        a.spoke(1);
        assertEquals("ian", a.target(Attention.HEARD_TICKS - 1));
    }

    @Test
    void aWhisperTurnsToWhomItIsFor() {
        Attention a = new Attention();
        a.heard("ian", 0);
        a.spokeTo("Beta", 20);
        assertEquals("Beta", a.target(20 + Attention.SPOKE_TICKS - 1));
        assertNull(a.target(20 + Attention.SPOKE_TICKS));
    }

    @Test
    void theHeadTurnsPartOfTheWayAndComesBack() {
        Attention a = new Attention();
        // The speaker is straight behind: the head goes as far as it turns, a step at a time.
        assertEquals(Attention.HEAD_TURN_PER_TICK, Math.abs(a.glance(0.0F, 179.0F)), 1.0e-4);
        for (int i = 0; i < 20; i++) a.glance(0.0F, 179.0F);
        assertEquals(Attention.GLANCE_MAX, a.head(), 1.0e-4);
        // A speaker a little to the side is looked at directly, across the wrap of the angle.
        Attention b = new Attention();
        for (int i = 0; i < 20; i++) b.glance(170.0F, -160.0F);
        assertEquals(30.0F, b.head(), 1.0e-4);
        for (int i = 0; i < 20; i++) a.glance(0.0F, null);
        assertEquals(0.0F, a.head(), 1.0e-4);
    }

    @Test
    void turnsBackToTheViewItHad() {
        Attention a = new Attention();
        assertNull(a.home(10.0F, 0.0F));
        a.turning(10.0F, 5.0F);
        a.left(60.0F, 0.0F);
        a.turning(60.0F, 0.0F);
        a.left(90.0F, -10.0F);
        assertArrayEquals(new float[] { 10.0F, 5.0F }, a.home(90.0F, -10.0F));
        a.left(10.5F, 5.0F);
        assertNull(a.home(10.5F, 5.0F));
        assertNull(a.home(10.5F, 5.0F));
    }

    @Test
    void aViewSetBySomethingElseIsKept() {
        Attention a = new Attention();
        a.turning(10.0F, 0.0F);
        a.left(60.0F, 0.0F);
        // A tool pointed the view at a chest while the bot was turned to a speaker.
        assertNull(a.home(-45.0F, 30.0F));
        a.turning(10.0F, 0.0F);
        a.left(60.0F, 0.0F);
        a.turning(-45.0F, 30.0F);
        a.left(0.0F, 0.0F);
        assertArrayEquals(new float[] { -45.0F, 30.0F }, a.home(0.0F, 0.0F));
    }

    @Test
    void aToolKeepsTheViewForAWhile() {
        Attention a = new Attention();
        a.ownView(100);
        assertEquals(true, a.ownsView(100 + Attention.OWN_VIEW_TICKS - 1));
        assertEquals(false, a.ownsView(100 + Attention.OWN_VIEW_TICKS));
    }
}
