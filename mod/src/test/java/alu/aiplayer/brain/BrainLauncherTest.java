package alu.aiplayer.brain;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;

import org.junit.jupiter.api.Test;

class BrainLauncherTest {

    private static Map<String, String> server() {
        Map<String, String> env = new HashMap<>();
        env.put("PATH", "/usr/bin");
        env.put("HOME", "/home/mc");
        env.put("LANG", "en_US.UTF-8");
        env.put("LC_ALL", "C");
        env.put("TZ", "UTC");
        env.put("NODE_OPTIONS", "--require /tmp/evil.js");
        env.put("NODE_PATH", "/tmp");
        env.put("LD_PRELOAD", "/tmp/x.so");
        env.put("AIPLAYER_BRIDGE_TOKEN", "from-the-shell");
        env.put("AIPLAYER_BRIDGE_TOKEN_FILE", "/tmp/t");
        env.put("AIPLAYER_DATA_DIR", "/somewhere/else");
        env.put("AIPLAYER_LANGUAGE", "zho");
        env.put("ANTHROPIC_API_KEY", "k");
        env.put("HTTPS_PROXY", "http://corp:3128");
        return env;
    }

    private static Map<String, String> own() {
        Map<String, String> own = new LinkedHashMap<>();
        own.put("AIPLAYER_MANAGED", "1");
        own.put("AIPLAYER_DATA_DIR", "/srv/aiplayer/bots/leader");
        return own;
    }

    @Test
    void onlyTheListedVariablesArePassedOn() {
        Map<String, String> env = BrainLauncher.environment(server(), own(), "", false);
        Map<String, String> want = new HashMap<>();
        want.put("PATH", "/usr/bin");
        want.put("HOME", "/home/mc");
        want.put("LANG", "en_US.UTF-8");
        want.put("LC_ALL", "C");
        want.put("TZ", "UTC");
        want.put("AIPLAYER_LANGUAGE", "zho");
        want.put("HTTPS_PROXY", "http://corp:3128");
        want.put("AIPLAYER_MANAGED", "1");
        want.put("AIPLAYER_DATA_DIR", "/srv/aiplayer/bots/leader");
        assertEquals(want, env);
        assertFalse(env.containsKey("NODE_OPTIONS"));
    }

    @Test
    void theProxySettingReplacesTheServersOwn() {
        Map<String, String> server = server();
        server.put("https_proxy", "http://old:1");
        Map<String, String> env = BrainLauncher.environment(server, own(), "http://127.0.0.1:7890", false);
        assertEquals("http://127.0.0.1:7890", env.get("HTTPS_PROXY"));
        assertEquals("http://127.0.0.1:7890", env.get("HTTP_PROXY"));
        assertEquals("1", env.get("NODE_USE_ENV_PROXY"));
        assertEquals("localhost,127.0.0.1,::1", env.get("NO_PROXY"));
        assertFalse(env.containsKey("https_proxy"));
    }

    @Test
    void windowsNamesAreMatchedInAnyCase() {
        Map<String, String> server = new HashMap<>();
        server.put("Path", "C:\\Windows");
        server.put("SystemRoot", "C:\\Windows");
        server.put("NODE_OPTIONS", "x");
        Map<String, String> env = BrainLauncher.environment(server, own(), "", true);
        assertEquals("C:\\Windows", env.get("Path"));
        assertEquals("C:\\Windows", env.get("SystemRoot"));
        assertFalse(env.containsKey("NODE_OPTIONS"));
        // Elsewhere a name in another case is another variable.
        assertFalse(
            BrainLauncher.environment(server, own(), "", false)
                .containsKey("Path"));
    }
}
