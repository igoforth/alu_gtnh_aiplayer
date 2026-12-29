package alu.aiplayer.bot;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import net.minecraft.enchantment.Enchantment;
import net.minecraft.enchantment.EnchantmentHelper;
import net.minecraft.entity.Entity;
import net.minecraft.entity.EntityLivingBase;
import net.minecraft.entity.EnumCreatureAttribute;
import net.minecraft.entity.SharedMonsterAttributes;
import net.minecraft.entity.ai.attributes.AttributeModifier;
import net.minecraft.entity.passive.EntityTameable;
import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.init.Items;
import net.minecraft.inventory.IInventory;
import net.minecraft.item.Item;
import net.minecraft.item.ItemBow;
import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTTagCompound;
import net.minecraft.util.AxisAlignedBB;
import net.minecraft.util.MovingObjectPosition;
import net.minecraft.util.Vec3;
import net.minecraft.world.World;

import alu.aiplayer.act.Inventories;
import alu.aiplayer.nav.Goal;
import alu.aiplayer.util.Names;

/**
 * Melee and ranged weapons carried by a bot, including vanilla bows and Tinkers' Construct ranged weaponry
 * (shortbows, longbows, crossbows, shurikens, throwing knives and javelins), plus projectile ballistics and
 * friendly-fire line checks. Optional mods (Tinkers' Construct, Baubles) are inspected via NBT and reflection.
 */
public final class Arsenal {

    private Arsenal() {}

    /** How a weapon is operated in hand. */
    public enum Mode {
        /** Left-click within melee reach. */
        MELEE,
        /** Hold right-click for {@code drawTicks}, then send {@code RELEASE_USE}. */
        DRAW_RELEASE,
        /** Right-click to reload (ticks down in {@code InfiTool.Reloading}); once {@code Loaded}, right-click fires. */
        CROSSBOW,
        /** Right-click starts {@code InfiTool.Throwing} countdown; auto-launches when it ticks down to zero in hand. */
        AUTO_WINDUP,
        /** Single right-click throws immediately (2-tick item-in-use cooldown). */
        INSTANT_THROW
    }

    /** A scored weapon choice from the bot's inventory. */
    public static final class Weapon {

        public final Mode mode;
        public final int slot;
        public final String name;
        public final double hit;
        public final int every;
        public final int drawTicks;
        public final int ammo;
        public final double speed;
        public final double gravity;
        public final double drag;
        public final double maxRange;
        public final double spawnYOffset;
        public final boolean shurikenGravity;
        public final boolean loaded;

        public Weapon(Mode mode, int slot, String name, double hit, int every, int drawTicks, int ammo, double speed,
            double gravity, double drag, double maxRange, double spawnYOffset, boolean shurikenGravity,
            boolean loaded) {
            this.mode = mode;
            this.slot = slot;
            this.name = name;
            this.hit = hit;
            this.every = Math.max(Odds.HIT_TICKS, every);
            this.drawTicks = Math.max(0, drawTicks);
            this.ammo = Math.max(0, ammo);
            this.speed = speed;
            this.gravity = gravity;
            this.drag = drag;
            this.maxRange = maxRange;
            this.spawnYOffset = spawnYOffset;
            this.shurikenGravity = shurikenGravity;
            this.loaded = loaded;
        }

        public static Weapon melee(int slot, String name, double hit) {
            return new Weapon(Mode.MELEE, slot, name, hit, Odds.HIT_TICKS, 0, Integer.MAX_VALUE, 0, 0, 1.0, 2.5, 0, false, false);
        }

        public boolean isRanged() {
            return mode != Mode.MELEE;
        }

        public int firstShotTicks() {
            if (mode == Mode.MELEE || mode == Mode.INSTANT_THROW) return 0;
            if (mode == Mode.CROSSBOW && loaded) return 0;
            return drawTicks;
        }

        public double dps() {
            return hit / every;
        }
    }

    /** Ballistic look solution for hitting a target at {@code (aimX, aimY, aimZ)} after {@code flightTicks}. */
    public static final class Aim {

        public final float yaw;
        public final float pitch;
        public final double flightTicks;
        public final double aimX, aimY, aimZ;
        public final double midX, midY, midZ;

