package alu.aiplayer.bot;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Arrays;
import java.util.Collections;

import net.minecraft.nbt.NBTTagCompound;
import net.minecraft.util.AxisAlignedBB;

import org.junit.jupiter.api.Test;

import alu.aiplayer.bot.Arsenal.Aim;
import alu.aiplayer.bot.Arsenal.Mode;
import alu.aiplayer.bot.Arsenal.Weapon;

class ArsenalTest {

    private static NBTTagCompound infiTool(int attack, float flightSpeed, int drawSpeed, float mass, int ammo) {
        NBTTagCompound t = new NBTTagCompound();
        if (attack > 0) t.setInteger("Attack", attack);
        if (flightSpeed > 0) t.setFloat("FlightSpeed", flightSpeed);
        if (drawSpeed > 0) t.setInteger("DrawSpeed", drawSpeed);
        if (mass > 0) t.setFloat("Mass", mass);
        if (ammo > 0) t.setInteger("Ammo", ammo);
        return t;
    }

    @Test
    void classifiesTinkersBowsCrossbowsAndThrownWeaponsFromNbt() {
        NBTTagCompound shortbow = infiTool(0, 4.0F, 14, 0, 0);
        NBTTagCompound arrow = infiTool(6, 0, 0, 1.8F, 32);
        Weapon bow = Arsenal.classifyTinkerRanged(
            2,
            "Shortbow",
            "tconstruct.weaponry.weapons.ShortBow",
            shortbow,
            arrow,
            false,
            32,
            1.0,
            0.0,
            0);
        assertNotNull(bow);
        assertEquals(Mode.DRAW_RELEASE, bow.mode);
        assertEquals(14, bow.drawTicks);
        assertEquals(16, bow.every);
        assertEquals(3.6, bow.speed, 1e-6);
        assertEquals(1.8 / 36.0, bow.gravity, 1e-6);
        assertTrue(bow.hit > 15.0);

        // Unloaded crossbow with spare bolts vs loaded crossbow with 0 spare bolts in backpack
        NBTTagCompound xbowTag = infiTool(0, 5.0F, 24, 0, 0);
        NBTTagCompound bolt = infiTool(8, 0, 0, 2.5F, 12);
        Weapon unloaded = Arsenal.classifyTinkerRanged(
            0,
            "Crossbow",
            "tconstruct.weaponry.weapons.Crossbow",
            xbowTag,
            bolt,
            false,
            12,
            1.0,
            0.0,
            0);
        assertNotNull(unloaded);
        assertEquals(Mode.CROSSBOW, unloaded.mode);
        assertFalse(unloaded.loaded);
        assertEquals(24, unloaded.firstShotTicks());
        assertEquals(12, unloaded.ammo);

        NBTTagCompound loadedXbow = (NBTTagCompound) xbowTag.copy();
        loadedXbow.setBoolean("Loaded", true);
        NBTTagCompound loadedStack = new NBTTagCompound();
        NBTTagCompound loadedItemTag = new NBTTagCompound();
        loadedItemTag.setTag("InfiTool", bolt);
        loadedStack.setTag("tag", loadedItemTag);
        loadedXbow.setTag("LoadedItem", loadedStack);

        Weapon loaded = Arsenal.classifyTinkerRanged(
            0,
            "Crossbow",
            "tconstruct.weaponry.weapons.Crossbow",
            loadedXbow,
            null,
            false,
            0,
            1.0,
            0.0,
            0);
        assertNotNull(loaded);
        assertTrue(loaded.loaded);
        assertEquals(0, loaded.firstShotTicks());
        assertEquals(1, loaded.ammo);

        // Broken or empty weapons are rejected
        NBTTagCompound broken = (NBTTagCompound) loadedXbow.copy();
        broken.setBoolean("Broken", true);
        assertNull(Arsenal.classifyTinkerRanged(0, "Crossbow", "tconstruct.weaponry.weapons.Crossbow", broken, bolt, false, 10, 1.0, 0, 0));

        // Shuriken, Javelin, ThrowingKnife
        NBTTagCompound shurikenTag = infiTool(7, 0, 0, 0, 20);
        Weapon shuriken = Arsenal.classifyTinkerRanged(1, "Shuriken", "tconstruct.weaponry.weapons.Shuriken", shurikenTag, shurikenTag, false, 20, 1.2, 1.9, 0);
        assertNotNull(shuriken);
        assertEquals(Mode.INSTANT_THROW, shuriken.mode);
        assertEquals(0, shuriken.firstShotTicks());
        assertEquals(20, shuriken.ammo);

        NBTTagCompound javelinTag = infiTool(9, 0, 0, 0, 5);
        Weapon javelin = Arsenal.classifyTinkerRanged(3, "Javelin", "tconstruct.weaponry.weapons.Javelin", javelinTag, javelinTag, false, 5, 1.0, 2.0, 17);
        assertNotNull(javelin);
        assertEquals(Mode.AUTO_WINDUP, javelin.mode);
        assertEquals(17, javelin.drawTicks);

        NBTTagCompound emptyShuriken = infiTool(7, 0, 0, 0, 0);
        assertNull(Arsenal.classifyTinkerRanged(1, "Shuriken", "tconstruct.weaponry.weapons.Shuriken", emptyShuriken, emptyShuriken, false, 0, 1.2, 1.9, 0));
    }

