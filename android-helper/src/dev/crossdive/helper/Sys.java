package dev.crossdive.helper;

import android.content.Context;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.lang.reflect.Method;
import java.util.concurrent.TimeUnit;

/**
 * Process-level plumbing for running inside `app_process` as the shell user (uid 2000):
 * a Context without an APK, reflection helpers, and bounded shell command execution.
 *
 * The virtual-display / input-injection approach is adapted from Mika's
 * app/src/main/java/.../shell/ShellService.kt (Apache License 2.0, Copyright 2026
 * wangzan101, commit 7172c91); everything below is an independent Java rewrite.
 */
final class Sys {

    static final String TAG = "CrossDiveHelper";

    /** Result of one `sh -c` style command. */
    static final class Exec {
        final int code;
        final String out;

        Exec(int code, String out) {
            this.code = code;
            this.out = out;
        }
    }

    /** Raw system-scoped context from ActivityThread (package name "android"). */
    private static Context context;
    /** Same context, but reporting the package that owns this uid (uid 2000 -> com.android.shell). */
    private static Context appContext;

    private Sys() {}

    /* ------------------------------------------------------------------ *
     * Logging (app_process has no logcat writer, so mirror to stderr)
     * ------------------------------------------------------------------ */

    static void log(String msg) {
        System.err.println("I/" + TAG + ": " + msg);
    }

    static void warn(String msg) {
        System.err.println("W/" + TAG + ": " + msg);
    }

    static void warn(String msg, Throwable t) {
        System.err.println("W/" + TAG + ": " + msg + " -> " + describe(t));
    }

    /** One-line "what actually went wrong", including the ROM's own message. */
    static String describe(Throwable t) {
        if (t == null) {
            return "(no throwable)";
        }
        Throwable cause = t;
        if (cause instanceof java.lang.reflect.InvocationTargetException
                && ((java.lang.reflect.InvocationTargetException) cause).getTargetException() != null) {
            cause = ((java.lang.reflect.InvocationTargetException) cause).getTargetException();
        }
        String name = cause.getClass().getName();
        String msg = cause.getMessage();
        return msg == null || msg.isEmpty() ? name : name + ": " + msg;
    }

    /* ------------------------------------------------------------------ *
     * Context
     * ------------------------------------------------------------------ */

    static Context context() {
        return appContext != null ? appContext : context;
    }

    static Context rawContext() {
        return context;
    }

    /**
     * `app_process` starts with no Application/Context. ActivityThread.systemMain() builds
     * one system-scoped context (same trick scrcpy-server uses) which is enough for
     * DisplayManager / ClipboardManager / PackageManager calls made as uid 2000.
     */
    static Context initContext() {
        if (context != null) {
            return context;
        }
        // ActivityThread builds its H handler on the calling thread, so the main looper must
        // exist first ("Can't create handler inside thread ... that has not called
        // Looper.prepare()"). app_process never prepares it for us.
        try {
            Class<?> looper = Class.forName("android.os.Looper");
            looper.getMethod("prepareMainLooper").invoke(null);
        } catch (Throwable t) {
            warn("prepareMainLooper failed (continuing)", t);
        }
        String[] attempts = {"systemMain", "currentActivityThread"};
        Throwable last = null;
        for (String attempt : attempts) {
            try {
                Class<?> activityThread = Class.forName("android.app.ActivityThread");
                Object thread;
                if ("systemMain".equals(attempt)) {
                    Method systemMain = activityThread.getMethod("systemMain");
                    thread = systemMain.invoke(null);
                } else {
                    thread = activityThread.getMethod(attempt).invoke(null);
                }
                if (thread == null) {
                    last = new IllegalStateException("ActivityThread." + attempt + "() returned null");
                    warn("context attempt '" + attempt + "' failed: returned null");
                    continue;
                }
                Object ctx = activityThread.getMethod("getSystemContext").invoke(thread);
                if (ctx instanceof Context) {
                    context = (Context) ctx;
                    appContext = new ShellContext(context, uidPackageName());
                    log("context ready via ActivityThread." + attempt + " (raw package "
                            + context.getPackageName() + ", caller package "
                            + appContext.getPackageName() + ", uid " + android.os.Process.myUid() + ")");
                    return appContext;
                }
                last = new IllegalStateException("getSystemContext returned " + ctx);
                warn("context attempt '" + attempt + "' failed: getSystemContext -> " + ctx);
            } catch (Throwable t) {
                last = t;
                warn("context attempt '" + attempt + "' failed", t);
            }
        }
        warn("context unavailable", last);
        return null;
    }