        Aim(float yaw, float pitch, double flightTicks, double aimX, double aimY, double aimZ, double midX,
            double midY, double midZ) {
            this.yaw = yaw;
            this.pitch = pitch;
            this.flightTicks = flightTicks;
            this.aimX = aimX;
            this.aimY = aimY;
            this.aimZ = aimZ;
            this.midX = midX;
            this.midY = midY;
            this.midZ = midZ;
        }
    }

    public static final double CLOSE_MELEE_RANGE = 3.2;
    private static final double BOW_RANGE = 18.0;
    private static final double THROWN_RANGE = 14.0;
    private static final double SHURIKEN_RANGE = 10.0;
    private static final int MAX_FLIGHT_TICKS = 45;

    /** Best melee weapon carried across hotbar and backpack; empty hand (1.0 hit) when carrying nothing better. */
    public static Weapon bestMelee(EntityPlayerMP p) {
        int current = p.inventory.currentItem;
        double best = meleeHit(p.inventory.mainInventory[current]);
        int slot = current;
        for (int i = 0; i < Inventories.CARRY_SLOTS; i++) {
            double d = meleeHit(p.inventory.mainInventory[i]);
            if (d > best) {
                best = d;
                slot = i;
            }
        }
        ItemStack s = p.inventory.mainInventory[slot];
        return Weapon.melee(slot, s == null ? null : Names.displayName(s), best);
    }

    /** What a melee hit with this stack takes off an unarmored creature. */
    public static double meleeHit(ItemStack s) {
        double base = 1.0;
        if (s == null) return base;
        try {
            NBTTagCompound tag = s.getTagCompound();
            if (tag != null && tag.hasKey("InfiTool", 10)) {
                NBTTagCompound tool = tag.getCompoundTag("InfiTool");
                if (tool.getBoolean("Broken")) return base;
                int attack = tool.getInteger("Attack");
                return attack > 0 ? base + attack : base;
            }
            double bonus = 0;
            String key = SharedMonsterAttributes.attackDamage.getAttributeUnlocalizedName();
            for (Object m : s.getAttributeModifiers()
                .get(key)) {
                AttributeModifier mod = (AttributeModifier) m;
                if (mod.getOperation() == 0) bonus += mod.getAmount();
            }
            return base + bonus + EnchantmentHelper.func_152377_a(s, EnumCreatureAttribute.UNDEFINED);
        } catch (Throwable t) {
            return base;
        }
    }

    /** Best usable ranged weapon with available ammunition, or null if none is carried or loaded. */
    public static Weapon bestRanged(EntityPlayerMP p) {
        AmmoPool pool = scanAmmo(p);
        int current = p.inventory.currentItem;
        Weapon best = null;
        double bestScore = 0;
        for (int idx = 0; idx < Inventories.CARRY_SLOTS; idx++) {
            // Evaluate current slot first so ties keep the item already in hand.
            int i = idx == 0 ? current : (idx <= current ? idx - 1 : idx);
            ItemStack s = p.inventory.mainInventory[i];
            if (s == null || s.stackSize <= 0) continue;
            Weapon w = inspectRanged(i, s, pool);
            if (w == null || w.ammo <= 0 || w.hit <= 0) continue;
            // Slightly discount a weapon down to its last 1-2 shots when another ranged weapon has ample ammo.
            double sustain = w.ammo >= 4 ? 1.0 : 0.7 + 0.1 * w.ammo;
            double score = w.dps() * sustain;
            if (score > bestScore) {
                bestScore = score;
                best = w;
            }
        }
        return best;
    }

    private static final class AmmoPool {

        int vanillaArrows;
        int tinkerArrowCount;
        NBTTagCompound firstTinkerArrow;
        boolean tinkerArrowBeforeVanillaInHotbar;
        int tinkerBoltCount;
        NBTTagCompound firstTinkerBolt;
    }

