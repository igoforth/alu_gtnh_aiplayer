package alu.aiplayer.bot;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraftforge.common.IExtendedEntityProperties;
import net.minecraftforge.common.MinecraftForge;

import cpw.mods.fml.common.Loader;
import cpw.mods.fml.common.eventhandler.SubscribeEvent;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.world.Quests;

import betterquesting.api.api.QuestingAPI;
import betterquesting.api.enums.EnumPartyStatus;
import betterquesting.api.events.QuestEvent;
import betterquesting.api.properties.NativeProps;
import betterquesting.api.questing.IQuest;
import betterquesting.api.questing.party.IParty;
import betterquesting.api.questing.rewards.IReward;
import betterquesting.api2.cache.QuestCache;
import betterquesting.api2.storage.DBEntry;
import betterquesting.questing.QuestDatabase;
import betterquesting.questing.party.PartyManager;

/**
 * Keeps BetterQuesting party quest rewards capped to the party's human members (or 1 share in an all-bot party) when
 * {@code syncQuestRewards} is false, while still allowing bots to claim on a human member's behalf.
 * <p>
 * Outer methods check whether BetterQuesting is loaded before touching {@link Impl}, so the mod runs unchanged when
 * BetterQuesting is absent.
 */
public final class QuestPartyRewards {

    private static Object listener;

    private QuestPartyRewards() {}

    private static boolean bqLoaded() {
        try {
            return Loader.isModLoaded("betterquesting");
        } catch (Throwable t) {
            return false;
        }
    }

    public static void register() {
        if (!bqLoaded() || listener != null) return;
        try {
            Object l = Impl.newListener();
            MinecraftForge.EVENT_BUS.register(l);
            listener = l;
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Could not register BetterQuesting party reward listener", t);
        }
    }

    public static void unregister() {
        if (listener == null) return;
        try {
            MinecraftForge.EVENT_BUS.unregister(listener);
        } catch (Throwable ignored) {}
        listener = null;
    }

    /** Hook invoked from {@code QuestInstance.claimReward(EntityPlayer, boolean)} right before it returns. */
    public static void onQuestClaimed(Object questObj, Object playerObj) {
        if (AiPlayerMod.bots() == null || !bqLoaded()) return;
        try {
            Impl.onClaimed(questObj, playerObj);
        } catch (Throwable t) {
            AiPlayerMod.LOG.debug("Quest party claim sync failed", t);
        }
    }

    /** Periodic sweep for existing saves and BetterQuesting's background {@code PartyManager.SyncPartyQuests} thread. */
    public static void reconcileAll(BotManager bots) {
        if (bots == null || bots.all().isEmpty() || !bqLoaded()) return;
        try {
            Impl.reconcileAll(bots);
        } catch (Throwable t) {
            AiPlayerMod.LOG.debug("Quest party periodic sync failed", t);
        }
    }

    /** Reconciles any party containing {@code player} before reporting quest progress or search results. */
    public static void reconcileForPlayer(UUID player) {
        if (player == null) return;
        BotManager bots = AiPlayerMod.bots();
        if (bots == null || bots.all().isEmpty() || !bqLoaded()) return;
        try {
            Impl.reconcilePartyOf(player, bots);
        } catch (Throwable t) {
            AiPlayerMod.LOG.debug("Quest party player sync failed", t);
        }
    }

    /** Reconciles a single quest for {@code player}'s party before reading or pressing its buttons. */
    public static void reconcileQuestForPlayer(UUID questId, Object questObj, UUID player) {
        if (player == null || questObj == null) return;
        BotManager bots = AiPlayerMod.bots();
        if (bots == null || bots.all().isEmpty() || !bqLoaded()) return;
        try {
            Impl.reconcileOne(questId, questObj, player, bots);
        } catch (Throwable t) {
            AiPlayerMod.LOG.debug("Quest single-entry party sync failed", t);
        }
    }

    private static final class Impl {

        static Object newListener() {
            return new EventListener();
        }

        public static final class EventListener {

            @SubscribeEvent
            public void onQuestEvent(QuestEvent event) {
                if (event == null || event.getType() != QuestEvent.Type.COMPLETED) return;
                BotManager bots = AiPlayerMod.bots();
                if (bots == null || bots.all().isEmpty()) return;
                UUID who = event.getPlayerID();
                if (who == null || drethic.questbook.config.QBConfig.syncQuestRewards) return;
                PartySplit split = splitParty(who, bots);
                if (split == null) return;
                long now = System.currentTimeMillis();
                for (UUID qId : event.getQuestIDs()) {
                    IQuest q = QuestDatabase.INSTANCE.get(qId);
                    if (q != null) reconcileQuest(qId, q, split, now);
                }
            }
        }

        private static final class PartySplit {

            final List<UUID> humans;
            final List<UUID> bots;

            PartySplit(List<UUID> humans, List<UUID> bots) {
                this.humans = humans;
                this.bots = bots;
            }
        }

        private static int roleRank(EnumPartyStatus status) {
            if (status == EnumPartyStatus.OWNER) return 0;
            if (status == EnumPartyStatus.ADMIN) return 1;
            return 2;
        }

        private static PartySplit splitParty(IParty party, BotManager bots) {
            if (party == null) return null;
            List<UUID> members = party.getMembers();
            if (members == null || members.size() <= 1) return null;
            List<UUID> humans = new ArrayList<>();
            List<UUID> partyBots = new ArrayList<>();
            for (UUID m : members) {
                if (m == null) continue;
                if (bots.isBotUuid(m)) partyBots.add(m);
                else humans.add(m);
            }
            if (partyBots.isEmpty()) return null;
            humans.sort((a, b) -> Integer.compare(roleRank(party.getStatus(a)), roleRank(party.getStatus(b))));
            return new PartySplit(humans, partyBots);
        }

