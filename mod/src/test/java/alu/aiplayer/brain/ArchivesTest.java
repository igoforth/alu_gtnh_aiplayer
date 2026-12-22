package alu.aiplayer.brain;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.Map;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ArchivesTest {

    @TempDir
    Path tmp;

    private static byte[] big() {
        byte[] data = new byte[70_000];
        for (int i = 0; i < data.length; i++) data[i] = (byte) (i * 31);
        return data;
    }

    @Test
    void tarWritesOnlyTheEntryAskedFor() throws IOException {
        byte[] node = big();
        byte[] archive = Fixtures.tarGz(
            Fixtures.tarEntry("node-v1/README.md", '0', Fixtures.utf8("read me")),
            Fixtures.tarEntry("node-v1/bin/", '5', new byte[0]),
            Fixtures.tarEntry("node-v1/bin/node", '0', node),
            Fixtures.tarEntry("node-v1/bin/npm", '2', new byte[0]));
        File dest = tmp.resolve("node")
            .toFile();
        assertTrue(TarGz.extractEntry(new ByteArrayInputStream(archive), "node-v1/bin/node", dest, 1 << 20));
        assertArrayEquals(node, Files.readAllBytes(dest.toPath()));
        assertArrayEquals(new String[] { "node" }, tmp.toFile()
            .list());
    }

    @Test
    void tarReportsAMissingEntry() throws IOException {
        byte[] archive = Fixtures.tarGz(Fixtures.tarEntry("a/b", '0', Fixtures.utf8("x")));
        File dest = tmp.resolve("out")
            .toFile();
        assertFalse(TarGz.extractEntry(new ByteArrayInputStream(archive), "a/c", dest, 100));
        assertFalse(dest.exists());
    }

    @Test
    void tarReadsLongNames() throws IOException {
        StringBuilder dir = new StringBuilder();
        while (dir.length() < 150) dir.append("a-long-directory-name/");
        String name = dir + "node";
        // GNU: an 'L' record holds the name. pax: an 'x' record holds "len path=name\n".
        String record = " path=" + name + "\n";
        int length = record.length() + 1;
        while (String.valueOf(length)
            .length() + record.length() != length) length++;
        byte[] gnu = Fixtures.tarGz(
            Fixtures.tarEntry("././@LongLink", 'L', Fixtures.utf8(name + "\0")),
            Fixtures.tarEntry("truncated", '0', Fixtures.utf8("gnu")));
        byte[] pax = Fixtures.tarGz(
            Fixtures.tarEntry("PaxHeader/node", 'x', Fixtures.utf8(length + record)),
            Fixtures.tarEntry("truncated", '0', Fixtures.utf8("pax")));
        File dest = tmp.resolve("out")
            .toFile();
        assertTrue(TarGz.extractEntry(new ByteArrayInputStream(gnu), name, dest, 100));
        assertEquals("gnu", new String(Files.readAllBytes(dest.toPath()), "UTF-8"));
        assertTrue(TarGz.extractEntry(new ByteArrayInputStream(pax), name, dest, 100));
        assertEquals("pax", new String(Files.readAllBytes(dest.toPath()), "UTF-8"));
    }

    @Test
    void tarRefusesUnsafeNamesLinksAndOversizedEntries() throws IOException {
        byte[] archive = Fixtures.tarGz(
            Fixtures.tarEntry("pkg/link", '2', new byte[0]),
            Fixtures.tarEntry("pkg/file", '0', big()));
        File dest = tmp.resolve("out")
            .toFile();
        for (String unsafe : new String[] { "../etc/passwd", "/etc/passwd", "a/../../b", "a\\b", "C:/x", "" }) {
            assertThrows(
                IOException.class,
                () -> TarGz.extractEntry(new ByteArrayInputStream(archive), unsafe, dest, 100),
                unsafe);
        }
        assertThrows(
            IOException.class,
            () -> TarGz.extractEntry(new ByteArrayInputStream(archive), "pkg/link", dest, 100));
        assertThrows(
            IOException.class,
            () -> TarGz.extractEntry(new ByteArrayInputStream(archive), "pkg/file", dest, 100));
        assertFalse(dest.exists());
    }

    @Test
    void tarRefusesADamagedHeader() throws IOException {
        byte[] entry = Fixtures.tarEntry("a", '0', Fixtures.utf8("x"));
        entry[0] = 'b';
        byte[] archive = Fixtures.tarGz(entry);
        assertThrows(
            IOException.class,
            () -> TarGz.extractEntry(
                new ByteArrayInputStream(archive),
                "b",
                tmp.resolve("out")
                    .toFile(),
                100));
    }

    @Test
    void zipUnpacksATree() throws IOException {
        Map<String, byte[]> entries = new LinkedHashMap<>();
        entries.put("src/", new byte[0]);
        entries.put("src/main.ts", Fixtures.utf8("console.log(1)"));
        entries.put("node_modules/dep/index.js", big());
        File dir = tmp.resolve("brain")
            .toFile();
        assertEquals(2, ZipFiles.extractAll(new ByteArrayInputStream(Fixtures.zip(entries)), dir, 1 << 20, 10));
        assertEquals("console.log(1)", new String(Files.readAllBytes(new File(dir, "src/main.ts").toPath()), "UTF-8"));
        assertArrayEquals(big(), Files.readAllBytes(new File(dir, "node_modules/dep/index.js").toPath()));
    }

    @Test
    void zipRefusesEntriesThatLeaveTheDirectory() throws IOException {
        String[] unsafe = { "../evil", "a/../../evil", "/evil", "a\\..\\evil", "C:/evil", "a//evil" };
        for (int i = 0; i < unsafe.length; i++) {
            Map<String, byte[]> entries = new LinkedHashMap<>();
            entries.put("ok.txt", Fixtures.utf8("ok"));
            entries.put(unsafe[i], Fixtures.utf8("evil"));
            byte[] zip = Fixtures.zip(entries);
            File dir = tmp.resolve("brain")
                .resolve("case" + i)
                .toFile();
            IOException e = assertThrows(
                IOException.class,
                () -> ZipFiles.extractAll(new ByteArrayInputStream(zip), dir, 1 << 20, 10),
                unsafe[i]);
            assertTrue(
                e.getMessage()
                    .startsWith("unsafe path in archive"),
                e.getMessage());
            assertArrayEquals(new String[] { "ok.txt" }, dir.list(), unsafe[i]);
        }
        assertArrayEquals(new String[] { "brain" }, tmp.toFile()
            .list());
    }

    @Test
    void zipRefusesTooMuch() throws IOException {
        Map<String, byte[]> entries = new LinkedHashMap<>();
        entries.put("a", big());
        entries.put("b", big());
        byte[] zip = Fixtures.zip(entries);
        assertThrows(
            IOException.class,
            () -> ZipFiles.extractAll(
                new ByteArrayInputStream(zip),
                tmp.resolve("x")
                    .toFile(),
                100_000,
                10));
        assertThrows(
            IOException.class,
            () -> ZipFiles.extractAll(
                new ByteArrayInputStream(zip),
                tmp.resolve("y")
                    .toFile(),
                1 << 20,
                1));
    }

    @Test
    void zipWritesOneEntry() throws IOException {
        Map<String, byte[]> entries = new LinkedHashMap<>();
        entries.put("node-v1-win-x64/npm.cmd", Fixtures.utf8("npm"));
        entries.put("node-v1-win-x64/node.exe", big());
        File zip = tmp.resolve("node.zip")
            .toFile();
        Files.write(zip.toPath(), Fixtures.zip(entries));
        File dest = tmp.resolve("node.exe")
            .toFile();
        assertTrue(ZipFiles.extractEntry(zip, "node-v1-win-x64/node.exe", dest, 1 << 20));
        assertArrayEquals(big(), Files.readAllBytes(dest.toPath()));
        assertFalse(
            ZipFiles.extractEntry(
                zip,
                "node-v1-win-x64/missing.exe",
                tmp.resolve("m")
                    .toFile(),
                100));
        assertThrows(
            IOException.class,
            () -> ZipFiles.extractEntry(
                zip,
                "../node.exe",
                tmp.resolve("n")
                    .toFile(),
                100));
    }
}