    private static AmmoPool scanAmmo(EntityPlayerMP p) {
        AmmoPool pool = new AmmoPool();
        // Baubles slots come first in Tinkers' BowBaseAmmo & Crossbow searchForAmmo.
        IInventory baubles = playerBaubles(p);
        if (baubles != null) {
            for (int i = 0; i < baubles.getSizeInventory(); i++) {
                collectTinkerAmmo(baubles.getStackInSlot(i), pool, true);
            }
        }
        ItemStack[] main = p.inventory.mainInventory;
        boolean hotbarTinkerArrow = pool.firstTinkerArrow != null;
        boolean hotbarVanillaArrow = false;
        for (int i = 0; i < Math.min(9, main.length); i++) {
            ItemStack s = main[i];
            if (s == null || s.stackSize <= 0) continue;
            if (s.getItem() == Items.arrow) {
                pool.vanillaArrows += s.stackSize;
                hotbarVanillaArrow = true;
            } else if (collectTinkerAmmo(s, pool, true)) {
                hotbarTinkerArrow = true;
            }
        }
        for (int i = 9; i < Math.min(Inventories.CARRY_SLOTS, main.length); i++) {
            ItemStack s = main[i];
            if (s == null || s.stackSize <= 0) continue;
            if (s.getItem() == Items.arrow) pool.vanillaArrows += s.stackSize;
            else collectTinkerAmmo(s, pool, false);
        }
        // BowBaseAmmo checks Baubles/hotbar Tinker arrows before hotbar vanilla arrows, before backpack Tinker arrows.
        pool.tinkerArrowBeforeVanillaInHotbar = hotbarTinkerArrow || !hotbarVanillaArrow;
        return pool;
    }

    /** Adds ArrowAmmo or BoltAmmo counts; returns true if the stack was non-empty ArrowAmmo. */
    private static boolean collectTinkerAmmo(ItemStack s, AmmoPool pool, boolean hotbarOrBauble) {
        if (s == null || s.stackSize <= 0 || !s.hasTagCompound()) return false;
        NBTTagCompound tool = s.getTagCompound()
            .getCompoundTag("InfiTool");
        if (tool.hasNoTags() || tool.getBoolean("Broken")) return false;
        int count = tool.getInteger("Ammo");
        if (count <= 0) return false;
        String cls = s.getItem()
            .getClass()
            .getName();
        if (cls.endsWith(".ArrowAmmo")) {
            pool.tinkerArrowCount += count;
            if (pool.firstTinkerArrow == null && (hotbarOrBauble || pool.vanillaArrows == 0)) {
                pool.firstTinkerArrow = tool;
            } else if (pool.firstTinkerArrow == null) {
                pool.firstTinkerArrow = tool;
            }
            return true;
        }
        if (cls.endsWith(".BoltAmmo")) {
            pool.tinkerBoltCount += count;
            if (pool.firstTinkerBolt == null) pool.firstTinkerBolt = tool;
        }
        return false;
    }

    private static Weapon inspectRanged(int slot, ItemStack s, AmmoPool pool) {
        Item item = s.getItem();
        if (item == null) return null;
        String name = Names.displayName(s);
        NBTTagCompound root = s.getTagCompound();
        NBTTagCompound tool = root != null && root.hasKey("InfiTool", 10) ? root.getCompoundTag("InfiTool") : null;
        String cls = item.getClass()
            .getName();

        if (tool != null && isTinkerRangedClass(item.getClass())) {
            boolean infinity = EnchantmentHelper.getEnchantmentLevel(Enchantment.infinity.effectId, s) > 0;
            double dmgMod = reflectFloat(item, "getDamageModifier", 1.0);
            double customSpeed = reflectFloat(item, "getProjectileSpeed", 0.0);
            int customWindup = reflectStackInt(item, "getWindupTime", s, 0);

            if (cls.endsWith(".Crossbow")) {
                return classifyTinkerRanged(
                    slot,
                    name,
                    cls,
                    tool,
                    pool.firstTinkerBolt,
                    false,
                    pool.tinkerBoltCount,
                     boltDamageModifier(item),
                    customSpeed,
                    customWindup);
            }
            if (hasSuperclass(item.getClass(), "tconstruct.library.weaponry.BowBaseAmmo")
                || hasSuperclass(item.getClass(), "tconstruct.items.tools.BowBase")) {
                boolean useTinkerArrow = pool.firstTinkerArrow != null
                    && (pool.tinkerArrowBeforeVanillaInHotbar || pool.vanillaArrows == 0);
                int totalArrows = infinity ? Integer.MAX_VALUE : pool.tinkerArrowCount + pool.vanillaArrows;
                boolean vanillaArrow = !useTinkerArrow && (pool.vanillaArrows > 0 || infinity);
                return classifyTinkerRanged(
                    slot,
                    name,
                    cls,
                    tool,
                    useTinkerArrow ? pool.firstTinkerArrow : null,
                    vanillaArrow,
                    totalArrows,
                    1.0,
                    customSpeed,
                    customWindup);
            }
            if (hasSuperclass(item.getClass(), "tconstruct.library.weaponry.AmmoWeapon")) {
                return classifyTinkerRanged(
                    slot,
                    name,
                    cls,
                    tool,
                    tool,
                    false,
                    tool.getInteger("Ammo"),
                    dmgMod,
                    customSpeed,
                    customWindup);
            }
        }

        if (item instanceof ItemBow) {
            boolean infinity = EnchantmentHelper.getEnchantmentLevel(Enchantment.infinity.effectId, s) > 0;
            int arrows = infinity ? Integer.MAX_VALUE : pool.vanillaArrows;
            if (arrows <= 0) return null;
            int power = EnchantmentHelper.getEnchantmentLevel(Enchantment.power.effectId, s);
            double hit = 8.0 + (power > 0 ? 2.0 * (power + 1) : 0.0);
            return new Weapon(Mode.DRAW_RELEASE, slot, name, hit, 22, 20, arrows, 3.0, 0.05, 0.99, BOW_RANGE, -0.10, false, false);
        }
        return null;
    }