    /**
     * Name of the package that owns this process' uid. The framework rejects cross-package
     * binder calls (DisplayManagerService: "packageName must match the calling uid"), so this
     * has to be the real owner ("com.android.shell" for uid 2000), not "android".
     */
    static String uidPackageName() {
        int uid = android.os.Process.myUid();
        try {
            if (context != null) {
                String[] names = context.getPackageManager().getPackagesForUid(uid);
                if (names != null && names.length > 0 && names[0] != null) {
                    return names[0];
                }
            }
        } catch (Throwable t) {
            warn("getPackagesForUid(" + uid + ") failed", t);
        }
        return "com.android.shell";
    }

    /* ------------------------------------------------------------------ *
     * Clipboard (raw IClipboard binder, signed with the uid-owning package)
     * ------------------------------------------------------------------ */

    private static Object clipboardService;

    /**
     * IClipboard binder. ClipboardManager is not used: its constructor signature changed
     * (`ClipboardManager(Context, Handler)` on API 35) and it would still sign calls with the
     * system context's package ("android"), which the clipboard service rejects with
     * "Package android does not belong to 2000".
     */
    static synchronized Object clipboardService() throws Exception {
        if (clipboardService != null) {
            return clipboardService;
        }
        Object binder = staticCall("android.os.ServiceManager", "getService",
                new Class<?>[]{String.class}, "clipboard");
        if (binder == null) {
            throw new IllegalStateException("ServiceManager.getService(\"clipboard\") returned null");
        }
        Class<?> stub = Class.forName("android.content.IClipboard$Stub");
        clipboardService = stub.getMethod("asInterface", android.os.IBinder.class).invoke(null, binder);
        return clipboardService;
    }

    /**
     * Calls a clipboard binder method, filling arguments from its real signature so the same
     * code works across the 2..5 argument variants: ClipData first, then callingPackage,
     * attributionTag, userId (-2 = USER_CURRENT) and deviceId (0 = DEVICE_ID_DEFAULT).
     */
    static Object clipboardCall(String name, android.content.ClipData clip) throws Exception {
        Object service = clipboardService();
        String opPackage = context().getOpPackageName();
        Exception lastError = null;
        for (java.lang.reflect.Method m : service.getClass().getMethods()) {
            if (!m.getName().equals(name)) {
                continue;
            }
            Class<?>[] types = m.getParameterTypes();
            if (clip != null && (types.length == 0 || types[0] != android.content.ClipData.class)) {
                continue;
            }
            Object[] args = new Object[types.length];
            int stringIndex = 0;
            int intIndex = 0;
            boolean usable = true;
            for (int i = 0; i < types.length; i++) {
                Class<?> t = types[i];
                if (t == android.content.ClipData.class) {
                    args[i] = clip;
                } else if (t == String.class) {
                    args[i] = stringIndex++ == 0 ? opPackage : null; // package, attributionTag
                } else if (t == int.class) {
                    args[i] = Integer.valueOf(intIndex++ == 0 ? -2 : 0); // userId, deviceId
                } else if (t == long.class) {
                    args[i] = Long.valueOf(0L);
                } else {
                    usable = false;
                    break;
                }
            }
            if (!usable) {
                continue;
            }
            try {
                m.setAccessible(true);
                return m.invoke(service, args);
            } catch (Exception e) {
                lastError = e;
            }
        }
        if (lastError != null) {
            throw lastError;
        }
        throw new NoSuchMethodException("IClipboard." + name + " (no usable overload)");
    }

