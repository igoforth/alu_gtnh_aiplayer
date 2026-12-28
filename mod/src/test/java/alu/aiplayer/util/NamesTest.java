package alu.aiplayer.util;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import net.minecraft.nbt.NBTTagCompound;

import org.junit.jupiter.api.Test;

class NamesTest {

    @Test
    void tinkersToolWearReadsTotalDurabilityAndBrokenFlagInsteadOfVanillaBar() {
        assertNull(Names.tagWear(null));
        assertNull(Names.tagWear(new NBTTagCompound()));

        NBTTagCompound intact = new NBTTagCompound();
        NBTTagCompound infi = new NBTTagCompound();
        infi.setInteger("Damage", 69);
        infi.setInteger("TotalDurability", 150);
        infi.setBoolean("Broken", false);
        intact.setTag("InfiTool", infi);
        assertArrayEquals(new long[] { 69L, 150L, 150L }, Names.tagWear(intact));
        assertEquals(0.54, Names.wearLeft(Names.tagWear(intact)), 1e-9);

        NBTTagCompound broken = new NBTTagCompound();
        NBTTagCompound brokenInfi = new NBTTagCompound();
        brokenInfi.setInteger("Damage", 149);
        brokenInfi.setInteger("TotalDurability", 150);
        brokenInfi.setBoolean("Broken", true);
        broken.setTag("InfiTool", brokenInfi);
        assertArrayEquals(new long[] { 150L, 150L, 150L }, Names.tagWear(broken));
        assertEquals(0.0, Names.wearLeft(Names.tagWear(broken)), 1e-9);

        NBTTagCompound brokenWithoutMax = new NBTTagCompound();
        NBTTagCompound minimalBroken = new NBTTagCompound();
        minimalBroken.setBoolean("Broken", true);
        brokenWithoutMax.setTag("InfiTool", minimalBroken);
        assertEquals(0.0, Names.wearLeft(Names.tagWear(brokenWithoutMax)), 1e-9);
    }

    @Test
    void gregTechToolWearStillReadsToolStats() {
        NBTTagCompound root = new NBTTagCompound();
        NBTTagCompound stats = new NBTTagCompound();
        stats.setLong("Damage", 6400L);
        stats.setLong("MaxDamage", 12800L);
        root.setTag("GT.ToolStats", stats);
        assertArrayEquals(new long[] { 6400L, 12800L, 12800L }, Names.tagWear(root));
        assertEquals(0.5, Names.wearLeft(Names.tagWear(root)), 1e-9);
    }
}
