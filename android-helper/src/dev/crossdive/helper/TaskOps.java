package dev.crossdive.helper;

import android.app.ActivityOptions;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.view.Display;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;

/**
 * Activity-task operations used by /app/start, /handoff and /health diagnostics:
 * launch an app on the virtual display, then move that task back to the phone screen for
 * the user to take over (payments, OTP, chat — anything the agent must not touch).
 *
 * Hidden IActivityTaskManager entry points adapted from Mika's shell/ShellService.kt
 * (Apache-2.0, Copyright 2026 wangzan101, commit 7172c91); Java rewrite with the same
 * `am` shell fallbacks.
 */
final class TaskOps {

    private static final int MAX_TASKS = 100;
    private static final int USER_CURRENT = -2; // UserHandle.USER_CURRENT

    private TaskOps() {}

    private static Object taskManager() throws Exception {
        return Sys.staticCall("android.app.ActivityTaskManager", "getService", null);
    }

    private static String opPackage() {
        try {
            if (Sys.context() != null) {
                return Sys.context().getOpPackageName();
            }
        } catch (Throwable ignored) {
            // fall through
        }
        return "com.android.shell";
    }

    private static Class<?> taskInfoClass() throws ClassNotFoundException {
        return Class.forName("android.app.TaskInfo");
    }

    /* ------------------------------------------------------------------ *
     * Task listing
     * ------------------------------------------------------------------ */

    /** All known tasks (any display); returns raw TaskInfo objects, empty on failure. */
    private static List<Object> allTasks() throws Exception {
        Object atm = taskManager();
        Method chosen = null;
        for (Method m : atm.getClass().getMethods()) {
            if (!m.getName().equals("getTasks")) {
                continue;
            }
            int n = m.getParameterTypes().length;
            if (n == 4 && chosen == null) {
                chosen = m;
            } else if (n == 3 && chosen == null) {
                chosen = m;
            }
        }
        if (chosen == null) {
            throw new NoSuchMethodException("IActivityTaskManager.getTasks not found");
        }
        chosen.setAccessible(true);
        Object raw = chosen.getParameterTypes().length == 4
                ? chosen.invoke(atm, Integer.valueOf(MAX_TASKS), Boolean.FALSE, Boolean.FALSE,
                        Integer.valueOf(Display.INVALID_DISPLAY))
                : chosen.invoke(atm, Integer.valueOf(MAX_TASKS), Boolean.FALSE, Boolean.FALSE);
        List<Object> out = new ArrayList<Object>();
        if (raw instanceof List) {
            for (Object item : (List<?>) raw) {
                if (item != null) {
                    out.add(item);
                }
            }
        }
        return out;
    }

    private static List<Object> tasksOn(int displayId) throws Exception {
        Class<?> info = taskInfoClass();
        java.lang.reflect.Field displayField = info.getField("displayId");
        List<Object> out = new ArrayList<Object>();
        for (Object task : allTasks()) {
            try {
                if (displayField.getInt(task) == displayId) {
                    out.add(task);
                }
            } catch (Throwable ignored) {
                // field shape differs on this ROM
            }
        }
        return out;
    }

    static int topTaskId(int displayId) {
        try {
            Class<?> info = taskInfoClass();
            java.lang.reflect.Field idField = info.getField("taskId");
            List<Object> tasks = tasksOn(displayId);
            if (tasks.isEmpty()) {
                return -1;
            }
            return idField.getInt(tasks.get(0));
        } catch (Throwable t) {
            Sys.warn("topTaskId(" + displayId + ") failed", t);
            return -1;
        }
    }

    /** Package name of the top task on a display, or null. */
    static String topPackage(int displayId) {
        try {
            Class<?> info = taskInfoClass();
            List<Object> tasks = tasksOn(displayId);
            if (tasks.isEmpty()) {
                return null;
            }
            Object task = tasks.get(0);
            for (String name : new String[]{"topActivity", "baseActivity"}) {
                try {
                    Object value = info.getField(name).get(task);
                    if (value instanceof ComponentName) {
                        return ((ComponentName) value).getPackageName();
                    }
                } catch (Throwable ignored) {
                    // try the next field
                }
            }
        } catch (Throwable t) {
            Sys.warn("topPackage(" + displayId + ") failed", t);
        }
        return null;
    }

    private static int displayOfTask(int taskId) {
        try {
            Class<?> info = taskInfoClass();
            java.lang.reflect.Field idField = info.getField("taskId");
            java.lang.reflect.Field displayField = info.getField("displayId");
            for (Object task : allTasks()) {
                if (idField.getInt(task) == taskId) {
                    return displayField.getInt(task);
                }
            }
        } catch (Throwable t) {
            Sys.warn("displayOfTask(" + taskId + ") failed", t);
        }
        return -1;
    }

    /* ------------------------------------------------------------------ *
     * Launch
     * ------------------------------------------------------------------ */

