package alu.aiplayer.tunnel;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

import io.netty.buffer.ByteBuf;

/**
 * What travels on the mod's network channel, one frame to a packet. The first byte says which:
 * <ul>
 * <li>{@link #HELLO}, client to server: "may I have the panel?" Nothing follows.</li>
 * <li>{@link #WELCOME}, server to client: one byte, 1 for yes, then a line of UTF-8 to show the player. Sent in
 * answer to a hello, and again with 0 when the server takes the panel away.</li>
 * <li>{@link #DATA}, both ways: a stream's number (four bytes) and bytes of it. A stream is one connection of the
 * player's browser; the client gives each a number of its own and the first data opens one. Frames of different
 * streams may arrive in any order.</li>
 * <li>{@link #CLOSE}, both ways: a stream's number. That stream is over.</li>
 * </ul>
 */
public final class Frames {

    private Frames() {}

    public static final String CHANNEL = "aiplayer|panel";

    public static final byte HELLO = 1;
    public static final byte WELCOME = 2;
    public static final byte DATA = 3;
    public static final byte CLOSE = 4;

    /** A packet from a client holds under 32 KiB, so a client's data frames stay well below. */
    public static final int CLIENT_CHUNK = 16 * 1024;
    public static final int SERVER_CHUNK = 30 * 1024;

    /** Where the pieces of a frame go: one call, one packet. Safe to call from any thread. */
    public interface Sink {

        void send(byte[] frame);
    }

    public static byte[] hello() {
        return new byte[] { HELLO };
    }

    public static byte[] welcome(boolean ok, String message) {
        byte[] text = message.getBytes(StandardCharsets.UTF_8);
        return ByteBuffer.allocate(2 + text.length)
            .put(WELCOME)
            .put((byte) (ok ? 1 : 0))
            .put(text)
            .array();
    }

    public static byte[] data(int stream, byte[] bytes, int offset, int length) {
        return ByteBuffer.allocate(5 + length)
            .put(DATA)
            .putInt(stream)
            .put(bytes, offset, length)
            .array();
    }

    public static byte[] close(int stream) {
        return ByteBuffer.allocate(5)
            .put(CLOSE)
            .putInt(stream)
            .array();
    }

    /** Sends bytes as data frames of at most {@code chunk} each. */
    public static void send(Sink sink, int stream, byte[] bytes, int chunk) {
        for (int at = 0; at < bytes.length; at += chunk) {
            sink.send(data(stream, bytes, at, Math.min(chunk, bytes.length - at)));
        }
    }

    /** The frame in a packet's payload, which is left as it is. */
    public static byte[] read(ByteBuf payload) {
        byte[] frame = new byte[payload.readableBytes()];
        payload.getBytes(payload.readerIndex(), frame);
        return frame;
    }

    public static byte type(byte[] frame) {
        return frame.length == 0 ? 0 : frame[0];
    }

    /** The stream of a data or close frame, or -1 when the frame is too short to name one. */
    public static int stream(byte[] frame) {
        return frame.length < 5 ? -1
            : ByteBuffer.wrap(frame, 1, 4)
                .getInt();
    }

    public static byte[] payload(byte[] frame) {
        return Arrays.copyOfRange(frame, 5, frame.length);
    }

    public static boolean welcomed(byte[] frame) {
        return frame.length >= 2 && frame[1] == 1;
    }

    public static String message(byte[] frame) {
        return frame.length <= 2 ? "" : new String(frame, 2, frame.length - 2, StandardCharsets.UTF_8);
    }
}
