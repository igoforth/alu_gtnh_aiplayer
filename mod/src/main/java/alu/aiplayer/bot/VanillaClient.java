package alu.aiplayer.bot;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.WeakHashMap;

import net.minecraft.entity.IMerchant;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.init.Items;
import net.minecraft.inventory.Container;
import net.minecraft.inventory.ContainerBeacon;
import net.minecraft.inventory.ContainerEnchantment;
import net.minecraft.inventory.ContainerMerchant;
import net.minecraft.inventory.ContainerRepair;
import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTTagCompound;
import net.minecraft.nbt.NBTTagList;
import net.minecraft.nbt.NBTTagString;
import net.minecraft.potion.Potion;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.tileentity.TileEntityBeacon;
import net.minecraft.tileentity.TileEntitySign;
import net.minecraft.util.ChatAllowedCharacters;
import net.minecraft.util.StatCollector;
import net.minecraft.village.MerchantRecipe;
import net.minecraft.village.MerchantRecipeList;
import net.minecraft.world.World;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;

/**
 * What the game's own client does on the screens where a player types or chooses something that is no slot: the
 * name in an anvil, the three offers of an enchanting table, a beacon's powers, the trade of a villager, the lines
 * of a sign, the pages of a book. The client keeps what is typed and sends the game's own packet for it, at the
 * moment its screen does; this keeps and sends the same.
 */
final class VanillaClient implements ModClient {

    /** What the player has typed or chosen on an open screen that the server does not hold. */
    private static final class Typed {

        /** The anvil's name field, and the stack in its first slot the field was last filled from. */
        String name = "";
        ItemStack named;
        /** The beacon's chosen powers as potion ids; -1 until chosen, when the beacon's own show. */
        int primary = -1, secondary = -1;
        /** The trade shown, counted from 0. */
        int trade;
    }

    private static final Map<Container, Typed> TYPED = Collections.synchronizedMap(new WeakHashMap<>());

    private static Typed typed(Container c) {
        return TYPED.computeIfAbsent(c, k -> new Typed());
    }

    private static final int NAME_LENGTH = 30;

    @Override
    public void controls(Bot bot, Container c, JsonArray out) {
        EntityPlayerMP p = bot.player();
        if (c instanceof ContainerRepair) anvil(bot, (ContainerRepair) c, out);
        else if (c instanceof ContainerEnchantment) enchanting(p, (ContainerEnchantment) c, out);
        else if (c instanceof ContainerBeacon) beacon((ContainerBeacon) c, out);
        else if (c instanceof ContainerMerchant) merchant(p, (ContainerMerchant) c, out);
    }

    @Override
    public boolean pressControl(Bot bot, Container c, String key) {
        if (c instanceof ContainerEnchantment) return enchant(bot, (ContainerEnchantment) c, key);
        if (c instanceof ContainerBeacon && key.equals("confirm")) return confirmBeacon(bot, (ContainerBeacon) c);
        return false;
    }

    @Override
    public boolean setControl(Bot bot, Container c, String key, JsonElement value, String typed) {
        if (typed != null) value = new JsonPrimitive(typed);
        if (c instanceof ContainerRepair && key.equals("name")) return name(bot, c, text(value));
        if (c instanceof ContainerBeacon && (key.equals("primary") || key.equals("secondary"))) {
            return power((ContainerBeacon) c, key.equals("primary"), text(value));
        }
        if (c instanceof ContainerMerchant && key.equals("trade")) return trade(bot, (ContainerMerchant) c, value);
        return false;
    }

    /** A player's client opens a book and quill by itself when it is used; the server is told nothing until it closes. */
    @Override
    public void usedInAir(BotConnection conn, ItemStack held) {
        if (held != null && held.getItem() == Items.writable_book) conn.draws(new BookEditor(held));
    }

    private static String text(JsonElement value) {
        return value == null || value.isJsonNull() ? "" : value.getAsString();
    }

    private static JsonObject shown(String key, Number value) {
        return J.obj("key", key, "kind", "number", "value", value, "readOnly", true);
    }

