package alu.aiplayer.util;

import java.lang.reflect.AccessibleObject;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Another mod's objects, worked by the names of their members, for mods this one is not compiled against. Each member
 * is looked up once per class and kept: the lookup is by far the slowest part of a reflective call.
 */
public final class Reflect {

    private Reflect() {}

    private static final Map<Class<?>, Map<String, AccessibleObject>> KNOWN = new ConcurrentHashMap<>();

    private static final Map<Class<?>, Set<String>> ABSENT = new ConcurrentHashMap<>();

    private interface Find {

        AccessibleObject find() throws ReflectiveOperationException;
    }

    private static AccessibleObject known(Class<?> c, String key, Find find) throws ReflectiveOperationException {
        Map<String, AccessibleObject> members = KNOWN.get(c);
        if (members == null) members = KNOWN.computeIfAbsent(c, k -> new ConcurrentHashMap<>());
        AccessibleObject m = members.get(key);
        if (m == null) {
            m = find.find();
            m.setAccessible(true);
            members.put(key, m);
        }
        return m;
    }

    /** A class by name; it must have these public members, a method without parameters written as {@code name()}. */
    public static Class<?> type(String name, String... members) throws ReflectiveOperationException {
        Class<?> c = Class.forName(name);
        for (String m : members) {
            if (m.endsWith("()")) method(c, m.substring(0, m.length() - 2));
            else c.getField(m);
        }
        return c;
    }

    /** A public method of the class, its superclasses or its interfaces. */
    public static Method method(Class<?> c, String name, Class<?>... parameters) throws ReflectiveOperationException {
        String key = parameters.length == 0 ? name + "()" : name + Arrays.toString(parameters);
        return (Method) known(c, key, () -> c.getMethod(name, parameters));
    }

    /** Whether the object has a public method of that name without parameters; the answer is kept too. */
    public static boolean has(Object on, String method) {
        Set<String> absent = ABSENT.get(on.getClass());
        return (absent == null || !absent.contains(method)) && look(on.getClass(), method);
    }

    private static boolean look(Class<?> c, String method) {
        try {
            known(c, method, () -> c.getMethod(method));
            return true;
        } catch (Exception | LinkageError e) {
            // A class whose methods name a class that is not installed cannot be asked for any of them.
            ABSENT.computeIfAbsent(c, k -> ConcurrentHashMap.newKeySet()).add(method);
            return false;
        }
    }

    /** What a public method without parameters answers. */
    @SuppressWarnings("unchecked")
    public static <T> T call(Object on, String method) throws ReflectiveOperationException {
        return (T) ((Method) known(on.getClass(), method, () -> on.getClass().getMethod(method))).invoke(on);
    }

    /** The same through a class or interface the object is known to have, whose own members alone are looked through. */
    @SuppressWarnings("unchecked")
    public static <T> T call(Class<?> as, Object on, String method) throws ReflectiveOperationException {
        return (T) ((Method) known(as, method, () -> as.getMethod(method))).invoke(on);
    }

    /** A field's value: the public field of that name, else the nearest one up the class chain that is not public. */
    @SuppressWarnings("unchecked")
    public static <T> T field(Object on, String name) throws ReflectiveOperationException {
        return (T) ((Field) known(on.getClass(), "." + name, () -> anyField(on.getClass(), name))).get(on);
    }

    /** A static field's value: public, or of the class itself. */
    @SuppressWarnings("unchecked")
    public static <T> T constant(Class<?> c, String name) throws ReflectiveOperationException {
        return (T) ((Field) known(c, "." + name, () -> anyField(c, name))).get(null);
    }

    private static Field anyField(Class<?> of, String name) throws NoSuchFieldException {
        try {
            return of.getField(name);
        } catch (NoSuchFieldException notPublic) {
            for (Class<?> c = of; c != null; c = c.getSuperclass()) {
                try {
                    return c.getDeclaredField(name);
                } catch (NoSuchFieldException keepLooking) {}
            }
            throw notPublic;
        }
    }

    /** What {@code read} gives, or {@code def} when it fails in any way. */
    public static <T> T or(T def, Callable<T> read) {
        try {
            return read.call();
        } catch (Throwable t) {
            return def;
        }
    }
}
