package alu.aiplayer.brain;

import java.io.File;
import java.util.Collections;

/**
 * A stand-in for the game server: starts one {@link FakeBrain} the way the mod does and then does nothing. The
 * test kills it outright, to see that the brain it started does not outlive it.
 */
public final class FakeParent {

    private FakeParent() {}

    public static void main(String[] args) throws Exception {
        File dir = new File(args[0]);
        BrainProcess.start(
            FakeBrain.command("wait"),
            dir,
            Collections.singletonMap("FAKE_DIR", dir.getPath()),
            new File(dir, "brain.log"),
            "token-from-the-parent");
        Thread.sleep(600_000);
    }
}
