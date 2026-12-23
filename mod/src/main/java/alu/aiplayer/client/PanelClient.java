package alu.aiplayer.client;

import java.io.IOException;

import net.minecraft.client.Minecraft;
import net.minecraft.client.network.NetHandlerPlayClient;
import net.minecraft.command.CommandBase;
import net.minecraft.command.ICommandSender;
import net.minecraft.event.ClickEvent;
import net.minecraft.network.play.client.C17PacketCustomPayload;
import net.minecraft.util.ChatComponentText;
import net.minecraft.util.EnumChatFormatting;
import net.minecraft.util.IChatComponent;
import net.minecraftforge.client.ClientCommandHandler;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.tunnel.Frames;
import alu.aiplayer.tunnel.LocalDoor;
import cpw.mods.fml.common.FMLCommonHandler;
import cpw.mods.fml.common.eventhandler.SubscribeEvent;
import cpw.mods.fml.common.gameevent.TickEvent;
import cpw.mods.fml.common.network.FMLEventChannel;
import cpw.mods.fml.common.network.FMLNetworkEvent;
import io.netty.buffer.ByteBuf;

/**
 * The panel through the game connection, the client's side: {@code /aipanel} asks the server for it, and when the
 * server agrees a door opens on this computer ({@link LocalDoor}) and the chat shows a link to it. The door lasts
 * until the player leaves the server or the server takes the panel back.
 */
public final class PanelClient {

    /** A server that has the mod answers a hello within moments; one that has not never does. */
    private static final int ANSWER_TICKS = 100;

    private LocalDoor door;
    /** Ticks left to wait for the server's answer; 0 when none is awaited. */
    private int waiting;

    private PanelClient() {}

    public static void install(FMLEventChannel channel) {
        PanelClient client = new PanelClient();
        channel.register(client);
        FMLCommonHandler.instance()
            .bus()
            .register(client);
        ClientCommandHandler.instance.registerCommand(client.new Command());
    }

    private final class Command extends CommandBase {

        @Override
        public String getCommandName() {
            return "aipanel";
        }

        @Override
        public String getCommandUsage(ICommandSender sender) {
            return "/aipanel";
        }

        @Override
        public int getRequiredPermissionLevel() {
            return 0;
        }

        @Override
        public boolean canCommandSenderUseCommand(ICommandSender sender) {
            return true;
        }

        @Override
        public void processCommand(ICommandSender sender, String[] args) {
            ask();
        }
    }

    /** On the client thread. */
    private void ask() {
        if (door != null) {
            showLink();
            return;
        }
        waiting = ANSWER_TICKS;
        send(Frames.hello());
    }

    @SubscribeEvent
    public void onTick(TickEvent.ClientTickEvent event) {
        if (event.phase != TickEvent.Phase.END || waiting == 0 || --waiting > 0) return;
        say("The server did not answer: it does not run the AI player mod, or runs a version without this.");
    }

    @SubscribeEvent
    public void onPacket(FMLNetworkEvent.ClientCustomPacketEvent event) {
        ByteBuf payload = event.packet.payload();
        byte[] frame = new byte[payload.readableBytes()];
        payload.getBytes(payload.readerIndex(), frame);
        if (Frames.type(frame) == Frames.WELCOME) {
            Minecraft.getMinecraft()
                .func_152344_a(() -> welcome(Frames.welcomed(frame), Frames.message(frame)));
            return;
        }
        // The door hands it to a thread of its own, so this waits on nothing.
        LocalDoor open = door;
        if (open != null) open.frame(frame);
    }

    @SubscribeEvent
    public void onLeave(FMLNetworkEvent.ClientDisconnectionFromServerEvent event) {
        Minecraft.getMinecraft()
            .func_152344_a(this::shut);
    }

    /** On the client thread. */
    private void welcome(boolean ok, String message) {
        waiting = 0;
        if (!ok) {
            shut();
            say(message);
            return;
        }
        if (door == null) {
            try {
                door = new LocalDoor(PanelClient::send);
            } catch (IOException e) {
                AiPlayerMod.LOG.warn("No port could be opened on this computer for the AI player's panel", e);
                say("No port could be opened on this computer for the panel: " + e.getMessage());
                return;
            }
        }
        showLink();
    }

    private void shut() {
        if (door == null) return;
        door.close();
        door = null;
    }

    private void showLink() {
        IChatComponent link = new ChatComponentText("[Open the AI player's panel]");
        link.getChatStyle()
            .setColor(EnumChatFormatting.AQUA)
            .setUnderlined(true)
            .setChatClickEvent(new ClickEvent(ClickEvent.Action.OPEN_URL, door.link()));
        show(
            link.appendSibling(
                new ChatComponentText(" It opens in your browser and works while you stay on this server.")
                    .setChatStyle(new net.minecraft.util.ChatStyle().setColor(EnumChatFormatting.GRAY).setUnderlined(false))));
    }

    private static void say(String text) {
        show(new ChatComponentText(text));
    }

    private static void show(IChatComponent line) {
        Minecraft mc = Minecraft.getMinecraft();
        if (mc.thePlayer != null) mc.thePlayer.addChatMessage(line);
    }

    /** Straight onto the connection, which takes packets from any thread. */
    private static void send(byte[] frame) {
        NetHandlerPlayClient net = Minecraft.getMinecraft()
            .getNetHandler();
        if (net != null) net.addToSendQueue(new C17PacketCustomPayload(Frames.CHANNEL, frame));
    }
}
