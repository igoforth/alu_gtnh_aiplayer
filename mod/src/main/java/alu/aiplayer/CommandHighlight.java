package alu.aiplayer;

import java.util.List;

import net.minecraft.command.CommandBase;
import net.minecraft.command.ICommandSender;
import net.minecraft.command.NumberInvalidException;
import net.minecraft.command.WrongUsageException;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.util.ChatComponentText;
import net.minecraft.util.EnumChatFormatting;

import alu.aiplayer.bot.BlockHighlights;
import alu.aiplayer.bot.ChatCoords;

/**
 * {@code /aihighlight <dim> <x1> <y1> <z1> [x2 y2 z2]}: invoked when any player clicks a highlighted coordinate link
 * in a bot's chat or whisper message, sending a client block-highlight packet to that player alone.
 */
public final class CommandHighlight extends CommandBase {

    @Override
    public String getCommandName() {
        return "aihighlight";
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
    public String getCommandUsage(ICommandSender sender) {
        return "/aihighlight <dim> <x> <y> <z> [x2 y2 z2]";
    }

    @Override
    public void processCommand(ICommandSender sender, String[] args) throws NumberInvalidException {
        if (!(sender instanceof EntityPlayerMP player)) return;
        if (args.length != 4 && args.length != 7) {
            throw new WrongUsageException(getCommandUsage(sender));
        }
        int dim = parseIntBounded(sender, args[0], -10000, 10000);
        int ax = parseIntBounded(sender, args[1], -ChatCoords.MAX_XZ, ChatCoords.MAX_XZ);
        int ay = parseIntBounded(sender, args[2], 0, ChatCoords.MAX_Y);
        int az = parseIntBounded(sender, args[3], -ChatCoords.MAX_XZ, ChatCoords.MAX_XZ);
        int bx = args.length == 7 ? parseIntBounded(sender, args[4], -ChatCoords.MAX_XZ, ChatCoords.MAX_XZ) : ax;
        int by = args.length == 7 ? parseIntBounded(sender, args[5], 0, ChatCoords.MAX_Y) : ay;
        int bz = args.length == 7 ? parseIntBounded(sender, args[6], -ChatCoords.MAX_XZ, ChatCoords.MAX_XZ) : az;

        ChatCoords.Span span = new ChatCoords.Span(
            0,
            0,
            Math.min(ax, bx),
            Math.min(ay, by),
            Math.min(az, bz),
            Math.max(ax, bx),
            Math.max(ay, by),
            Math.max(az, bz),
            dim);

        if (player.dimension != dim) {
            note(player, span.label() + " is in " + ChatCoords.dimName(dim) + ".");
            return;
        }
        List<ChatCoords.Cell> cells = span.cells(BlockHighlights.MAX_CLICK_CELLS);
        if (!BlockHighlights.highlightOnClick(player, cells, dim)) {
            note(player, "Block highlighting requires FindIt or Share Where I am on the server.");
        }
    }

    private static void note(EntityPlayerMP player, String text) {
        ChatComponentText msg = new ChatComponentText(text);
        msg.getChatStyle()
            .setColor(EnumChatFormatting.GRAY);
        player.addChatMessage(msg);
    }
}
