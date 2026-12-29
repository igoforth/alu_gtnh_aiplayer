package alu.aiplayer.bot;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.Label;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

import alu.aiplayer.asm.RewardQuotaTransformer;

class RewardQuotasTest {

    @Test
    void soloHumanPartyAllowsAtMostOneQuestRewardAcrossHumanAndBots() {
        UUID human = UUID.randomUUID();
        UUID alpha = UUID.randomUUID();
        UUID beta = UUID.randomUUID();
        List<UUID> humans = Collections.singletonList(human);
        List<UUID> bots = Arrays.asList(alpha, beta);

        // Case A: human claims in their GUI -> both bots are marked claimed immediately.
        Set<UUID> claimedByHuman = new HashSet<>(Collections.singletonList(human));
        Set<UUID> markAfterHuman = PartyRewardPool.afterClaim(
            human,
            humans,
            bots,
            claimedByHuman::contains,
            u -> !claimedByHuman.contains(u),
            false);
        assertEquals(new HashSet<>(Arrays.asList(alpha, beta)), markAfterHuman);

        // Case B: Alpha claims via quest_book -> human's share is consumed AND Beta is marked claimed.
        Set<UUID> claimedByBot = new HashSet<>(Collections.singletonList(alpha));
        Set<UUID> markAfterBot = PartyRewardPool.afterClaim(
            alpha,
            humans,
            bots,
            claimedByBot::contains,
            u -> !claimedByBot.contains(u),
            false);
        assertEquals(new HashSet<>(Arrays.asList(human, beta)), markAfterBot);
    }

    @Test
    void multiHumanPartyCapsTotalClaimsToHumanCountInEveryOrder() {
        UUID owner = UUID.randomUUID();
        UUID teammate = UUID.randomUUID();
        UUID alpha = UUID.randomUUID();
        UUID beta = UUID.randomUUID();
        List<UUID> humans = Arrays.asList(owner, teammate);
        List<UUID> bots = Arrays.asList(alpha, beta);

        Set<UUID> claimed = new HashSet<>();

        // 1st claim by Alpha: consumes owner's share first; teammate and Beta remain able to claim the 2nd share.
        claimed.add(alpha);
        Set<UUID> first = PartyRewardPool.afterClaim(
            alpha,
            humans,
            bots,
            claimed::contains,
            u -> !claimed.contains(u),
            false);
        assertEquals(Collections.singleton(owner), first);
        claimed.addAll(first);

        // Reconcile after 1st claim leaves Beta unclaimed because teammate still has 1 unclaimed share.
        assertEquals(
            Collections.emptySet(),
            PartyRewardPool.reconcile(humans, bots, claimed::contains, u -> !claimed.contains(u), false));

        // 2nd claim by teammate: all human shares are now claimed, so Beta is marked claimed immediately.
        claimed.add(teammate);
        Set<UUID> second = PartyRewardPool.afterClaim(
            teammate,
            humans,
            bots,
            claimed::contains,
            u -> !claimed.contains(u),
            false);
        assertEquals(Collections.singleton(beta), second);
    }