    /**
     * Pure NBT classifier for Tinkers' Construct ranged weapons (bows, crossbows, shurikens, throwing knives,
     * javelins), callable directly from unit tests without item registry bootstrap.
     */
    public static Weapon classifyTinkerRanged(int slot, String name, String itemClassName, NBTTagCompound weaponTool,
        NBTTagCompound ammoTool, boolean vanillaArrowAmmo, int carriedAmmo, double damageModifier, double customSpeed,
        int customWindup) {
        if (weaponTool == null || weaponTool.hasNoTags() || weaponTool.getBoolean("Broken")) return null;

        if (itemClassName.endsWith(".Crossbow")) {
            int draw = weaponTool.getInteger("DrawSpeed");
            double speed = weaponTool.getFloat("FlightSpeed");
            if (draw <= 0 || speed <= 0) return null;
            boolean loaded = weaponTool.getBoolean("Loaded");
            NBTTagCompound loadedBolt = null;
            if (loaded && weaponTool.hasKey("LoadedItem", 10)) {
                NBTTagCompound li = weaponTool.getCompoundTag("LoadedItem");
                if (li.hasKey("tag", 10)) loadedBolt = li.getCompoundTag("tag")
                    .getCompoundTag("InfiTool");
            }
            NBTTagCompound activeBolt = loadedBolt != null && !loadedBolt.hasNoTags() ? loadedBolt : ammoTool;
            int totalAmmo = (loaded ? 1 : 0) + Math.max(0, carriedAmmo);
            if (totalAmmo <= 0 || activeBolt == null || activeBolt.hasNoTags()) return null;
            double hit = tinkerProjectileDamage(activeBolt, speed, true, damageModifier <= 0 ? 1.0 : damageModifier);
            float mass = activeBolt.getFloat("Mass");
            double gravity = mass > 0 ? mass / 36.0 : 0.05;
            return new Weapon(
                Mode.CROSSBOW,
                slot,
                name,
                hit,
                Math.max(Odds.HIT_TICKS, draw + 2),
                draw,
                totalAmmo,
                speed,
                gravity,
                0.99,
                BOW_RANGE,
                0.0,
                false,
                loaded);
        }

        if (itemClassName.endsWith(".ShortBow") || itemClassName.endsWith(".LongBow")
            || itemClassName.contains("BowBase")) {
            int draw = weaponTool.getInteger("DrawSpeed");
            float flight = weaponTool.getFloat("FlightSpeed");
            if (draw <= 0) draw = 20;
            double speed = flight > 0 ? flight * 0.9 : 3.0;
            if (carriedAmmo <= 0) return null;
            double hit;
            double gravity;
            if (ammoTool != null && !ammoTool.hasNoTags()) {
                hit = tinkerProjectileDamage(ammoTool, speed, true, damageModifier <= 0 ? 1.0 : damageModifier);
                float mass = ammoTool.getFloat("Mass");
                gravity = mass > 0 ? mass / 36.0 : 0.05;
            } else if (vanillaArrowAmmo) {
                hit = Math.max(2.0, speed * 2.5);
                gravity = 0.05;
            } else {
                return null;
            }
            return new Weapon(
                Mode.DRAW_RELEASE,
                slot,
                name,
                hit,
                Math.max(Odds.HIT_TICKS, draw + 2),
                draw,
                carriedAmmo,
                speed,
                gravity,
                0.99,
                BOW_RANGE,
                ammoTool != null ? 0.0 : -0.10,
                false,
                false);
        }

        // Thrown AmmoWeapons: Shuriken, Javelin, ThrowingKnife, or custom AmmoWeapon subclasses.
        int ammo = weaponTool.getInteger("Ammo");
        if (ammo <= 0) return null;
        if (itemClassName.endsWith(".Shuriken")) {
            double v0 = customSpeed > 0 ? customSpeed : 1.9;
            // Shuriken slows by 15%/tick; mid-range impact speed (~5 ticks out) is ~v0 * 0.85^4.
            double impactSpeed = v0 * 0.55;
            double mod = damageModifier > 0 ? damageModifier : 1.2;
            double hit = tinkerProjectileDamage(weaponTool, impactSpeed, false, mod);
            return new Weapon(Mode.INSTANT_THROW, slot, name, hit, Odds.HIT_TICKS, 2, ammo, v0, 0.018, 0.85, SHURIKEN_RANGE, 0.0, true, false);
        }
        if (itemClassName.endsWith(".Javelin")) {
            double v0 = customSpeed > 0 ? customSpeed : 2.0;
            int windup = customWindup > 0 ? customWindup : 17;
            double mod = damageModifier > 0 ? damageModifier : 1.0;
            double hit = tinkerProjectileDamage(weaponTool, v0, false, mod);
            return new Weapon(Mode.AUTO_WINDUP, slot, name, hit, windup + 2, windup, ammo, v0, 0.07, 0.99, THROWN_RANGE, 0.0, false, false);
        }
        if (itemClassName.endsWith(".ThrowingKnife") || carriedAmmo > 0) {
            double v0 = customSpeed > 0 ? customSpeed : 2.2;
            int windup = customWindup > 0 ? customWindup : 15;
            double mod = damageModifier > 0 ? damageModifier : 1.0;
            double hit = tinkerProjectileDamage(weaponTool, v0, false, mod);
            return new Weapon(Mode.DRAW_RELEASE, slot, name, hit, Math.max(Odds.HIT_TICKS, windup + 2), windup, ammo, v0, 0.05, 0.99, THROWN_RANGE, 0.0, false, false);
        }
        return null;
    }

