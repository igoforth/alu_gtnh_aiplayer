package alu.aiplayer.brain;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** What the build put into the jar's resources (build.gradle.kts, embedBrain), read the way the server reads it. */
class EmbeddedBrainTest {

    @TempDir
    Path tmp;

    @Test
    void everyBuildCarriesTheNodePins() throws IOException {
        try (InputStream in = BrainRuntime.jarResources()
            .open(BrainRuntime.PINS_RESOURCE)) {
            assertNotNull(in, BrainRuntime.PINS_RESOURCE + " is missing from the resources");
        }
        // A machine without a build for it is told so by name, which needs the pins and nothing else.
        BrainRuntime runtime = new BrainRuntime(tmp.toFile(), "linux-x64", BrainRuntime.jarResources(), url -> {
            throw new IOException("no network in tests");
        }, "", line -> {});
        assertTrue(
            runtime.nodeVersion()
                .matches("[0-9]+\\.[0-9]+\\.[0-9]+"));
    }

    /** Only in a build with -PbrainDist: the packed brain unpacks and is what its manifest lists. */
    @Test
    void theBrainInTheJarIsWhatItsManifestSays() throws IOException {
        BrainRuntime.Resources resources = BrainRuntime.jarResources();
        try (InputStream in = resources.open(BrainRuntime.BRAIN_RESOURCE)) {
            assumeTrue(in != null, "this build carries no brain");
        }
        List<String> log = new ArrayList<>();
        // No platform: the brain is unpacked and checked, and the step after it, Node, says there is none.
        BrainRuntime runtime = new BrainRuntime(tmp.toFile(), null, resources, url -> {
            throw new IOException("no network in tests");
        }, "", log::add);
        assertTrue(runtime.hasBrain());
        BrainRuntime.Unavailable e = assertThrows(BrainRuntime.Unavailable.class, runtime::prepare);
        assertEquals(BrainRuntime.Reason.UNSUPPORTED_PLATFORM, e.reason, e.getMessage());
        File dir = runtime.verifyBrain();
        assertTrue(new File(dir, "src/main.ts").isFile());
        assertTrue(new File(dir, "VERSION").isFile());
        assertTrue(new File(dir, "panel/out/index.html").isFile());
    }
}
