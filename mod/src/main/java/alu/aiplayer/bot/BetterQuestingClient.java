package alu.aiplayer.bot;

import java.util.AbstractMap;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Consumer;
import java.util.stream.Collectors;
import java.util.stream.IntStream;

import net.minecraft.entity.item.EntityItem;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTTagCompound;
import net.minecraft.util.ResourceLocation;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.act.Inventories;
import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;
import alu.aiplayer.world.Quests;

import betterquesting.api.api.QuestingAPI;
import betterquesting.api.enums.EnumPartyStatus;
import betterquesting.api.properties.NativeProps;
import betterquesting.api.questing.IQuest;
import betterquesting.api.questing.party.IParty;
import betterquesting.api.questing.rewards.IReward;
import betterquesting.api.questing.tasks.ITask;
import betterquesting.api.utils.BigItemStack;
import betterquesting.api.utils.NBTConverter;
import betterquesting.api2.storage.DBEntry;
import betterquesting.api2.utils.Tuple2;
import betterquesting.core.BetterQuesting;
import betterquesting.network.PacketAssembly;
import betterquesting.network.PacketQuesting;
import betterquesting.network.PacketTypeRegistry;
import betterquesting.questing.QuestDatabase;
import betterquesting.questing.party.PartyInvitations;
import betterquesting.questing.party.PartyManager;
import betterquesting.storage.NameCache;
import bq_standard.rewards.RewardChoice;
import bq_standard.tasks.TaskCheckbox;

/**
 * BetterQuesting's client parts. The quest book is a screen drawn only by the game client (the book item's
 * right-click, ItemQuestBook.onItemRightClick, and its key exist only there and open GuiHome); the server has no
 * screen and no container for it. A player does four things in it, each a click that makes the client send the
 * server one of the mod's messages over its channel (BQ_NET_CHAN, the NBT compressed and cut into pieces by
 * PacketAssembly):
 * <ul>
 * <li>a quest's Detect/Submit button (GuiQuest, NetQuestAction.requestDetect): {@code betterquesting:quest_action},
 * action 1;</li>
 * <li>its Claim button (NetQuestAction.requestClaim): the same message, action 0;</li>
 * <li>the box of a checkbox task (PanelTaskCheckbox, NetTaskCheckbox.requestClick): {@code bq_standard:task_checkbox};</li>
 * <li>one of the items of a choice reward (PanelRewardChoice, NetRewardChoice.requestChoice):
 * {@code bq_standard:choice_reward}.</li>
 * </ul>
 * The body sends these messages as that client does and hands them to the server's handler of the channel, then
 * reports what could be seen to change. Tasks and rewards are given by their place in the quest's lists (the order
 * quest.get lists them, which is the book's own); the messages carry the book's ids for them, which are not always
 * 0, 1, 2...
 */
public final class BetterQuestingClient implements ModClient {

    private static final String QUEST_ACTION = "betterquesting:quest_action";
    private static final String PARTY_ACTION = "betterquesting:party_action";
    private static final String CHECKBOX = "bq_standard:task_checkbox";
    private static final String CHOICE = "bq_standard:choice_reward";
    /** NetQuestAction's action codes. */
    private static final int CLAIM = 0, DETECT = 1;
    /** NetPartyAction's action codes. */
    private static final int PARTY_INVITE = 3, PARTY_ACCEPT = 4, PARTY_KICK = 5;
    private static final long PARTY_INVITE_MS = 7L * 24 * 60 * 60 * 1000;

    static final String KEY = "key.betterquesting.quests";

    /** Of what {@link ModClient} covers only the screen is here: nothing else of it reaches the server. */
    @Override
    public void clientScreens(JsonArray out) {
        out.add(
            Json.of(
                "screen", "the quest book (BetterQuesting)",
                "item", Json.of("id", "questbook:ItemQuestBook"),
                "key", KEY,
                "keyName", "Open Quests",
                "instead", Json.strings(Arrays.asList("quest.submit", "quest.check", "quest.choose", "quest.claim"))));
    }

    // ---- the buttons --------------------------------------------------------------------------------------------