    /**
     * Tinkers' Construct projectile expected damage formula (matching {@code ProjectileBase.onHitEntity} and
     * {@code ProjectileWeapon} tooltip math).
     */
    public static double tinkerProjectileDamage(NBTTagCompound ammoTool, double speed, boolean arrowOrBolt,
        double damageModifier) {
        if (ammoTool == null || ammoTool.hasNoTags()) return 0;
        int attack = ammoTool.getInteger("Attack");
        int baseAttack;
        if (ammoTool.hasKey("BaseAttack")) {
            baseAttack = ammoTool.getInteger("BaseAttack");
        } else {
            baseAttack = attack;
            if (ammoTool.hasKey("ModAttack")) {
                int[] mod = ammoTool.getIntArray("ModAttack");
                if (mod != null && mod.length > 0) baseAttack -= (mod[0] / 24 + 1);
            }
        }
        double dmg = baseAttack * speed + (attack - baseAttack);
        if (arrowOrBolt) dmg = Math.max(0.0, dmg - attack / 2.0);
        dmg *= damageModifier;
        if (arrowOrBolt) {
            dmg += (0.125 + Math.min(0.75, speed / 25.0)) * (dmg / 2.0 + 2.0);
        }
        return Math.max(1.0, dmg);
    }

    // ---- ballistics & friendly-fire checks --------------------------------------------------------------------