    @Test
    void materialAutoClaimAndRepeatableResetAndAllBotPartiesBehaveSafely() {
        UUID human = UUID.randomUUID();
        UUID alpha = UUID.randomUUID();
        UUID beta = UUID.randomUUID();

        // Material auto-claim in a human party marks bots claimed immediately without consuming the human's auto-claim.
        assertEquals(
            new HashSet<>(Arrays.asList(alpha, beta)),
            PartyRewardPool.reconcile(
                Collections.singletonList(human),
                Arrays.asList(alpha, beta),
                u -> false,
                u -> true,
                true));

        // Repeatable quest waiting on task reset (isUnclaimedComplete == false) is left untouched so it stays submittable.
        assertEquals(
            Collections.emptySet(),
            PartyRewardPool.reconcile(
                Collections.singletonList(human),
                Arrays.asList(alpha, beta),
                u -> u.equals(human),
                u -> false,
                false));

        // All-bot party gets 1 share across the squad (never 0).
        assertEquals(0, PartyRewardPool.rewardShares(0, 0, false));
        assertEquals(1, PartyRewardPool.rewardShares(0, 7, false));
        assertEquals(1, PartyRewardPool.rewardShares(1, 6, false));
        assertEquals(2, PartyRewardPool.rewardShares(2, 5, false));
        assertEquals(1, PartyRewardPool.rewardShares(2, 5, true));
        assertEquals(
            Collections.emptySet(),
            PartyRewardPool.reconcile(
                Collections.emptyList(),
                Arrays.asList(alpha, beta),
                u -> false,
                u -> true,
                false));
        assertEquals(
            Collections.singleton(beta),
            PartyRewardPool.afterClaim(
                alpha,
                Collections.emptyList(),
                Arrays.asList(alpha, beta),
                u -> u.equals(alpha),
                u -> !u.equals(alpha),
                false));
    }

    @Test
    void vendingCooldownQuotaCountsOnlyOnlineHumansWithSoloFloorWhenOnlyBotsOnline() {
        assertEquals(0, VendingQuota.cap(0, 0, 0));
        assertEquals(1, VendingQuota.cap(1, 1, 1));
        // 1 human + 1..6 bots online -> 1
        assertEquals(1, VendingQuota.cap(2, 2, 1));
        assertEquals(1, VendingQuota.cap(7, 7, 1));
        // Owner offline + 3 bots online -> 1 (can still use solo quota, never 3)
        assertEquals(1, VendingQuota.cap(3, 3, 0));
        // 2 humans + 4 bots online -> 2
        assertEquals(2, VendingQuota.cap(6, 6, 2));
        // VMConfig.team.maxTradeLimit = 2 respected when 3 humans + 2 bots are online
        assertEquals(2, VendingQuota.cap(2, 5, 3));
    }

    @Test
    void bytecodeTransformerProducesValidStackFramesAndInvokesBothHooks() throws Exception {
        RewardQuotaTransformer transformer = new RewardQuotaTransformer();

        byte[] rawTrade = buildSyntheticTradeManager();
        byte[] patchedTrade = transformer.transform(
            "com.cubefury.vendingmachine.trade.TradeManager",
            "com.cubefury.vendingmachine.trade.TradeManager",
            rawTrade);
        assertTrue(RewardQuotaTransformer.vendingHookInstalled());

        byte[] rawQuest = buildSyntheticQuestInstance();
        byte[] patchedQuest = transformer.transform(
            "betterquesting.questing.QuestInstance",
            "betterquesting.questing.QuestInstance",
            rawQuest);
        assertTrue(RewardQuotaTransformer.questHookInstalled());

        ClassLoader loader = new ClassLoader(getClass().getClassLoader()) {

            @Override
            protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
                if ("com.cubefury.vendingmachine.trade.TradeManager".equals(name)
                    || "betterquesting.questing.QuestInstance".equals(name)) {
                    Class<?> existing = findLoadedClass(name);
                    if (existing == null) {
                        byte[] bytes = name.endsWith("TradeManager") ? patchedTrade : patchedQuest;
                        existing = defineClass(name, bytes, 0, bytes.length);
                    }
                    if (resolve) resolveClass(existing);
                    return existing;
                }
                return super.loadClass(name, resolve);
            }
        };

        // Loading and invoking both transformed classes runs HotSpot's strict StackMapTable verifier.
        Class<?> tmClass = loader.loadClass("com.cubefury.vendingmachine.trade.TradeManager");
        Object tm = tmClass.getDeclaredConstructor().newInstance();
        Method getMax = tmClass.getMethod("getMaxTradesInCooldown", UUID.class);
        assertEquals(0, getMax.invoke(tm, new Object[] { null }));
        // With AiPlayerMod.bots() == null outside a running server, VendingQuota passes rawMax (4) through cleanly.
        assertEquals(4, getMax.invoke(tm, UUID.randomUUID()));