    static String clipboardText() {
        try {
            android.content.ClipData clip = (android.content.ClipData) clipboardCall("getPrimaryClip", null);
            if (clip == null || clip.getItemCount() == 0) {
                return null;
            }
            CharSequence cs = clip.getItemAt(0).getText();
            return cs == null ? null : cs.toString();
        } catch (Throwable t) {
            warn("clipboard read failed", t);
            return null;
        }
    }

    /* ------------------------------------------------------------------ *
     * Command execution
     * ------------------------------------------------------------------ */

    /** Run a command with a hard timeout; never throws, exit code -1 means timeout/start failure. */
    static Exec exec(long timeoutMs, String... cmd) {
        Process process = null;
        try {
            process = new ProcessBuilder(cmd).redirectErrorStream(true).start();
            final InputStream in = process.getInputStream();
            final ByteArrayOutputStream buf = new ByteArrayOutputStream();
            final Process proc = process;
            Thread reader = new Thread(new Runnable() {
                @Override
                public void run() {
                    byte[] chunk = new byte[4096];
                    try {
                        int n;
                        while ((n = in.read(chunk)) > 0) {
                            if (buf.size() < 64 * 1024) {
                                buf.write(chunk, 0, Math.min(n, 64 * 1024 - buf.size()));
                            }
                        }
                    } catch (Throwable ignored) {
                        // process torn down
                    }
                }
            }, "crossdive-exec-reader");
            reader.setDaemon(true);
            reader.start();
            boolean done = process.waitFor(timeoutMs, TimeUnit.MILLISECONDS);
            if (!done) {
                proc.destroyForcibly();
                return new Exec(-1, buf.toString());
            }
            reader.join(500);
            return new Exec(process.exitValue(), buf.toString());
        } catch (Throwable t) {
            warn("exec failed: " + join(cmd), t);
            if (process != null) {
                process.destroyForcibly();
            }
            return new Exec(-1, "");
        }
    }

    static String join(String... parts) {
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < parts.length; i++) {
            if (i > 0) {
                b.append(' ');
            }
            b.append(parts[i]);
        }
        return b.toString();
    }

    /* ------------------------------------------------------------------ *
     * Reflection helpers
     * ------------------------------------------------------------------ */

    static Object staticCall(String className, String method, Class<?>[] types, Object... args) throws Exception {
        Class<?> cls = Class.forName(className);
        Method m = types == null ? cls.getMethod(method) : cls.getMethod(method, types);
        m.setAccessible(true);
        return m.invoke(null, args == null ? new Object[0] : args);
    }

    static Object invoke(Object target, String method, Class<?>[] types, Object... args) throws Exception {
        Method m = types == null
                ? target.getClass().getMethod(method)
                : target.getClass().getMethod(method, types);
        m.setAccessible(true);
        return m.invoke(target, args == null ? new Object[0] : args);
    }

    /** First method on the class (own or inherited) matching name and parameter count. */
    static Method findMethod(Object target, String name, int paramCount) {
        Method[] all = target.getClass().getMethods();
        for (Method m : all) {
            if (m.getName().equals(name) && m.getParameterTypes().length == paramCount) {
                m.setAccessible(true);
                return m;
            }
        }
        return null;
    }

    static Method findMethodExact(Object target, String name, Class<?>... types) {
        try {
            Method m = target.getClass().getMethod(name, types);
            m.setAccessible(true);
            return m;
        } catch (Throwable t) {
            return null;
        }
    }

    static Object getField(Object target, String name) throws Exception {
        java.lang.reflect.Field f = target.getClass().getField(name);
        f.setAccessible(true);
        return f.get(target);
    }

    static int getIntField(Object target, String name) throws Exception {
        return ((Number) getField(target, name)).intValue();
    }
}