    /** The quest screen's Detect/Submit button. */
    public JsonObject submit(Bot bot, String id) {
        Press press = new Press(bot, Quests.find(id));
        if (!press.q.canSubmit(press.p)) return press.notPressed("Detect/Submit", press.whyNoSubmit());
        press.action(DETECT);
        String note = press.q.isUnlocked(press.who) ? null
            : "the quest is locked: the quest book takes a submission only for an unlocked quest, so nothing was looked at; it needs "
                + press.missingRequirements();
        return Json.put(press.after(true), "note", note);
    }

    /** The box of a checkbox task; {@code task} is its place in the quest's tasks, from 0. */
    public JsonObject check(Bot bot, String id, int task) {
        Map.Entry<UUID, IQuest> e = Quests.find(id);
        List<DBEntry<ITask>> tasks = tasks(e.getValue());
        if (task < 0 || task >= tasks.size()) {
            throw RpcException.badRequest("the quest has " + tasks.size() + " task(s), numbered from 0; there is no task " + task);
        }
        ITask t = tasks.get(task)
            .getValue();
        if (!(t instanceof TaskCheckbox)) {
            throw RpcException.badRequest("task " + task + " is a " + Quests.kind(t.getUnlocalisedName()) + " task, not a checkbox");
        }
        Press press = new Press(bot, e);
        if (t.isComplete(press.who)) return press.notPressed("checkbox", "that checkbox is already ticked");
        NBTTagCompound m = NBTConverter.UuidValueType.QUEST.writeId(e.getKey());
        m.setInteger(
            "taskID",
            tasks.get(task)
                .getID());
        send(bot, CHECKBOX, m);
        String note = press.q.isUnlocked(press.who) || press.q.isComplete(press.who) ? null
            : "the quest is locked: the tick is kept and counts once the quest unlocks; it needs " + press.missingRequirements();
        return Json.put(press.after(true), "note", note);
    }

    /**
     * Clicks one item of a choice reward: {@code reward} is the reward's place in the quest's rewards, {@code choice}
     * the item's place in that reward's list, both from 0.
     */
    public JsonObject choose(Bot bot, String id, int reward, int choice) {
        Map.Entry<UUID, IQuest> e = Quests.find(id);
        RewardChoice r = choiceReward(e.getValue(), reward);
        if (choice < 0 || choice >= r.choices.size()) {
            throw RpcException.badRequest(
                "reward " + reward + " has " + r.choices.size() + " item(s) to choose from, numbered from 0; there is no " + choice);
        }
        Press press = new Press(bot, e);
        NBTTagCompound m = NBTConverter.UuidValueType.QUEST.writeId(e.getKey());
        m.setInteger(
            "rewardID",
            rewards(press.q).get(reward)
                .getID());
        m.setInteger("selection", choice);
        send(bot, CHOICE, m);
        int now = r.getSelecton(press.who);
        JsonObject item = now >= 0 && now < r.choices.size() ? stack(r.choices.get(now)) : null;
        return Json.put(
            press.after(false),
            "chosen", Json.of("reward", reward, "choice", now, "item", item),
            "note",
            "the server keeps a choice in memory only, not in the save: if it restarts before the reward is claimed, the choice has to be made again");
    }

    /** The quest screen's Claim button. */
    public JsonObject claim(Bot bot, String id) {
        Map.Entry<UUID, IQuest> found = Quests.find(id);
        QuestPartyRewards.reconcileQuestForPlayer(found.getKey(), found.getValue(), QuestingAPI.getQuestingUUID(bot.player()));
        Press press = new Press(bot, found);
        if (rewards(press.q).isEmpty() || !press.q.canClaim(press.p)) {
            return Json.put(press.notPressed("Claim", press.whyNoClaim()), "choices", Json.some(press.unchosen()));
        }
        press.action(CLAIM);
        if (!alu.aiplayer.asm.RewardQuotaTransformer.questHookInstalled()) {
            QuestPartyRewards.onQuestClaimed(press.q, press.p);
        }
        JsonObject o = press.after(false);
        JsonArray also = new JsonArray();
        for (Map.Entry<UUID, IQuest> other : QuestDatabase.INSTANCE.entrySet()) {
            UUID key = other.getKey();
            if (key.equals(press.entry.getKey()) || press.completed.contains(key)
                || !other.getValue()
                    .isComplete(press.who))
                continue;
            also.add(Json.of("id", Quests.shortId(key), "name", Quests.name(key, other.getValue())));
        }
        return Json.put(o, "alsoComplete", Json.some(also));
    }