    /**
     * Solves exact discrete MC 1.7.10 projectile ballistics (linear air drag + per-tick gravity + damped target
     * velocity lead). Returns null if the projectile cannot physically reach the target within {@code MAX_FLIGHT_TICKS}.
     */
    public static Aim aim(double sx, double sy, double sz, double tx, double ty, double tz, double tvx, double tvy,
        double tvz, double speed, double gravity, double drag, boolean shurikenGravity) {
        if (speed <= 0.05 || drag <= 0.0) return null;
        double sPrev = 0.0, gPrev = 0.0;
        double pow = 1.0;
        double vyGrav = 0.0;
        double sCur = 0.0, gCur = 0.0;

        for (int t = 1; t <= MAX_FLIGHT_TICKS; t++) {
            sCur = sPrev + pow;
            gCur = gPrev + vyGrav;
            double lead = Math.min(t, 20) * 0.65;
            double px = tx + clamp(tvx * lead, -3.0, 3.0);
            double py = ty + (Math.abs(tvy) > 0.12 ? clamp(tvy * lead * 0.5, -1.5, 1.5) : 0.0);
            double pz = tz + clamp(tvz * lead, -3.0, 3.0);

            double dx = px - sx, dy = py - sy, dz = pz - sz;
            double rvx = dx / sCur, rvy = (dy + gCur) / sCur, rvz = dz / sCur;
            double needed = Math.sqrt(rvx * rvx + rvy * rvy + rvz * rvz);

            if (needed <= speed) {
                double frac = 1.0;
                if (t > 1 && sPrev > 0) {
                    double pvx = dx / sPrev, pvy = (dy + gPrev) / sPrev, pvz = dz / sPrev;
                    double prevNeeded = Math.sqrt(pvx * pvx + pvy * pvy + pvz * pvz);
                    if (prevNeeded > needed + 1e-6) {
                        frac = clamp((prevNeeded - speed) / (prevNeeded - needed), 0.0, 1.0);
                    }
                }
                double sEff = sPrev + (sCur - sPrev) * frac;
                double gEff = gPrev + (gCur - gPrev) * frac;
                double tEff = (t - 1) + frac;
                double vx = dx / sEff, vy = (dy + gEff) / sEff, vz = dz / sEff;
                double len = Math.sqrt(vx * vx + vy * vy + vz * vz);
                if (len < 1e-6) return null;
                // Normalize onto requested launch speed so pitch accounts for exact speed.
                double scale = speed / len;
                vx *= scale;
                vy *= scale;
                vz *= scale;

                double horiz = Math.sqrt(vx * vx + vz * vz);
                float yaw = horiz < 1e-5 ? 0.0F : (float) (Math.atan2(-vx, vz) * 180.0 / Math.PI);
                float pitch = (float) (-Math.atan2(vy, horiz) * 180.0 / Math.PI);

                // Compute exact midpoint of the parabolic trajectory for obstacle raytracing.
                int half = Math.max(1, t / 2);
                double mx = sx, my = sy, mz = sz;
                double mvx = vx, mvy = vy, mvz = vz;
                for (int k = 0; k < half; k++) {
                    mx += mvx;
                    my += mvy;
                    mz += mvz;
                    mvx *= drag;
                    mvy *= drag;
                    mvz *= drag;
                    mvy -= shurikenGravity ? ((k / 8) * 0.018) : gravity;
                }
                return new Aim(yaw, pitch, tEff, px, py, pz, mx, my, mz);
            }

            sPrev = sCur;
            gPrev = gCur;
            pow *= drag;
            double gTick = shurikenGravity ? (((t - 1) / 8) * 0.018) : gravity;
            vyGrav = vyGrav * drag + gTick;
        }
        return null;
    }

    /**
     * Finds an unobstructed ballistic shot from {@code p} to {@code target} with {@code w}, checking upper torso,
     * center and head aim points against solid blocks along the parabolic arc.
     */
    public static Aim findShot(EntityPlayerMP p, EntityLivingBase target, Weapon w) {
        if (w == null || !w.isRanged()) return null;
        double distSq = p.getDistanceSqToEntity(target);
        if (distSq > w.maxRange * w.maxRange) return null;

        double sx = p.posX;
        double sy = p.posY + p.getEyeHeight() + w.spawnYOffset;
        double sz = p.posZ;
        AxisAlignedBB b = target.boundingBox;
        double h = Math.max(0.4, b.maxY - b.minY);
        double[] heights = { b.minY + h * 0.65, b.minY + h * 0.50, b.minY + h * 0.82 };

        for (double ty : heights) {
            Aim candidate = aim(
                sx,
                sy,
                sz,
                target.posX,
                ty,
                target.posZ,
                target.motionX,
                target.motionY,
                target.motionZ,
                w.speed,
                w.gravity,
                w.drag,
                w.shurikenGravity);
            if (candidate == null) continue;
            if (arcClearOfBlocks(p.worldObj, sx, sy, sz, candidate, b)) return candidate;
        }
        return null;
    }

