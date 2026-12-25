package alu.aiplayer.util;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

/** JSON files that people may also read and edit: UTF-8, indented, ending in a line break. */
public final class JsonFile {

    private static final Gson INDENTED = new GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create();

    private JsonFile() {}

    /** What the file holds, whatever kind of JSON it is. */
    public static JsonElement read(File file) throws IOException {
        return new JsonParser().parse(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
    }

    /** The object the file holds; anything else in it is an error. */
    public static JsonObject object(File file) throws IOException {
        JsonElement e = read(file);
        if (!e.isJsonObject()) throw new IllegalArgumentException("expected a JSON object");
        return e.getAsJsonObject();
    }

    /** Writes the file as {@link AtomicFile#write} does, without a backup. */
    public static void write(File file, JsonElement json) throws IOException {
        AtomicFile.write(file, (INDENTED.toJson(json) + "\n").getBytes(StandardCharsets.UTF_8), false);
    }
}