    // ---- quest book parties -------------------------------------------------------------------------------------

    private static String partyName(IParty party) {
        String raw = party.getProperties().getProperty(NativeProps.NAME);
        return raw == null ? "" : raw.replaceAll("\u00a7.", "").trim();
    }

    /** Current BetterQuesting party membership and pending party invites for {@code who}. */
    public JsonObject partyStatus(UUID who) {
        JsonObject out = J.obj("present", true);
        DBEntry<IParty> cur = PartyManager.INSTANCE.getParty(who);
        if (cur != null) {
            JsonObject p = Quests.party(who);
            if (p != null) {
                p.addProperty("id", cur.getID());
                EnumPartyStatus role = cur.getValue().getStatus(who);
                if (role != null) p.addProperty("role", role.name().toLowerCase());
                out.add("team", p);
            }
        }
        JsonArray invites = new JsonArray();
        long now = System.currentTimeMillis();
        for (Map.Entry<Integer, Long> inv : PartyInvitations.INSTANCE.getPartyInvites(who)) {
            if (inv.getValue() <= now) continue;
            IParty party = PartyManager.INSTANCE.getValue(inv.getKey());
            if (party == null) continue;
            JsonArray members = new JsonArray();
            for (UUID m : party.getMembers()) {
                String n = NameCache.INSTANCE.getName(m);
                members.add(J.prim(n != null ? n : m.toString()));
            }
            invites.add(J.obj("id", inv.getKey(), "name", partyName(party), "members", members));
        }
        out.add("invites", invites);
        return out;
    }

    /** Whether {@code who} is in a non-solo BetterQuesting party and may invite members to it. */
    public boolean canInviteToParty(UUID who) {
        DBEntry<IParty> party = PartyManager.INSTANCE.getParty(who);
        if (party == null) return false;
        EnumPartyStatus st = party.getValue().getStatus(who);
        return st == EnumPartyStatus.OWNER || st == EnumPartyStatus.ADMIN;
    }

    /**
     * Sends a BetterQuesting party invite from {@code inviter} to {@code targetName} through BetterQuesting's own
     * server packet handler (enforcing normal party permissions). Returns a descriptive outcome string.
     */
    public String inviteToParty(EntityPlayerMP inviter, UUID targetUuid, String targetName) {
        UUID inviterId = QuestingAPI.getQuestingUUID(inviter);
        DBEntry<IParty> party = PartyManager.INSTANCE.getParty(inviterId);
        if (party == null) return "you are not in a quest party (create one in the Quest Book Party screen)";
        String name = partyName(party.getValue());
        if (targetUuid != null && party.getValue().getStatus(targetUuid) != null) {
            return "already in quest party \"" + name + "\"";
        }
        Consumer<Tuple2<NBTTagCompound, EntityPlayerMP>> handler = PacketTypeRegistry.INSTANCE
            .getServerHandler(new ResourceLocation(PARTY_ACTION));
        if (handler == null) return "quest party invite handler unavailable";
        NBTTagCompound payload = new NBTTagCompound();
        payload.setInteger("action", PARTY_INVITE);
        payload.setInteger("partyID", party.getID());
        payload.setString("username", targetName);
        payload.setLong("expiry", PARTY_INVITE_MS);
        handler.accept(new Tuple2<>(payload, inviter));
        if (targetUuid != null) {
            boolean posted = PartyInvitations.INSTANCE.getPartyInvites(targetUuid)
                .stream()
                .anyMatch(e -> e.getKey() == party.getID() && e.getValue() > System.currentTimeMillis());
            if (!posted && party.getValue().getStatus(targetUuid) == null) {
                return "no permission to invite to quest party \"" + name + "\" (only the party owner can invite)";
            }
        }
        return "invited to quest party \"" + name + "\"";
    }