    @Test
    void ballisticAimHitsMovingAndDistantTargetsUnderDiscreteDragAndGravity() {
        double sx = 100.5, sy = 65.52, sz = 200.5;
        double tx = 114.5, ty = 64.9, tz = 205.0;
        double tvx = 0.0, tvy = 0.0, tvz = 0.15;
        double speed = 3.0, gravity = 0.05, drag = 0.99;

        Aim aim = Arsenal.aim(sx, sy, sz, tx, ty, tz, tvx, tvy, tvz, speed, gravity, drag, false);
        assertNotNull(aim);

        // Simulate exact discrete MC 1.7.10 arrow physics with the solved yaw & pitch
        double yawRad = aim.yaw * Math.PI / 180.0;
        double pitchRad = aim.pitch * Math.PI / 180.0;
        double vx = -Math.sin(yawRad) * Math.cos(pitchRad) * speed;
        double vy = -Math.sin(pitchRad) * speed;
        double vz = Math.cos(yawRad) * Math.cos(pitchRad) * speed;

        double px = sx, py = sy, pz = sz;
        double closest = Double.MAX_VALUE;
        for (int tick = 1; tick <= 20; tick++) {
            px += vx;
            py += vy;
            pz += vz;
            vx *= drag;
            vy *= drag;
            vz *= drag;
            vy -= gravity;
            double d = Math.sqrt((px - aim.aimX) * (px - aim.aimX) + (py - aim.aimY) * (py - aim.aimY) + (pz - aim.aimZ) * (pz - aim.aimZ));
            closest = Math.min(closest, d);
        }
        // Arrow passes well inside a 0.6-wide mob hitbox
        assertTrue(closest < 0.25, "closest approach was " + closest);

        // Heavy-drag shuriken cannot reach a target 40 blocks away
        assertNull(Arsenal.aim(0, 65, 0, 40, 65, 0, 0, 0, 0, 1.9, 0.018, 0.85, true));
    }

    @Test
    void holdsFireWhenSquadMateOrPlayerStandsInShotCorridor() {
        // Shooter at z=0 shooting toward target at z=12
        AxisAlignedBB allyInFront = AxisAlignedBB.getBoundingBox(-0.3, 64.0, 4.7, 0.3, 65.8, 5.3);
        AxisAlignedBB allyToSide = AxisAlignedBB.getBoundingBox(2.2, 64.0, 4.7, 2.8, 65.8, 5.3);
        AxisAlignedBB allyBehind = AxisAlignedBB.getBoundingBox(-0.3, 64.0, -2.3, 0.3, 65.8, -1.7);

        assertFalse(Arsenal.clearOfFriendlies(0, 65.6, 0, 0, 65.7, 6, 0, 65.0, 12, Collections.singletonList(allyInFront)));
        assertTrue(Arsenal.clearOfFriendlies(0, 65.6, 0, 0, 65.7, 6, 0, 65.0, 12, Arrays.asList(allyToSide, allyBehind)));
    }
}
