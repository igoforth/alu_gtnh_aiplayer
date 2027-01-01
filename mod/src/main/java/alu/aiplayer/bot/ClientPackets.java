package alu.aiplayer.bot;

import java.io.IOException;

import net.minecraft.item.ItemStack;
import net.minecraft.network.Packet;
import net.minecraft.network.PacketBuffer;
import net.minecraft.network.play.client.C02PacketUseEntity;
import net.minecraft.network.play.client.C03PacketPlayer;
import net.minecraft.network.play.client.C07PacketPlayerDigging;
import net.minecraft.network.play.client.C08PacketPlayerBlockPlacement;
import net.minecraft.network.play.client.C09PacketHeldItemChange;
import net.minecraft.network.play.client.C0APacketAnimation;
import net.minecraft.network.play.client.C0DPacketCloseWindow;
import net.minecraft.network.play.client.C11PacketEnchantItem;
import net.minecraft.network.play.client.C12PacketUpdateSign;
import net.minecraft.network.play.client.C17PacketCustomPayload;

import io.netty.buffer.Unpooled;

/**
 * Builds the packets a real client would send. Their value constructors are client-only and do not exist on a
 * dedicated server, so each packet is filled by decoding the same bytes a client puts on the wire.
 */
final class ClientPackets {

    private ClientPackets() {}

    static final int DIG_START = 0;
    static final int DIG_ABORT = 1;
    static final int DIG_FINISH = 2;
    static final int RELEASE_USE = 5;

    static C07PacketPlayerDigging digging(int status, int x, int y, int z, int face) {
        PacketBuffer b = buffer();
        b.writeByte(status);
        b.writeInt(x);
        b.writeByte(y);
        b.writeInt(z);
        b.writeByte(face);
        return read(new C07PacketPlayerDigging(), b);
    }

    /** side 255 means "use the held item in the air" (eat, throw…). */
    static C08PacketPlayerBlockPlacement placement(int x, int y, int z, int side, ItemStack held, float hitX,
        float hitY, float hitZ) {
        PacketBuffer b = buffer();
        b.writeInt(x);
        b.writeByte(y);
        b.writeInt(z);
        b.writeByte(side);
        try {
            b.writeItemStackToBuffer(held);
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
        b.writeByte((int) (hitX * 16.0F));
        b.writeByte((int) (hitY * 16.0F));
        b.writeByte((int) (hitZ * 16.0F));
        return read(new C08PacketPlayerBlockPlacement(), b);
    }

    static C03PacketPlayer.C06PacketPlayerPosLook posLook(double x, double feetY, double z, float yaw, float pitch,
        boolean onGround) {
        PacketBuffer b = buffer();
        b.writeDouble(x);
        b.writeDouble(feetY);
        b.writeDouble(feetY + 1.62D);
        b.writeDouble(z);
        b.writeFloat(yaw);
        b.writeFloat(pitch);
        b.writeByte(onGround ? 1 : 0);
        return read(new C03PacketPlayer.C06PacketPlayerPosLook(), b);
    }

    static C02PacketUseEntity entity(int id, boolean left) {
        PacketBuffer b = buffer();
        b.writeInt(id);
        b.writeByte(left ? 1 : 0);
        return read(new C02PacketUseEntity(), b);
    }

    static C09PacketHeldItemChange heldItem(int slot) {
        PacketBuffer b = buffer();
        b.writeShort(slot);
        return read(new C09PacketHeldItemChange(), b);
    }

    static C0APacketAnimation swing(int entityId) {
        PacketBuffer b = buffer();
        b.writeInt(entityId);
        b.writeByte(1);
        return read(new C0APacketAnimation(), b);
    }

    static C0DPacketCloseWindow closeWindow(int windowId) {
        PacketBuffer b = buffer();
        b.writeByte(windowId);
        return read(new C0DPacketCloseWindow(), b);
    }

    /** What a client sends when its sign editor closes: the four lines typed. */
    static C12PacketUpdateSign sign(int x, int y, int z, String[] lines) {
        PacketBuffer b = buffer();
        b.writeInt(x);
        b.writeShort(y);
        b.writeInt(z);
        try {
            for (int i = 0; i < 4; i++) b.writeStringToBuffer(lines[i]);
        } catch (IOException e) {
            throw new IllegalStateException("cannot write sign text", e);
        }
        return read(new C12PacketUpdateSign(), b);
    }

    /** A click on one of the three offers of an enchanting table's screen. */
    static C11PacketEnchantItem enchant(int windowId, int offer) {
        PacketBuffer b = buffer();
        b.writeByte(windowId);
        b.writeByte(offer);
        return read(new C11PacketEnchantItem(), b);
    }

    /** One of the game's own messages on a named channel (a trade chosen, an item named, a book written…). */
    static C17PacketCustomPayload payload(String channel, byte[] data) {
        PacketBuffer b = buffer();
        try {
            b.writeStringToBuffer(channel);
        } catch (IOException e) {
            throw new IllegalStateException("cannot name the channel " + channel, e);
        }
        b.writeShort(data.length);
        b.writeBytes(data);
        return read(new C17PacketCustomPayload(), b);
    }

    /** A stack as it goes over the wire inside such a message. */
    static byte[] stackBytes(ItemStack stack) {
        PacketBuffer b = buffer();
        try {
            b.writeItemStackToBuffer(stack);
        } catch (IOException e) {
            throw new IllegalStateException("cannot write the stack", e);
        }
        byte[] out = new byte[b.readableBytes()];
        b.readBytes(out);
        return out;
    }

    /** Where the sign editor the server opens for its client is: the sign's cell. */
    static int[] signEditor(Packet opened) {
        PacketBuffer b = buffer();
        try {
            opened.writePacketData(b);
        } catch (IOException e) {
            throw new IllegalStateException("cannot read where the sign editor opened", e);
        }
        return new int[] { b.readInt(), b.readInt(), b.readInt() };
    }

    /** Which game-state notice the server sent ({@link net.minecraft.network.play.server.S2BPacketChangeGameState}). */
    static int gameState(Packet changed) {
        PacketBuffer b = buffer();
        try {
            changed.writePacketData(b);
        } catch (IOException e) {
            throw new IllegalStateException("cannot read game-state packet", e);
        }
        return b.readUnsignedByte();
    }

    private static PacketBuffer buffer() {
        return new PacketBuffer(Unpooled.buffer(64));
    }

    private static <T extends Packet> T read(T packet, PacketBuffer data) {
        try {
            packet.readPacketData(data);
        } catch (IOException e) {
            throw new IllegalStateException("cannot build " + packet.getClass().getSimpleName(), e);
        }
        return packet;
    }
}