    /**
     * Launch `packageName` on `displayId`. Returns the new top task id, or -1 when the
     * task list is unreadable (the launch itself may still have succeeded).
     */
    static int startApp(int displayId, String packageName) throws Exception {
        if (packageName == null || packageName.trim().isEmpty()) {
            throw new IllegalArgumentException("packageName is required");
        }
        String pkg = packageName.trim();
        if (Sys.context() == null) {
            throw new IllegalStateException("no Context available (ActivityThread.systemMain failed)");
        }
        PackageManager pm = Sys.context().getPackageManager();
        Intent intent = pm.getLaunchIntentForPackage(pkg);
        if (intent == null) {
            // Not every package has a launcher entry (e.g. system components); try LEANBACK too.
            intent = pm.getLeanbackLaunchIntentForPackage(pkg);
        }
        if (intent == null) {
            throw new IllegalArgumentException("no launchable activity for package '" + pkg + "'");
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        ComponentName component = intent.getComponent();

        Bundle options = ActivityOptions.makeBasic().setLaunchDisplayId(displayId).toBundle();
        String failure = launchViaTaskManager(intent, options);
        if (failure != null) {
            Sys.warn("startActivityAsUser unavailable (" + failure + "), falling back to am start");
            List<String> args = new ArrayList<String>();
            args.add("am");
            args.add("start");
            args.add("--display");
            args.add(String.valueOf(displayId));
            if (component != null) {
                args.add("-n");
                args.add(component.flattenToShortString());
            } else {
                args.add("-a");
                args.add(Intent.ACTION_MAIN);
                args.add("-c");
                args.add(Intent.CATEGORY_LAUNCHER);
                args.add("-p");
                args.add(pkg);
            }
            Sys.Exec exec = Sys.exec(15000, args.toArray(new String[0]));
            if (exec.code != 0) {
                throw new IllegalStateException("am start exited " + exec.code + ": " + exec.out.trim()
                        + " ; reflection: " + failure);
            }
            String out = exec.out;
            if (out.contains("Error") || out.contains("Exception")) {
                throw new IllegalStateException("am start reported: " + out.trim());
            }
        }
        // Task creation is asynchronous; give the system a moment before reading the list.
        for (int i = 0; i < 10; i++) {
            SystemClockSleep.sleep(80);
            int taskId = topTaskId(displayId);
            if (taskId >= 0) {
                return taskId;
            }
        }
        return -1;
    }

    /** Returns null when the hidden API call succeeded, otherwise the failure description. */
    private static String launchViaTaskManager(Intent intent, Bundle options) {
        try {
            Object atm = taskManager();
            Method start = null;
            for (Method m : atm.getClass().getMethods()) {
                if (m.getName().equals("startActivityAsUser") && m.getParameterTypes().length == 12) {
                    start = m;
                    break;
                }
            }
            if (start == null) {
                return "startActivityAsUser(int x12) not found";
            }
            start.setAccessible(true);
            // (caller, callingPackage, callingFeatureId, intent, resolvedType, resultTo,
            //  resultWho, requestCode, flags, profilerInfo, options, userId)
            Object result = start.invoke(atm, null, opPackage(), null, intent, null, null, null,
                    Integer.valueOf(0), Integer.valueOf(0), null, options, Integer.valueOf(USER_CURRENT));
            int code = result instanceof Number ? ((Number) result).intValue() : 0;
            if (code < 0) {
                return "startActivityAsUser returned " + code;
            }
            return null;
        } catch (Throwable t) {
            return Sys.describe(t);
        }
    }

    /* ------------------------------------------------------------------ *
     * Handoff
     * ------------------------------------------------------------------ */

    /**
     * Move the virtual display's top task onto the phone's main display and bring it to the
     * front, so the user can finish the job themselves.
     *
     * @return the moved task id
     */
    static int handoff(int displayId, String originPackage) {
        if (displayId < 0) {
            throw new IllegalStateException("no virtual display to hand off from");
        }
        int taskId = topTaskId(displayId);
        if (taskId < 0) {
            throw new IllegalStateException("no task is running on the virtual display");
        }
        String moveError = moveToDisplay(taskId, Display.DEFAULT_DISPLAY);
        if (moveError != null) {
            throw new IllegalStateException("could not move task " + taskId + " to the phone screen: " + moveError);
        }
        String frontError = moveToFront(taskId);
        if (frontError != null) {
            Sys.warn("moveTaskToFront failed (" + frontError + "); task is on the main display but may be behind");
        }
        return taskId;
    }

    private static String moveToDisplay(int taskId, int displayId) {
        try {
            Object atm = taskManager();
            Method move = Sys.findMethodExact(atm, "moveRootTaskToDisplay", int.class, int.class);
            if (move == null) {
                throw new NoSuchMethodException("moveRootTaskToDisplay");
            }
            move.invoke(atm, Integer.valueOf(taskId), Integer.valueOf(displayId));
            return null;
        } catch (Throwable t) {
            Sys.warn("moveRootTaskToDisplay unavailable, falling back to `am display move-stack`", t);
            Sys.Exec exec = Sys.exec(15000, "am", "display", "move-stack",
                    String.valueOf(taskId), String.valueOf(displayId));
            if (exec.code != 0) {
                return "am display move-stack exited " + exec.code + ": " + exec.out.trim();
            }
            return null;
        }
    }

    private static String moveToFront(int taskId) {
        try {
            Object atm = taskManager();
            Method front = null;
            for (Method m : atm.getClass().getMethods()) {
                if (m.getName().equals("moveTaskToFront") && m.getParameterTypes().length == 5) {
                    front = m;
                    break;
                }
            }
            if (front == null) {
                throw new NoSuchMethodException("moveTaskToFront(int x5)");
            }
            front.setAccessible(true);
            front.invoke(atm, null, opPackage(), Integer.valueOf(taskId), Integer.valueOf(0), null);
            return null;
        } catch (Throwable t) {
            return Sys.describe(t);
        }
    }

    /** Small helper so this file does not depend on android.os.SystemClock directly. */
    private static final class SystemClockSleep {
        static void sleep(long ms) {
            android.os.SystemClock.sleep(ms);
        }
    }
}
