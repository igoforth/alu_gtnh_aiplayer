package alu.aiplayer;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.File;
import java.io.IOException;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import alu.aiplayer.util.JsonFile;

/** What the tests ask of JSON answers and of errors. A field that is not there fails the test. */
public final class Checks {

    private Checks() {}

    public static JsonObject json(String text) {
        return new JsonParser().parse(text).getAsJsonObject();
    }

    public static JsonObject read(File file) throws IOException {
        return JsonFile.read(file).getAsJsonObject();
    }

    public static String text(JsonObject o, String key) {
        return o.get(key).getAsString();
    }

    public static int number(JsonObject o, String key) {
        return o.get(key).getAsInt();
    }

    public static boolean yes(JsonObject o, String key) {
        return o.get(key).getAsBoolean();
    }

    /** The result of a bridge answer, which has to be one. */
    public static JsonObject result(JsonObject answer) {
        assertTrue(yes(answer, "ok"), answer.toString());
        return answer.getAsJsonObject("result");
    }

    /** The code of a bridge answer, which has to be an error. */
    public static String errorCode(JsonObject answer) {
        assertFalse(yes(answer, "ok"), answer.toString());
        return text(answer.getAsJsonObject("error"), "code");
    }

    public static void assertSays(Throwable e, String part) {
        assertTrue(e.getMessage().contains(part), e.getMessage());
    }
}