        private static PartySplit splitParty(UUID member, BotManager bots) {
            DBEntry<IParty> entry = PartyManager.INSTANCE.getParty(member);
            return entry == null ? null : splitParty(entry.getValue(), bots);
        }

        /**
         * True when claiming this quest dispenses material rewards (items, choices, XP, currency, etc.) that should not
         * be multiplied by bots. Silent auto-claim quests that run only per-player commands or quest completions keep
         * their per-player execution.
         */
        private static boolean sharesPool(IQuest q) {
            List<DBEntry<IReward>> rewards = q.getRewards().getEntries();
            if (rewards.isEmpty()) return false;
            if (!Boolean.TRUE.equals(q.getProperty(NativeProps.AUTO_CLAIM))) return true;
            for (DBEntry<IReward> entry : rewards) {
                IReward r = entry.getValue();
                if (r == null) continue;
                String kind = Quests.kind(r.getUnlocalisedName());
                if (!"command".equals(kind) && !"questcompletion".equals(kind) && !"scoreboard".equals(kind)) {
                    return true;
                }
            }
            return false;
        }

        private static boolean isMaterialAutoClaim(IQuest q) {
            return Boolean.TRUE.equals(q.getProperty(NativeProps.AUTO_CLAIM)) && sharesPool(q);
        }

        private static boolean isUnclaimedComplete(IQuest q, UUID u) {
            return q.isComplete(u) && !q.hasClaimed(u) && !Quests.again(q, u);
        }

        static void onClaimed(Object questObj, Object playerObj) {
            if (!(questObj instanceof IQuest q) || !(playerObj instanceof EntityPlayer player)) return;
            if (player.worldObj != null && player.worldObj.isRemote) return;
            if (drethic.questbook.config.QBConfig.syncQuestRewards) return;
            BotManager bots = AiPlayerMod.bots();
            if (bots == null || !sharesPool(q)) return;
            UUID claimer = QuestingAPI.getQuestingUUID(player);
            PartySplit split = splitParty(claimer, bots);
            if (split == null) return;
            Set<UUID> mark = PartyRewardPool.afterClaim(
                claimer,
                split.humans,
                split.bots,
                q::hasClaimed,
                u -> isUnclaimedComplete(q, u),
                isMaterialAutoClaim(q));
            if (mark.isEmpty()) return;
            UUID questId = QuestDatabase.INSTANCE.lookupKey(q);
            long now = System.currentTimeMillis();
            for (UUID target : mark) markClaimed(questId, q, target, now);
        }

        static void reconcileOne(UUID questId, Object questObj, UUID player, BotManager bots) {
            if (!(questObj instanceof IQuest q)) return;
            if (drethic.questbook.config.QBConfig.syncQuestRewards || !sharesPool(q)) return;
            PartySplit split = splitParty(player, bots);
            if (split == null) return;
            reconcileQuest(questId, q, split, System.currentTimeMillis());
        }

        static void reconcilePartyOf(UUID player, BotManager bots) {
            if (drethic.questbook.config.QBConfig.syncQuestRewards) return;
            PartySplit split = splitParty(player, bots);
            if (split == null) return;
            reconcileParty(split);
        }

        static void reconcileAll(BotManager bots) {
            if (drethic.questbook.config.QBConfig.syncQuestRewards) return;
            Set<Integer> seenParties = new HashSet<>();
            List<PartySplit> splits = new ArrayList<>();
            for (Bot bot : bots.all()) {
                DBEntry<IParty> entry = PartyManager.INSTANCE.getParty(bot.uuid);
                if (entry == null || !seenParties.add(entry.getID())) continue;
                PartySplit split = splitParty(entry.getValue(), bots);
                if (split != null) splits.add(split);
            }
            for (PartySplit split : splits) reconcileParty(split);
        }

        private static void reconcileParty(PartySplit split) {
            long now = System.currentTimeMillis();
            for (Map.Entry<UUID, IQuest> e : new ArrayList<>(QuestDatabase.INSTANCE.entrySet())) {
                IQuest q = e.getValue();
                if (q == null || q.getRewards().size() == 0) continue;
                // Fast check: skip unless at least one bot in the party has completed and not yet claimed this quest.
                boolean anyBotUnclaimed = false;
                for (UUID b : split.bots) {
                    if (!q.hasClaimed(b) && q.isComplete(b)) {
                        anyBotUnclaimed = true;
                        break;
                    }
                }
                if (!anyBotUnclaimed || !sharesPool(q)) continue;
                reconcileQuest(e.getKey(), q, split, now);
            }
        }

        private static void reconcileQuest(UUID questId, IQuest q, PartySplit split, long now) {
            Set<UUID> mark = PartyRewardPool.reconcile(
                split.humans,
                split.bots,
                q::hasClaimed,
                u -> isUnclaimedComplete(q, u),
                isMaterialAutoClaim(q));
            for (UUID target : mark) markClaimed(questId, q, target, now);
        }

        private static void markClaimed(UUID questId, IQuest q, UUID member, long now) {
            q.setClaimed(member, now);
            if (questId == null) return;
            EntityPlayerMP online = QuestingAPI.getPlayer(member);
            if (online == null) return;
            IExtendedEntityProperties prop = online.getExtendedProperties(QuestCache.LOC_QUEST_CACHE.toString());
            if (prop instanceof QuestCache qc) {
                qc.markQuestDirty(questId);
            }
        }
    }
}