    /**
     * Accepts a pending BetterQuesting party invite for {@code bot} via {@code betterquesting:party_action}, leaving a
     * 1-member solo party first if needed. Null when there is no pending invite.
     */
    public String acceptPartyInvite(Bot bot, String wanted) {
        EntityPlayerMP p = bot.player();
        UUID who = QuestingAPI.getQuestingUUID(p);
        long now = System.currentTimeMillis();
        String filter = wanted == null ? "" : wanted.trim().toLowerCase();
        Integer chosenId = null;
        String chosenName = null;
        for (Map.Entry<Integer, Long> inv : PartyInvitations.INSTANCE.getPartyInvites(who)) {
            if (inv.getValue() <= now) continue;
            IParty party = PartyManager.INSTANCE.getValue(inv.getKey());
            if (party == null) continue;
            String pName = partyName(party);
            if (!filter.isEmpty()) {
                boolean match = pName.toLowerCase().contains(filter) || String.valueOf(inv.getKey()).equals(filter);
                if (!match) {
                    for (UUID m : party.getMembers()) {
                        String n = NameCache.INSTANCE.getName(m);
                        if (n != null && n.toLowerCase().contains(filter)) { match = true; break; }
                    }
                }
                if (!match) continue;
            }
            chosenId = inv.getKey();
            chosenName = pName;
            break;
        }
        if (chosenId == null) return null;
        DBEntry<IParty> cur = PartyManager.INSTANCE.getParty(who);
        if (cur != null) {
            if (cur.getID() == chosenId) return "already in quest party \"" + chosenName + "\"";
            if (cur.getValue().getMembers().size() > 1) {
                return "could not join quest party \"" + chosenName + "\": already in multi-member party \"" + partyName(cur.getValue()) + "\"";
            }
            NBTTagCompound leave = new NBTTagCompound();
            leave.setInteger("action", PARTY_KICK);
            leave.setInteger("partyID", cur.getID());
            leave.setString("username", p.getCommandSenderName());
            send(bot, PARTY_ACTION, leave);
        }
        NBTTagCompound accept = new NBTTagCompound();
        accept.setInteger("action", PARTY_ACCEPT);
        accept.setInteger("partyID", chosenId);
        send(bot, PARTY_ACTION, accept);
        DBEntry<IParty> after = PartyManager.INSTANCE.getParty(who);
        return after != null && after.getID() == chosenId
            ? "joined quest party \"" + chosenName + "\""
            : "failed to accept invite to quest party \"" + chosenName + "\"";
    }

    private static List<DBEntry<ITask>> tasks(IQuest q) {
        return q.getTasks()
            .getEntries();
    }

    private static List<DBEntry<IReward>> rewards(IQuest q) {
        return q.getRewards()
            .getEntries();
    }

    // ---- one press ----------------------------------------------------------------------------------------------

    /** A press of one of a quest's buttons, with what could be seen of the bot and the quest before it. */
    private static final class Press {

        final Bot bot;
        final Map.Entry<UUID, IQuest> entry;
        final IQuest q;
        final EntityPlayerMP p;
        final UUID who;

        final String state;
        final List<Boolean> complete = new ArrayList<>();
        final List<JsonElement> progress = new ArrayList<>();
        final Map<String, Integer> carried;
        final int level, points;
        final Set<UUID> completed = new HashSet<>();
        final Set<Integer> itemsAround;
        final long heard;

        /** Like the screens, the book is for a bot that is online and doing nothing else. */
        Press(Bot bot, Map.Entry<UUID, IQuest> entry) {
            if (!bot.tasks.idle()) throw new RpcException("busy", "a task is running; the quest book is for when the bot is idle");
            this.bot = bot;
            this.entry = entry;
            q = entry.getValue();
            p = bot.player();
            who = QuestingAPI.getQuestingUUID(p);
            state = Quests.state(q, who);
            for (DBEntry<ITask> t : tasks(q)) {
                complete.add(
                    t.getValue()
                        .isComplete(who));
                progress.add(Quests.progress(t.getValue(), who));
            }
            carried = carried(p);
            level = p.experienceLevel;
            points = p.experienceTotal;
            for (Map.Entry<UUID, IQuest> each : QuestDatabase.INSTANCE.entrySet()) {
                if (each.getValue()
                    .isComplete(who)) completed.add(each.getKey());
            }
            itemsAround = itemsAround(p).keySet();
            heard = bot.heardMark();
        }

