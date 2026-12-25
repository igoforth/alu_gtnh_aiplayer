package alu.aiplayer.util;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;

import org.junit.jupiter.api.Test;

class ReflectTest {

    /** Stands for a class of another mod that is not installed. */
    public static class Missing {}

    /** Stands for a class of a mod that is installed, one of whose methods names a class of the missing one. */
    public static class Integration {

        public Missing other() {
            return null;
        }

        public int answer() {
            return 42;
        }
    }

    /** Loads {@link Integration} itself and finds no {@link Missing}, counting how often it is asked for it. */
    private static final class WithoutTheOtherMod extends ClassLoader {

        int asked;

        WithoutTheOtherMod() {
            super(ReflectTest.class.getClassLoader());
        }

        @Override
        protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
            if (name.equals(Missing.class.getName())) {
                asked++;
                throw new ClassNotFoundException(name);
            }
            if (!name.equals(Integration.class.getName())) return super.loadClass(name, resolve);
            Class<?> known = findLoadedClass(name);
            if (known != null) return known;
            try (InputStream in = getParent().getResourceAsStream(name.replace('.', '/') + ".class")) {
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                for (int b; (b = in.read()) >= 0;) bytes.write(b);
                return defineClass(name, bytes.toByteArray(), 0, bytes.size());
            } catch (IOException e) {
                throw new ClassNotFoundException(name, e);
            }
        }
    }

    @Test
    void anObjectHasThePublicMethodsOfItsClass() {
        assertTrue(Reflect.has(new Integration(), "answer"));
        assertFalse(Reflect.has(new Integration(), "question"));
    }

    @Test
    void aClassThatNamesAMissingClassHasNoMethodsAndIsAskedOnce() throws Exception {
        WithoutTheOtherMod loader = new WithoutTheOtherMod();
        Object on = loader.loadClass(Integration.class.getName()).getConstructor().newInstance();
        assertThrows(NoClassDefFoundError.class, () -> on.getClass().getMethod("answer"));
        int before = loader.asked;
        assertFalse(Reflect.has(on, "answer"));
        int asked = loader.asked;
        assertTrue(asked > before, "a lookup asks for the missing class");
        assertFalse(Reflect.has(on, "answer"));
        assertEquals(asked, loader.asked);
    }
}