        Class<?> qiClass = loader.loadClass("betterquesting.questing.QuestInstance");
        Object qi = qiClass.getDeclaredConstructor().newInstance();
        Method claim = qiClass.getMethod("claimReward", Object.class, boolean.class);
        claim.invoke(qi, "dummyPlayer", false);
    }

    /** Matches TradeManager.getMaxTradesInCooldown's branching + StackMapTable frame right on IRETURN. */
    private static byte[] buildSyntheticTradeManager() {
        ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_FRAMES);
        cw.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, "com/cubefury/vendingmachine/trade/TradeManager", null, "java/lang/Object", null);

        MethodVisitor init = cw.visitMethod(Opcodes.ACC_PUBLIC, "<init>", "()V", null, null);
        init.visitCode();
        init.visitVarInsn(Opcodes.ALOAD, 0);
        init.visitMethodInsn(Opcodes.INVOKESPECIAL, "java/lang/Object", "<init>", "()V", false);
        init.visitInsn(Opcodes.RETURN);
        init.visitMaxs(0, 0);
        init.visitEnd();

        MethodVisitor mv = cw.visitMethod(Opcodes.ACC_PUBLIC, "getMaxTradesInCooldown", "(Ljava/util/UUID;)I", null, null);
        mv.visitCode();
        Label nonNull = new Label();
        mv.visitVarInsn(Opcodes.ALOAD, 1);
        mv.visitJumpInsn(Opcodes.IFNONNULL, nonNull);
        mv.visitInsn(Opcodes.ICONST_0);
        mv.visitInsn(Opcodes.IRETURN);
        mv.visitLabel(nonNull);
        Label branchB = new Label();
        Label directReturn = new Label();
        mv.visitVarInsn(Opcodes.ALOAD, 1);
        mv.visitMethodInsn(Opcodes.INVOKEVIRTUAL, "java/util/UUID", "hashCode", "()I", false);
        mv.visitJumpInsn(Opcodes.IFEQ, branchB);
        mv.visitInsn(Opcodes.ICONST_4);
        mv.visitJumpInsn(Opcodes.GOTO, directReturn);
        mv.visitLabel(branchB);
        mv.visitInsn(Opcodes.ICONST_4);
        mv.visitLabel(directReturn);
        mv.visitInsn(Opcodes.IRETURN);
        mv.visitMaxs(0, 0);
        mv.visitEnd();

        cw.visitEnd();
        return cw.toByteArray();
    }

    private static byte[] buildSyntheticQuestInstance() {
        ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_FRAMES);
        cw.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, "betterquesting/questing/QuestInstance", null, "java/lang/Object", null);

        MethodVisitor init = cw.visitMethod(Opcodes.ACC_PUBLIC, "<init>", "()V", null, null);
        init.visitCode();
        init.visitVarInsn(Opcodes.ALOAD, 0);
        init.visitMethodInsn(Opcodes.INVOKESPECIAL, "java/lang/Object", "<init>", "()V", false);
        init.visitInsn(Opcodes.RETURN);
        init.visitMaxs(0, 0);
        init.visitEnd();

        MethodVisitor mv = cw.visitMethod(Opcodes.ACC_PUBLIC, "claimReward", "(Ljava/lang/Object;Z)V", null, null);
        mv.visitCode();
        Label done = new Label();
        mv.visitVarInsn(Opcodes.ILOAD, 2);
        mv.visitJumpInsn(Opcodes.IFEQ, done);
        mv.visitVarInsn(Opcodes.ALOAD, 1);
        mv.visitInsn(Opcodes.POP);
        mv.visitLabel(done);
        mv.visitInsn(Opcodes.RETURN);
        mv.visitMaxs(0, 0);
        mv.visitEnd();

        cw.visitEnd();
        return cw.toByteArray();
    }
}