        /** Sends the message behind Detect/Submit and Claim. */
        void action(int code) {
            NBTTagCompound m = new NBTTagCompound();
            m.setInteger("action", code);
            m.setTag("questIDs", NBTConverter.UuidValueType.QUEST.writeIds(Collections.singletonList(entry.getKey())));
            send(bot, QUEST_ACTION, m);
        }

        JsonObject quest() {
            return Json.of(
                "id", Quests.shortId(entry.getKey()),
                "name", Quests.name(entry.getKey(), q),
                "state", Quests.state(q, who));
        }

        JsonObject notPressed(String button, String why) {
            return Json.of("pressed", false, "button", button, "why", why, "quest", quest(), "party", Quests.party(who));
        }

        JsonObject after(boolean tasks) {
            EntityPlayerMP p = bot.player();
            JsonObject o = Json.of("pressed", true, "quest", Json.put(quest(), "was", Quests.state(q, who).equals(state) ? null : state));
            if (tasks) {
                o.add("tasks", tasksNow());
                // BetterQuesting marks the quest complete at its next check of the player (every 3 s), for an unlocked one.
                boolean waiting = !q.isComplete(who) && q.isUnlocked(who) && Quests.tasksSatisfied(q, who);
                Json.put(o, "tasksDone", Json.flag(waiting));
            }
            Map<String, Integer> now = carried(p);
            JsonArray dropped = new JsonArray();
            itemsAround(p).forEach((id, stack) -> {
                if (!itemsAround.contains(id)) dropped.add(Names.describe(stack));
            });
            boolean learned = p.experienceLevel != level || p.experienceTotal != points;
            return Json.put(
                o,
                "lost", Json.some(Carried.more(carried, now)),
                "gained", Json.some(Carried.more(now, carried)),
                "dropped", Json.some(dropped),
                "xp", !learned ? null
                    : Json.of("levelWas", level, "level", p.experienceLevel, "pointsWas", points, "points", p.experienceTotal),
                "said", Json.some(Json.strings(bot.heardSince(heard))),
                "party", Quests.party(who),
                "freeSlots", Inventories.freeSlots(p));
        }

        private JsonArray tasksNow() {
            JsonArray list = new JsonArray();
            List<DBEntry<ITask>> entries = tasks(q);
            for (int i = 0; i < entries.size(); i++) {
                ITask t = entries.get(i)
                    .getValue();
                boolean done = t.isComplete(who), known = i < complete.size();
                JsonElement now = Quests.progress(t, who), was = known ? progress.get(i) : null;
                list.add(
                    Json.of(
                        "task", i,
                        "type", Quests.kind(t.getUnlocalisedName()),
                        "complete", done,
                        "was", known && complete.get(i) != done ? complete.get(i) : null,
                        "optional", Json.flag(t.ignored(who)),
                        "progress", now,
                        "progressWas", now == null || now.equals(was) ? null : was));
            }
            return list;
        }

        /** Why Detect/Submit is greyed out: what BetterQuesting's canSubmit looks at. */
        String whyNoSubmit() {
            NBTTagCompound entry = q.getCompletionInfo(who);
            boolean repeatable = q.getProperty(NativeProps.REPEAT_TIME) >= 0;
            if (entry != null && entry.getBoolean("claimed")) {
                return "the quest is complete and its reward has been claimed" + (repeatable ? "; it can be done again once it resets" : "");
            }
            if (repeatable) return "all its tasks are done; the reward is waiting to be claimed";
            return rewards(q).isEmpty() ? "the quest is complete" : "the quest is complete; its reward is waiting to be claimed";
        }

