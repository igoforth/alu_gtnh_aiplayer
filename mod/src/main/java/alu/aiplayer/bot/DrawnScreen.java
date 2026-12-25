package alu.aiplayer.bot;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

/**
 * A screen a player's client draws by itself, with no container on the server behind it: a sign's editor, a book
 * being written. The client keeps what the player types and sends it when the screen closes; the bot has no client,
 * so its body keeps it and sends the same.
 */
public interface DrawnScreen {

    /** What the screen is called, as the open screen's name. */
    String name();

    /** Its controls, as a screen's are listed: {key, kind, value?, label?}. */
    void controls(JsonArray out);

    /** Presses one of its buttons. False when it has none of that name. */
    default boolean press(Bot bot, String key) {
        return false;
    }

    /** Brings one of its controls to a value. False when it has none of that name. */
    default boolean set(Bot bot, String key, JsonElement value) {
        return false;
    }

    /** Whether one of its buttons closed it. */
    default boolean closed() {
        return false;
    }

    /** What the client does as the player closes it; what came of that goes into {@code out}. */
    void close(Bot bot, JsonObject out);
}