    /** Text as a field of the game takes it: no formatting sign, no control character. */
    private static void allowed(String what, String s, boolean lineBreaks) {
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            if (lineBreaks && ch == '\n') continue;
            if (!ChatAllowedCharacters.isAllowedCharacter(ch)) {
                throw RpcException.badRequest(what + " has a character the game does not take there (a formatting sign or a control character)");
            }
        }
    }

    // ── Anvil ──

    /**
     * The client fills the name field from whatever comes into the first slot and tells the server that name at
     * once; with nothing told, the server would take the field for empty and strip a name the item already has.
     */
    private static void anvil(Bot bot, ContainerRepair c, JsonArray out) {
        Typed t = typed(c);
        ItemStack first = c.getSlot(0).getStack();
        if (!ItemStack.areItemStacksEqual(first, t.named)) {
            t.named = first == null ? null : first.copy();
            t.name = first == null ? "" : first.getDisplayName();
            if (first != null) sendName(bot, t.name);
            c.detectAndSendChanges();
        }
        out.add(J.obj("key", "name", "kind", "text", "value", t.name));
        out.add(shown("cost", c.maximumCost));
        out.add(shown("yourLevels", bot.player().experienceLevel));
    }

    private static boolean name(Bot bot, Container c, String name) {
        allowed("the name", name, false);
        if (name.length() > NAME_LENGTH) {
            throw RpcException.badRequest("a name takes at most " + NAME_LENGTH + " characters; this has " + name.length());
        }
        typed(c).name = name;
        sendName(bot, name);
        return true;
    }

    private static void sendName(Bot bot, String name) {
        bot.conn().payload("MC|ItemName", name.getBytes(StandardCharsets.UTF_8));
    }

    // ── Enchanting table ──

    private static void enchanting(EntityPlayerMP p, ContainerEnchantment c, JsonArray out) {
        for (int i = 0; i < c.enchantLevels.length; i++) {
            int levels = c.enchantLevels[i];
            out.add(J.obj(
                "key", "enchant" + (i + 1), "kind", "button",
                "label", levels > 0 ? "enchant for " + levels + " levels" : "nothing offered"));
        }
        out.add(shown("yourLevels", p.experienceLevel));
    }

    private static boolean enchant(Bot bot, ContainerEnchantment c, String key) {
        int offer = numbered(key, "enchant") - 1;
        if (offer < 0 || offer >= c.enchantLevels.length) return false;
        EntityPlayerMP p = bot.player();
        int levels = c.enchantLevels[offer];
        if (levels <= 0) throw new RpcException("invalid", "nothing is offered there: the table offers once an item it can enchant is in its slot");
        if (p.experienceLevel < levels && !p.capabilities.isCreativeMode) {
            throw new RpcException("invalid", "that offer takes " + levels + " levels; the bot has " + p.experienceLevel);
        }
        bot.conn().enchant(offer);
        return true;
    }

    /** The number after a prefix (line2 → 2); 0 when the key is not of that kind. */
    private static int numbered(String key, String prefix) {
        if (!key.startsWith(prefix)) return 0;
        try {
            return Integer.parseInt(key.substring(prefix.length()));
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    // ── Beacon ──

    private static final String NONE = "none";

    private static String potionName(int id) {
        Potion potion = id > 0 && id < Potion.potionTypes.length ? Potion.potionTypes[id] : null;
        return potion == null ? NONE : StatCollector.translateToLocal(potion.getName());
    }

    /** The powers the beacon's pyramid lets a player choose as the first: the tiers up to its levels, three at most. */
    private static List<Integer> primaries(TileEntityBeacon beacon) {
        List<Integer> out = new ArrayList<>();
        for (int tier = 0; tier < beacon.getLevels() && tier < 3; tier++) {
            for (Potion potion : TileEntityBeacon.effectsList[tier]) out.add(potion.id);
        }
        return out;
    }

    private static void beacon(ContainerBeacon c, JsonArray out) {
        TileEntityBeacon beacon = c.func_148327_e();
        Typed t = typed(c);
        int primary = t.primary >= 0 ? t.primary : beacon.getPrimaryEffect();
        int secondary = t.secondary >= 0 ? t.secondary : beacon.getSecondaryEffect();
        out.add(shown("levels", beacon.getLevels()));
        List<String> first = new ArrayList<>();
        for (int id : primaries(beacon)) first.add(potionName(id));
        out.add(J.obj("key", "primary", "kind", "choice", "value", potionName(primary), "options", J.strings(first)));
        out.add(J.obj(
            "key", "secondary", "kind", "choice", "value", secondaryName(primary, secondary),
            "options", J.strings(secondaries(beacon, primary))));
        out.add(J.obj(
            "key", "confirm", "kind", "button",
            "label", "pay one item from the slot and set these powers; closes the screen"));
    }

    private static String secondaryName(int primary, int secondary) {
        if (secondary <= 0) return NONE;
        return secondary == primary ? potionName(primary) + " II" : potionName(secondary);
    }

    /** The second power: none, regeneration, or the first power once more (level II); only on a full pyramid. */
    private static List<String> secondaries(TileEntityBeacon beacon, int primary) {
        List<String> out = new ArrayList<>();
        out.add(NONE);
        if (beacon.getLevels() < 4) return out;
        out.add(potionName(Potion.regeneration.id));
        if (primary > 0) out.add(potionName(primary) + " II");
        return out;
    }

    private static boolean power(ContainerBeacon c, boolean first, String name) {
        TileEntityBeacon beacon = c.func_148327_e();
        Typed t = typed(c);
        int primary = t.primary >= 0 ? t.primary : beacon.getPrimaryEffect();
        int secondary = t.secondary >= 0 ? t.secondary : beacon.getSecondaryEffect();
        if (first) {
            for (int id : primaries(beacon)) {
                if (!potionName(id).equalsIgnoreCase(name.trim())) continue;
                // A second power that repeats the first goes with it.
                t.secondary = secondary == primary && secondary > 0 ? id : secondary;
                t.primary = id;
                return true;
            }
            throw RpcException.badRequest("the beacon offers no first power \"" + name + "\" at " + beacon.getLevels() + " levels");
        }
        List<String> options = secondaries(beacon, primary);
        for (String option : options) {
            if (!option.equalsIgnoreCase(name.trim())) continue;
            t.primary = primary;
            t.secondary = option.equals(NONE) ? 0 : option.endsWith(" II") ? primary : Potion.regeneration.id;
            return true;
        }
        throw RpcException.badRequest("the beacon offers no second power \"" + name + "\" (it offers " + String.join(", ", options) + ")");
    }

    private static boolean confirmBeacon(Bot bot, ContainerBeacon c) {
        TileEntityBeacon beacon = c.func_148327_e();
        Typed t = typed(c);
        int primary = t.primary >= 0 ? t.primary : beacon.getPrimaryEffect();
        int secondary = Math.max(0, t.secondary >= 0 ? t.secondary : beacon.getSecondaryEffect());
        if (primary <= 0) throw new RpcException("invalid", "no first power is chosen: set \"primary\" first");
        if (!c.getSlot(0).getHasStack()) {
            throw new RpcException("invalid", "the payment slot is empty: the beacon takes one emerald, diamond, gold ingot or iron ingot");
        }
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (DataOutputStream data = new DataOutputStream(bytes)) {
            data.writeInt(primary);
            data.writeInt(secondary);
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
        bot.conn().payload("MC|Beacon", bytes.toByteArray());
        bot.conn().closeWindow();
        return true;
    }

    // ── Villager ──

    private static final Field MERCHANT = merchantField();

    /** The field of the trading screen that holds who is traded with: found by its type, whatever it is called. */
    private static Field merchantField() {
        for (Field f : ContainerMerchant.class.getDeclaredFields()) {
            if (f.getType() != IMerchant.class) continue;
            f.setAccessible(true);
            return f;
        }
        return null;
    }

    private static MerchantRecipeList offers(EntityPlayerMP p, ContainerMerchant c) {
        try {
            IMerchant merchant = MERCHANT == null ? null : (IMerchant) MERCHANT.get(c);
            return merchant == null ? null : merchant.getRecipes(p);
        } catch (IllegalAccessException e) {
            return null;
        }
    }

    private static String stack(ItemStack s) {
        return s.stackSize + "× " + s.getDisplayName();
    }

    private static List<String> offerLines(MerchantRecipeList offers) {
        List<String> out = new ArrayList<>();
        if (offers == null) return out;
        for (int i = 0; i < offers.size(); i++) {
            MerchantRecipe r = (MerchantRecipe) offers.get(i);
            String wants = stack(r.getItemToBuy()) + (r.hasSecondItemToBuy() ? " + " + stack(r.getSecondItemToBuy()) : "");
            out.add((i + 1) + ": " + wants + " → " + stack(r.getItemToSell()) + (r.isRecipeDisabled() ? " (locked)" : ""));
        }
        return out;
    }

    private static void merchant(EntityPlayerMP p, ContainerMerchant c, JsonArray out) {
        List<String> lines = offerLines(offers(p, c));
        Typed t = typed(c);
        if (t.trade >= lines.size()) t.trade = 0;
        out.add(J.obj(
            "key", "trade", "kind", "choice", "value", lines.isEmpty() ? NONE : lines.get(t.trade),
            "options", J.strings(lines)));
    }

    private static boolean trade(Bot bot, ContainerMerchant c, JsonElement value) {
        List<String> lines = offerLines(offers(bot.player(), c));
        String wanted = text(value).trim();
        int index = -1;
        for (int i = 0; i < lines.size(); i++) {
            if (lines.get(i).equalsIgnoreCase(wanted) || wanted.equals(String.valueOf(i + 1)) || wanted.startsWith((i + 1) + ":")) index = i;
        }
        if (index < 0) throw RpcException.badRequest("there is no trade \"" + wanted + "\": give its number, 1 to " + lines.size());
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (DataOutputStream data = new DataOutputStream(bytes)) {
            data.writeInt(index);
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
        typed(c).trade = index;
        bot.conn().payload("MC|TrSel", bytes.toByteArray());
        return true;
    }

    // ── Sign ──

    /**
     * The editor the server opens to whoever placed a sign, once. The lines typed go to the server as it closes.
     */
    static final class SignEditor implements DrawnScreen {

        private static final int LINE_LENGTH = 15;

        private final int[] at;
        private final String[] lines = { "", "", "", "" };

        SignEditor(int[] at) {
            this.at = at;
        }

        @Override
        public String name() {
            return "SignEditor";
        }

        @Override
        public void controls(JsonArray out) {
            for (int i = 0; i < lines.length; i++) out.add(J.obj("key", "line" + (i + 1), "kind", "text", "value", lines[i]));
        }

        @Override
        public boolean set(Bot bot, String key, JsonElement value) {
            int line = numbered(key, "line");
            if (line < 1 || line > lines.length) return false;
            String s = text(value);
            allowed("the line", s, false);
            if (s.length() > LINE_LENGTH) {
                throw RpcException.badRequest("a line of a sign takes at most " + LINE_LENGTH + " characters; this has " + s.length());
            }
            lines[line - 1] = s;
            return true;
        }

        @Override
        public void close(Bot bot, JsonObject out) {
            if (!bot.online()) return;
            bot.conn().writeSign(at, lines);
            World w = bot.player().worldObj;
            TileEntity te = w.blockExists(at[0], at[1], at[2]) ? w.getTileEntity(at[0], at[1], at[2]) : null;
            JsonObject sign = J.pos(at[0], at[1], at[2]);
            if (te instanceof TileEntitySign) sign.add("text", J.strings(Arrays.asList(((TileEntitySign) te).signText)));
            out.add("sign", sign);
        }
    }

    // ── Book and quill ──

    /**
     * A book and quill open for writing. The client holds the pages and sends them all as the screen closes; signing
     * sends them with the title and makes the book a written one.
     */
    static final class BookEditor implements DrawnScreen {

        private static final int PAGES = 50;
        private static final int PAGE_LENGTH = 256;
        private static final int TITLE_LENGTH = 16;

        private final List<String> pages = new ArrayList<>();
        private String title = "";
        private boolean changed, signed;

        BookEditor(ItemStack book) {
            NBTTagCompound tag = book.getTagCompound();
            if (tag != null && tag.hasKey("pages", 9)) {
                NBTTagList list = tag.getTagList("pages", 8);
                for (int i = 0; i < list.tagCount() && i < PAGES; i++) pages.add(list.getStringTagAt(i));
            }
        }

        @Override
        public String name() {
            return "BookEditor";
        }

        @Override
        public void controls(JsonArray out) {
            for (int i = 0; i < pages.size(); i++) out.add(J.obj("key", "page" + (i + 1), "kind", "text", "value", pages.get(i)));
            if (pages.size() < PAGES) out.add(J.obj("key", "page" + (pages.size() + 1), "kind", "text", "value", ""));
            out.add(J.obj("key", "title", "kind", "text", "value", title));
            out.add(J.obj(
                "key", "sign", "kind", "button",
                "label", "sign the book under its title: a signed book can no longer be changed; closes the screen"));
        }

        @Override
        public boolean set(Bot bot, String key, JsonElement value) {
            String s = text(value);
            if (key.equals("title")) {
                allowed("the title", s, false);
                if (s.length() > TITLE_LENGTH) {
                    throw RpcException.badRequest("a title takes at most " + TITLE_LENGTH + " characters; this has " + s.length());
                }
                title = s;
                return true;
            }
            int page = numbered(key, "page");
            if (page < 1) return false;
            if (page > pages.size() + 1 || page > PAGES) {
                throw RpcException.badRequest("the book has " + pages.size() + " pages; the next one to write is page " + Math.min(pages.size() + 1, PAGES) + " (a book takes " + PAGES + ")");
            }
            allowed("the page", s, true);
            if (s.length() > PAGE_LENGTH) {
                throw RpcException.badRequest("a page takes at most " + PAGE_LENGTH + " characters; this has " + s.length());
            }
            if (page > pages.size()) pages.add(s);
            else pages.set(page - 1, s);
            changed = true;
            return true;
        }

        /** The book in the hand with these pages in it, the empty ones at the end left off; null when it is not held. */
        private ItemStack written(Bot bot) {
            ItemStack held = bot.player().inventory.getCurrentItem();
            if (held == null || held.getItem() != Items.writable_book) return null;
            ItemStack copy = held.copy();
            NBTTagList list = new NBTTagList();
            int last = pages.size();
            while (last > 1 && pages.get(last - 1).isEmpty()) last--;
            for (int i = 0; i < last; i++) list.appendTag(new NBTTagString(pages.get(i)));
            if (list.tagCount() == 0) list.appendTag(new NBTTagString(""));
            copy.setTagInfo("pages", list);
            return copy;
        }

        @Override
        public boolean press(Bot bot, String key) {
            if (!key.equals("sign")) return false;
            if (title.trim().isEmpty()) throw new RpcException("invalid", "the book has no title: set \"title\" first");
            ItemStack book = written(bot);
            if (book == null) throw new RpcException("invalid", "the book and quill is no longer in the hand");
            book.setTagInfo("author", new NBTTagString(bot.player().getCommandSenderName()));
            book.setTagInfo("title", new NBTTagString(title.trim()));
            book.func_150996_a(Items.written_book);
            bot.conn().payload("MC|BSign", ClientPackets.stackBytes(book));
            signed = true;
            return true;
        }

        @Override
        public boolean closed() {
            return signed;
        }

        @Override
        public void close(Bot bot, JsonObject out) {
            if (signed || !bot.online()) return;
            JsonObject book = new JsonObject();
            ItemStack written = changed ? written(bot) : null;
            if (written != null) {
                bot.conn().payload("MC|BEdit", ClientPackets.stackBytes(written));
                book.addProperty("pages", written.getTagCompound().getTagList("pages", 8).tagCount());
            } else if (changed) {
                book.addProperty("notHeld", true);
            }
            book.addProperty("written", written != null);
            out.add("book", book);
        }
    }
}
