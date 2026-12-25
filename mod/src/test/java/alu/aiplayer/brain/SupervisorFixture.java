package alu.aiplayer.brain;

import java.io.File;
import java.nio.file.Path;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.io.TempDir;

/** A supervisor with a clock and a worker the test moves by hand. */
abstract class SupervisorFixture {

    @TempDir
    Path tmp;

    File home;
    final Fakes.Clock clock = new Fakes.Clock();
    Fakes.ManualWorker worker = new Fakes.ManualWorker();
    Fakes.Launcher launcher = new Fakes.Launcher();
    final Fakes.Host host = new Fakes.Host();
    final BrainSupervisor.Settings settings = new BrainSupervisor.Settings();
    BrainSupervisor brains;

    @BeforeEach
    void create() {
        home = tmp.resolve("aiplayer").toFile();
        settings.home = home;
        settings.clock = clock;
        brains = new BrainSupervisor(settings, launcher, worker, host);
    }

    /** The server stopped and started again: the same files, and nothing running yet. */
    void nextServer() {
        launcher = new Fakes.Launcher();
        worker = new Fakes.ManualWorker();
        brains = new BrainSupervisor(settings, launcher, worker, host);
        brains.start();
        worker.drain();
    }

    void startLeader() {
        brains.start();
        brains.ensureLeader();
        worker.drain();
    }
}