    private static boolean arcClearOfBlocks(World world, double sx, double sy, double sz, Aim aim,
        AxisAlignedBB targetBox) {
        Vec3 start = Vec3.createVectorHelper(sx, sy, sz);
        Vec3 mid = Vec3.createVectorHelper(aim.midX, aim.midY, aim.midZ);
        MovingObjectPosition hit1 = world.func_147447_a(start, mid, false, true, false);
        if (hit1 != null && !targetBox.expand(0.25, 0.25, 0.25)
            .isVecInside(hit1.hitVec)) return false;

        Vec3 mid2 = Vec3.createVectorHelper(aim.midX, aim.midY, aim.midZ);
        Vec3 end = Vec3.createVectorHelper(aim.aimX, aim.aimY, aim.aimZ);
        MovingObjectPosition hit2 = world.func_147447_a(mid2, end, false, true, false);
        return hit2 == null || targetBox.expand(0.35, 0.35, 0.35)
            .isVecInside(hit2.hitVec);
    }

    /**
     * Pure geometric check: returns true when no friendly bounding box lies within the projectile safety corridor
     * along {@code (sx,sy,sz) -> (ax,ay,az)} or its midpoint arc.
     */
    public static boolean clearOfFriendlies(double sx, double sy, double sz, double mx, double my, double mz,
        double ax, double ay, double az, Iterable<AxisAlignedBB> friendlies) {
        for (AxisAlignedBB box : friendlies) {
            if (box == null) continue;
            // Generous 0.65 horizontal / 0.45 vertical margin prevents friendly hits from spread or squad movement.
            AxisAlignedBB safe = box.expand(0.65, 0.45, 0.65);
            if (safe.isVecInside(Vec3.createVectorHelper(sx, sy, sz))) {
                // Standing right inside a squad-mate: safe only if the squad-mate is behind the shot vector.
                double cx = (box.minX + box.maxX) * 0.5 - sx;
                double cz = (box.minZ + box.maxZ) * 0.5 - sz;
                double vx = ax - sx, vz = az - sz;
                if (cx * vx + cz * vz > 0.05) return false;
                continue;
            }
            if (safe.calculateIntercept(Vec3.createVectorHelper(sx, sy, sz), Vec3.createVectorHelper(mx, my, mz)) != null) {
                return false;
            }
            if (safe.calculateIntercept(Vec3.createVectorHelper(mx, my, mz), Vec3.createVectorHelper(ax, ay, az)) != null) {
                return false;
            }
        }
        return true;
    }

    /** Checks whether any player (other bot or human) or tamed pet stands in the line of fire. */
    public static boolean lineClearOfFriendlies(EntityPlayerMP shooter, EntityLivingBase target, Weapon w, Aim aim) {
        double sx = shooter.posX;
        double sy = shooter.posY + shooter.getEyeHeight() + w.spawnYOffset;
        double sz = shooter.posZ;
        AxisAlignedBB sweep = AxisAlignedBB.getBoundingBox(
            Math.min(sx, Math.min(aim.midX, aim.aimX)),
            Math.min(sy, Math.min(aim.midY, aim.aimY)),
            Math.min(sz, Math.min(aim.midZ, aim.aimZ)),
            Math.max(sx, Math.max(aim.midX, aim.aimX)),
            Math.max(sy, Math.max(aim.midY, aim.aimY)),
            Math.max(sz, Math.max(aim.midZ, aim.aimZ))).expand(1.2, 1.2, 1.2);
        List<AxisAlignedBB> boxes = new ArrayList<>();
        for (Object o : shooter.worldObj.getEntitiesWithinAABBExcludingEntity(shooter, sweep)) {
            Entity e = (Entity) o;
            if (e == target || !e.isEntityAlive()) continue;
            if (e instanceof EntityPlayer
                || (e instanceof EntityTameable && ((EntityTameable) e).isTamed())) {
                boxes.add(e.boundingBox);
            }
        }
        return boxes.isEmpty()
            || clearOfFriendlies(sx, sy, sz, aim.midX, aim.midY, aim.midZ, aim.aimX, aim.aimY, aim.aimZ, boxes);
    }

