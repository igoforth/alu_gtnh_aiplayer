package alu.aiplayer.bridge;

import static alu.aiplayer.Checks.result;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.io.TempDir;

/** A bridge on a port of its own, and clients that are closed after the test. */
abstract class BridgeFixture {

    @TempDir
    Path tmp;

    BridgeServer server;
    private File tokenFile;
    private final List<TestClient> clients = new ArrayList<>();

    @BeforeEach
    void open() {
        tokenFile = tmp.resolve("bridge-token.txt").toFile();
        server = new BridgeServer("127.0.0.1", 0, tokenFile);
        prepare();
        server.start();
    }

    /** Registers what the test calls, before the bridge listens. */
    abstract void prepare();

    @AfterEach
    void stop() throws IOException {
        for (TestClient c : clients) c.close();
        server.stop();
    }

    String fileToken() throws IOException {
        return new String(Files.readAllBytes(tokenFile.toPath()), StandardCharsets.UTF_8).trim();
    }

    TestClient connect() throws IOException {
        TestClient c = new TestClient(server);
        clients.add(c);
        return c;
    }

    TestClient connect(String token) throws IOException {
        TestClient c = connect();
        result(c.hello(token));
        return c;
    }
}
