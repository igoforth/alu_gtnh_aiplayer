package alu.aiplayer.asm;

import net.minecraft.launchwrapper.IClassTransformer;

import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/**
 * Patches two optional-mod server methods using only JDK descriptor types (no class loading during transformation):
 * <ul>
 * <li>{@code com.cubefury.vendingmachine.trade.TradeManager.getMaxTradesInCooldown(UUID)} — caps per-cooldown trade
 * stock through {@code alu.aiplayer.bot.VendingQuota.capMaxTradesInCooldown(int, UUID)} so online bots do not add extra
 * Vending Machine trade quotas;</li>
 * <li>{@code betterquesting.questing.QuestInstance.claimReward(EntityPlayer, boolean)} — notifies
 * {@code alu.aiplayer.bot.QuestPartyRewards.onQuestClaimed(Object, Object)} synchronously whenever a quest reward is
 * claimed so bots share human party members' reward claims instead of multiplying them.</li>
 * </ul>
 */
public final class RewardQuotaTransformer implements IClassTransformer {

    static final String TRADE_MANAGER = "com.cubefury.vendingmachine.trade.TradeManager";
    static final String QUEST_INSTANCE = "betterquesting.questing.QuestInstance";

    private static volatile boolean questHookInstalled;
    private static volatile boolean vendingHookInstalled;

    public static boolean questHookInstalled() {
        return questHookInstalled;
    }

    public static boolean vendingHookInstalled() {
        return vendingHookInstalled;
    }

    @Override
    public byte[] transform(String name, String transformedName, byte[] basicClass) {
        if (basicClass == null) return null;
        if (TRADE_MANAGER.equals(transformedName)) return transformTradeManager(basicClass);
        if (QUEST_INSTANCE.equals(transformedName)) return transformQuestInstance(basicClass);
        return basicClass;
    }

    static byte[] transformTradeManager(byte[] basicClass) {
        try {
            boolean[] matched = new boolean[] { false };
            ClassReader reader = new ClassReader(basicClass);
            ClassWriter writer = new ClassWriter(reader, 0);
            reader.accept(new ClassVisitor(Opcodes.ASM5, writer) {

                @Override
                public MethodVisitor visitMethod(int access, String name, String desc, String signature, String[] exceptions) {
                    MethodVisitor mv = super.visitMethod(access, name, desc, signature, exceptions);
                    if ((access & Opcodes.ACC_STATIC) != 0
                        || !"getMaxTradesInCooldown".equals(name)
                        || !"(Ljava/util/UUID;)I".equals(desc)) {
                        return mv;
                    }
                    return new MethodVisitor(Opcodes.ASM5, mv) {

                        @Override
                        public void visitInsn(int opcode) {
                            if (opcode == Opcodes.IRETURN) {
                                matched[0] = true;
                                super.visitVarInsn(Opcodes.ALOAD, 1);
                                super.visitMethodInsn(
                                    Opcodes.INVOKESTATIC,
                                    "alu/aiplayer/bot/VendingQuota",
                                    "capMaxTradesInCooldown",
                                    "(ILjava/util/UUID;)I",
                                    false);
                            }
                            super.visitInsn(opcode);
                        }

                        @Override
                        public void visitMaxs(int maxStack, int maxLocals) {
                            super.visitMaxs(maxStack + 1, maxLocals);
                        }
                    };
                }
            }, 0);
            if (!matched[0]) return basicClass;
            vendingHookInstalled = true;
            return writer.toByteArray();
        } catch (Throwable t) {
            return basicClass;
        }
    }

    static byte[] transformQuestInstance(byte[] basicClass) {
        try {
            boolean[] matched = new boolean[] { false };
            ClassReader reader = new ClassReader(basicClass);
            ClassWriter writer = new ClassWriter(reader, 0);
            reader.accept(new ClassVisitor(Opcodes.ASM5, writer) {

                @Override
                public MethodVisitor visitMethod(int access, String name, String desc, String signature, String[] exceptions) {
                    MethodVisitor mv = super.visitMethod(access, name, desc, signature, exceptions);
                    if ((access & Opcodes.ACC_STATIC) != 0
                        || !"claimReward".equals(name)
                        || desc == null
                        || !desc.startsWith("(L")
                        || !desc.endsWith(";Z)V")
                        || desc.indexOf(';') != desc.length() - 4) {
                        return mv;
                    }
                    return new MethodVisitor(Opcodes.ASM5, mv) {

                        @Override
                        public void visitInsn(int opcode) {
                            if (opcode == Opcodes.RETURN) {
                                matched[0] = true;
                                super.visitVarInsn(Opcodes.ALOAD, 0);
                                super.visitVarInsn(Opcodes.ALOAD, 1);
                                super.visitMethodInsn(
                                    Opcodes.INVOKESTATIC,
                                    "alu/aiplayer/bot/QuestPartyRewards",
                                    "onQuestClaimed",
                                    "(Ljava/lang/Object;Ljava/lang/Object;)V",
                                    false);
                            }
                            super.visitInsn(opcode);
                        }

                        @Override
                        public void visitMaxs(int maxStack, int maxLocals) {
                            super.visitMaxs(maxStack + 2, maxLocals);
                        }
                    };
                }
            }, 0);
            if (!matched[0]) return basicClass;
            questHookInstalled = true;
            return writer.toByteArray();
        } catch (Throwable t) {
            return basicClass;
        }
    }
}