        /** Why Claim is greyed out: what BetterQuesting's canClaim looks at, in its order. */
        String whyNoClaim() {
            if (rewards(q).isEmpty()) return "the quest has no rewards";
            if (q.getCompletionInfo(who) == null) {
                if (q.isUnlocked(who) && Quests.tasksSatisfied(q, who)) {
                    return "the quest is not complete yet: its tasks are all done, and the quest book marks it complete at its next check of the player (every 3 s)";
                }
                return "the quest is not complete (" + state + ")" + ("locked".equals(state) ? "; it needs " + missingRequirements() : "");
            }
            if (q.hasClaimed(who)) return "the reward has already been claimed";
            if (q.canSubmit(p)) return "the quest is being done again (it repeats) and its tasks are not all done yet";
            Map.Entry<UUID, IQuest> self = new AbstractMap.SimpleImmutableEntry<>(QuestDatabase.INSTANCE.lookupKey(q), q);
            for (DBEntry<IReward> each : rewards(q)) {
                IReward r = each.getValue();
                if (r.canClaim(p, self)) continue;
                if (r instanceof RewardChoice c && c.getSelecton(who) < 0) {
                    return "a reward is one to pick from and nothing is picked yet (choices lists it): pick one first; a pick is kept in the server's memory only, so a restart forgets it";
                }
                return "its " + Quests.kind(r.getUnlocalisedName()) + " reward says it cannot be claimed now";
            }
            return "the quest book does not let it be claimed now";
        }

        /** The choice rewards with nothing chosen: [{reward, items:[...]}]. */
        JsonArray unchosen() {
            JsonArray out = new JsonArray();
            List<DBEntry<IReward>> rewards = rewards(q);
            for (int i = 0; i < rewards.size(); i++) {
                if (!(rewards.get(i)
                    .getValue() instanceof RewardChoice c) || c.getSelecton(who) >= 0) continue;
                JsonArray items = new JsonArray();
                for (BigItemStack s : c.choices) items.add(stack(s));
                out.add(Json.of("reward", i, "items", items));
            }
            return out;
        }

        String missingRequirements() {
            List<String> missing = new ArrayList<>();
            for (UUID req : q.getRequirements()) {
                IQuest r = QuestDatabase.INSTANCE.get(req);
                if (r != null && r.isComplete(who)) continue;
                missing.add(Quests.shortId(req) + (r == null ? "" : " \"" + Quests.name(req, r) + "\""));
            }
            return (missing.isEmpty() ? "its requirements (none missing?)" : String.join(", ", missing)) + " (requirement logic "
                + q.getProperty(NativeProps.LOGIC_QUEST) + ")";
        }
    }

    private static RewardChoice choiceReward(IQuest q, int reward) {
        List<DBEntry<IReward>> rewards = rewards(q);
        if (reward < 0 || reward >= rewards.size()) {
            throw RpcException.badRequest("the quest has " + rewards.size() + " reward(s), numbered from 0; there is no reward " + reward);
        }
        IReward r = rewards.get(reward)
            .getValue();
        if (!(r instanceof RewardChoice choice)) {
            throw RpcException.badRequest("reward " + reward + " is a " + Quests.kind(r.getUnlocalisedName()) + " reward, not a choice");
        }
        return choice;
    }

    private static JsonObject stack(BigItemStack s) {
        return Json.put(Names.describe(s.getBaseStack()), "count", s.stackSize);
    }

    /** Sends one of the mod's messages as its client does: ID set, compressed and cut by PacketAssembly. */
    private static void send(Bot bot, String handler, NBTTagCompound payload) {
        payload.setString("ID", handler);
        for (NBTTagCompound part : PacketAssembly.INSTANCE.splitPacket(payload)) {
            ModClients.send(bot.conn(), BetterQuesting.instance.network, new PacketQuesting(part));
        }
    }

    /** Everything in the player's inventory, armor included (a submission looks there too), by kind. */
    private static Map<String, Integer> carried(EntityPlayerMP p) {
        return Carried.count(
            IntStream.range(0, p.inventory.getSizeInventory())
                .mapToObj(p.inventory::getStackInSlot)
                .collect(Collectors.toList()),
            Names::meta);
    }

    /** Items lying within a few blocks of the player: a reward that does not fit is dropped at its feet. */
    private static Map<Integer, ItemStack> itemsAround(EntityPlayerMP p) {
        Map<Integer, ItemStack> out = new LinkedHashMap<>();
        for (Object each : p.worldObj.getEntitiesWithinAABB(EntityItem.class, p.boundingBox.expand(4, 4, 4))) {
            EntityItem it = (EntityItem) each;
            if (it.isDead || it.getEntityItem() == null) continue;
            out.put(it.getEntityId(), it.getEntityItem());
        }
        return out;
    }
}
