package alu.aiplayer.brain;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class PlatformTest {

    @Test
    void mapsTheSixOfficialBuilds() {
        assertEquals("linux-x64", Platform.id("Linux", "amd64", false));
        assertEquals("linux-x64", Platform.id("Linux", "x86_64", false));
        assertEquals("linux-arm64", Platform.id("Linux", "aarch64", false));
        assertEquals("win-x64", Platform.id("Windows Server 2022", "amd64", false));
        assertEquals("win-arm64", Platform.id("Windows 11", "aarch64", false));
        assertEquals("darwin-x64", Platform.id("Mac OS X", "x86_64", false));
        assertEquals("darwin-arm64", Platform.id("Mac OS X", "aarch64", false));
    }

    @Test
    void everythingElseIsUnsupported() {
        assertNull(Platform.id("Linux", "amd64", true));
        assertNull(Platform.id("Linux", "aarch64", true));
        assertNull(Platform.id("Linux", "i386", false));
        assertNull(Platform.id("Linux", "arm", false));
        assertNull(Platform.id("Linux", "riscv64", false));
        assertNull(Platform.id("FreeBSD", "amd64", false));
        assertNull(Platform.id("SunOS", "x86_64", false));
        assertNull(Platform.id(null, null, false));
        // musl only matters on Linux.
        assertEquals("win-x64", Platform.id("Windows 10", "amd64", true));
    }

    @Test
    void recognisesMuslFromTheProcessMaps() {
        assertTrue(Platform.mapsNameMusl("7f00-7f01 r-xp 00000000 fe:01 123 /lib/ld-musl-x86_64.so.1\n"));
        assertTrue(Platform.mapsNameMusl("7f00-7f01 r-xp 00000000 fe:01 123 /lib/libc.musl-aarch64.so.1\n"));
        assertFalse(Platform.mapsNameMusl("7f00-7f01 r-xp 00000000 fe:01 123 /usr/lib/x86_64-linux-gnu/libc.so.6\n"));
    }
}