    /**
     * Snapshot navigation goal for finding a ranged firing vantage when direct melee approach is blocked (e.g. a
     * skeleton or blaze across a gap or on a pillar). Caches block raycasts so A* stays lightweight on the server tick.
     */
    public static Goal vantageGoal(final World world, Entity target, Weapon weapon) {
        final double tx = target.posX;
        final double ty = target.boundingBox.minY + Math.max(0.4, target.height * 0.65);
        final double tz = target.posZ;
        final int targetFeetY = (int) Math.floor(target.boundingBox.minY);
        final double maxR = Math.max(5.0, Math.min(14.0, weapon.maxRange - 1.5));
        final double maxRSq = maxR * maxR;
        final Map<Long, Boolean> cache = new HashMap<>();

        return new Goal() {

            @Override
            public boolean reached(int x, int y, int z) {
                double dx = (x + 0.5) - tx, dz = (z + 0.5) - tz;
                double flatSq = dx * dx + dz * dz;
                if (flatSq > maxRSq || Math.abs(y - targetFeetY) > 8) return false;
                long key = (((long) x & 0x3FFFFFFL) << 38) | (((long) z & 0x3FFFFFFL) << 12) | ((long) y & 0xFFFL);
                Boolean known = cache.get(key);
                if (known != null) return known;
                if (cache.size() >= 128) return false;
                Vec3 eye = Vec3.createVectorHelper(x + 0.5, y + 1.62, z + 0.5);
                Vec3 at = Vec3.createVectorHelper(tx, ty, tz);
                boolean clear = world.func_147447_a(eye, at, false, true, false) == null;
                cache.put(key, clear);
                return clear;
            }

            @Override
            public double heuristic(int x, int y, int z) {
                double dx = (x + 0.5) - tx, dz = (z + 0.5) - tz;
                double flat = Math.max(0.0, Math.sqrt(dx * dx + dz * dz) - maxR);
                double vert = Math.max(0.0, Math.abs(y - targetFeetY) - 8);
                return flat * 4.7 + vert * 6.0;
            }
        };
    }

    // ---- reflection helpers for optional TConstruct & Baubles -------------------------------------------------

    private static boolean isTinkerRangedClass(Class<?> c) {
        return hasSuperclass(c, "tconstruct.library.weaponry.ProjectileWeapon")
            || hasSuperclass(c, "tconstruct.library.weaponry.AmmoWeapon")
            || hasSuperclass(c, "tconstruct.items.tools.BowBase");
    }

    private static boolean hasSuperclass(Class<?> c, String wanted) {
        for (Class<?> cur = c; cur != null; cur = cur.getSuperclass()) {
            if (wanted.equals(cur.getName())) return true;
        }
        return false;
    }

    private static double reflectFloat(Object target, String methodName, double fallback) {
        try {
            Method m = target.getClass()
                .getMethod(methodName);
            Object v = m.invoke(target);
            return v instanceof Number ? ((Number) v).doubleValue() : fallback;
        } catch (Throwable ignored) {
            return fallback;
        }
    }

    private static int reflectStackInt(Object target, String methodName, ItemStack arg, int fallback) {
        try {
            Method m = target.getClass()
                .getMethod(methodName, ItemStack.class);
            Object v = m.invoke(target, arg);
            return v instanceof Number ? ((Number) v).intValue() : fallback;
        } catch (Throwable ignored) {
            return fallback;
        }
    }

    private static double boltDamageModifier(Item crossbowItem) {
        try {
            Class<?> tw = Class.forName("tconstruct.weaponry.TinkerWeaponry");
            Object bolt = tw.getField("boltAmmo")
                .get(null);
            return bolt != null ? reflectFloat(bolt, "getDamageModifier", 1.0) : 1.0;
        } catch (Throwable ignored) {
            return 1.0;
        }
    }

    private static boolean baublesChecked;
    private static Method getPlayerBaubles;

    private static IInventory playerBaubles(EntityPlayer p) {
        if (!baublesChecked) {
            baublesChecked = true;
            try {
                Class<?> ph = Class.forName("baubles.common.lib.PlayerHandler");
                getPlayerBaubles = ph.getMethod("getPlayerBaubles", EntityPlayer.class);
            } catch (Throwable ignored) {
                getPlayerBaubles = null;
            }
        }
        if (getPlayerBaubles == null) return null;
        try {
            Object inv = getPlayerBaubles.invoke(null, p);
            return inv instanceof IInventory ? (IInventory) inv : null;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static double clamp(double v, double lo, double hi) {
        return v < lo ? lo : (v > hi ? hi : v);
    }
}
