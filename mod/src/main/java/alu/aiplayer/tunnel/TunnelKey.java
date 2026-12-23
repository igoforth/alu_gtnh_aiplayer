package alu.aiplayer.tunnel;

import java.nio.charset.StandardCharsets;
import java.util.Base64;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * The key a relayed request shows the panel in place of a session. Both ends work it out from the bridge token the
 * mod handed that brain on its standard input (the brain: {@code tunnelKey} in src/panel/auth.ts), which exists
 * only in the two processes' memory.
 */
public final class TunnelKey {

    private TunnelKey() {}

    public static final String KEY_HEADER = "X-Aiplayer-Tunnel-Key";
    public static final String PLAYER_HEADER = "X-Aiplayer-Tunnel-Player";
    public static final String OWNER_HEADER = "X-Aiplayer-Tunnel-Owner";

    public static String of(String bridgeToken) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(bridgeToken.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString(mac.doFinal("aiplayer panel tunnel".getBytes(StandardCharsets.UTF_8)));
        } catch (java.security.GeneralSecurityException e) {
            throw new IllegalStateException("this Java has no HMAC-SHA256", e);
        }
    }
}
