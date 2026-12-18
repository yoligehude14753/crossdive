package dev.crossdive.helper;

import android.content.ClipData;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/**
 * Touch / key / text injection scoped to our own virtual display.
 *
 * Every event is stamped with the display id (`InputEvent.setDisplayId`) before going
 * through `InputManagerGlobal.injectInputEvent`, so nothing leaks onto the user's screen;
 * a failed or ambiguous dispatch must never be replayed through `input(1)`.
 *
 * Technique adapted from Mika's shell/ShellService.kt (Apache-2.0, Copyright 2026
 * wangzan101, commit 7172c91): tap/stroke key-event construction, the
 * KeyCharacterMap ASCII path and Clipboard+Ctrl-V path for non-ASCII text.
 */
final class Injector {

    private static final long TAP_MS = 50L;
    private static final int STROKE_DEFAULT_MS = 300;
    private static final int STROKE_STEP_MS = 16;
    static final String INPUT_MODE = "wait-for-result";
    private static final int INJECT_MODE_WAIT_FOR_RESULT = 1;
    private static final int VIRTUAL_KEYBOARD = -1; // KeyCharacterMap.VIRTUAL_KEYBOARD

    /** Keys that would hit the user's own device state instead of the virtual display. */
    private static final Set<Integer> BLOCKED_KEYS = new HashSet<Integer>(Arrays.asList(
            KeyEvent.KEYCODE_POWER,        // 26
            KeyEvent.KEYCODE_VOLUME_UP,    // 24
            KeyEvent.KEYCODE_VOLUME_DOWN,  // 25
            KeyEvent.KEYCODE_VOLUME_MUTE,  // 164
            KeyEvent.KEYCODE_CAMERA,       // 27
            KeyEvent.KEYCODE_SLEEP,        // 223
            KeyEvent.KEYCODE_WAKEUP        // 224
    ));

    private Injector() {}

    /* ------------------------------------------------------------------ *
     * Input event plumbing
     * ------------------------------------------------------------------ */

    private static Object inputManager;

    private static Object inputManager() throws Exception {
        if (inputManager != null) {
            return inputManager;
        }
        Object manager = null;
        try {
            // API 34+: the singleton moved out of InputManager
            manager = Sys.staticCall("android.hardware.input.InputManagerGlobal", "getInstance", null);
        } catch (Throwable ignored) {
            // fall through
        }
        if (manager == null) {
            manager = Sys.staticCall("android.hardware.input.InputManager", "getInstance", null);
        }
        inputManager = manager;
        return manager;
    }

    /** A null return means the dispatcher accepted this event, not that the app acted. */
    private static String inject(InputEvent event, int displayId) {
        if (displayId <= 0) return "invalid virtual display id " + displayId;
        try {
            Method setDisplayId;
            try {
                setDisplayId = event.getClass().getMethod("setDisplayId", int.class);
            } catch (NoSuchMethodException missing) {
                setDisplayId = event.getClass().getDeclaredMethod("setDisplayId", int.class);
                setDisplayId.setAccessible(true);
            }
            setDisplayId.invoke(event, displayId);
        } catch (Exception e) {
            return "cannot target virtual display " + displayId + ": " + Sys.describe(e);
        }
        try {
            Object manager = inputManager();
            Method dispatch = Sys.findMethodExact(manager, "injectInputEvent", InputEvent.class, int.class);
            if (dispatch == null) throw new NoSuchMethodException("injectInputEvent(InputEvent,int)");
            Object result = dispatch.invoke(manager, event, INJECT_MODE_WAIT_FOR_RESULT);
            return Boolean.TRUE.equals(result) ? null
                    : "InputDispatcher did not confirm injection on display " + displayId
                      + " (injectInputEvent returned " + result + ")";
        } catch (Exception e) {
            return "InputDispatcher injection failed on display " + displayId + ": " + Sys.describe(e);
        }
    }

    private static String touch(int displayId, long start, int action, int x, int y) {
        MotionEvent event = MotionEvent.obtain(start, SystemClock.uptimeMillis(), action, x, y, 0);
        try {
            event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            return inject(event, displayId);
        } finally {
            event.recycle();
        }
    }

    static synchronized String tap(int displayId, int x, int y) {
        return stroke(displayId, x, y, x, y, TAP_MS, 1);
    }

    static synchronized String swipe(int displayId, int x1, int y1, int x2, int y2, int durationMs) {
        int duration = durationMs > 0 ? Math.min(durationMs, 10000) : STROKE_DEFAULT_MS;
        return stroke(displayId, x1, y1, x2, y2, duration, Math.max(2, duration / STROKE_STEP_MS));
    }

    private static String stroke(int displayId, int x1, int y1, int x2, int y2, long duration, int steps) {
        long start = SystemClock.uptimeMillis();
        for (int i = 0; i <= steps; i++) {
            float t = i / (float) steps;
            int x = Math.round(x1 + (x2 - x1) * t);
            int y = Math.round(y1 + (y2 - y1) * t);
            long wait = start + (long) (duration * t) - SystemClock.uptimeMillis();
            if (wait > 0) SystemClock.sleep(wait);
            int action = i == 0 ? MotionEvent.ACTION_DOWN
                    : (i == steps ? MotionEvent.ACTION_UP : MotionEvent.ACTION_MOVE);
            String error = touch(displayId, start, action, x, y);
            if (error != null) {
                String cancel = i == 0 ? null : touch(displayId, start, MotionEvent.ACTION_CANCEL, x, y);
                return MotionEvent.actionToString(action) + ": " + error
                        + (cancel == null ? "" : "; cancel failed: " + cancel);
            }
        }
        return null;
    }

    static synchronized String key(int displayId, int keyCode) {
        if (BLOCKED_KEYS.contains(Integer.valueOf(keyCode))) {
            return "keyCode " + keyCode + " affects the physical device (power/volume/camera/sleep) "
                    + "and is not injected into the virtual display";
        }
        KeyEvent down = key(SystemClock.uptimeMillis(), KeyEvent.ACTION_DOWN, keyCode, 0);
        return sendKeys(displayId, new KeyEvent[] {down, KeyEvent.changeAction(down, KeyEvent.ACTION_UP)});
    }

    /** Release only keys whose DOWN succeeded. Never retype a partially dispatched string. */
    private static String sendKeys(int displayId, KeyEvent[] events) {
        ArrayList<Integer> held = new ArrayList<>();
        for (int i = 0; i < events.length; i++) {
            KeyEvent event = KeyEvent.changeTimeRepeat(events[i], SystemClock.uptimeMillis(), 0);
            String error = inject(event, displayId);
            if (error != null) {
                String failure = "key event " + (i + 1) + "/" + events.length + ": " + error;
                for (int j = held.size() - 1; j >= 0; j--) {
                    KeyEvent up = key(event.getDownTime(), KeyEvent.ACTION_UP, held.get(j), 0);
                    String cleanup = inject(KeyEvent.changeFlags(up, up.getFlags() | KeyEvent.FLAG_CANCELED), displayId);
                    if (cleanup != null) failure += "; release failed: " + cleanup;
                }
                return failure;
            }
            Integer code = event.getKeyCode();
            if (event.getAction() == KeyEvent.ACTION_DOWN) held.add(code);
            if (event.getAction() == KeyEvent.ACTION_UP) held.remove(code);
        }
        return null;
    }

    /* ------------------------------------------------------------------ *
     * Text
     * ------------------------------------------------------------------ */

    /**
     * ASCII goes through KeyCharacterMap (real key events, no clipboard touched).
     * Anything else (Chinese / emoji) goes through the clipboard + Ctrl-V route, with the
     * user's previous clipboard restored afterwards.
     */
    static synchronized String type(int displayId, String text) {
        if (text == null || text.isEmpty()) {
            return "text is empty";
        }
        if (text.length() > 2000) {
            return "text too long (" + text.length() + " > 2000)";
        }
        if (isAscii(text)) {
            KeyEvent[] events = null;
            try {
                events = KeyCharacterMap.load(VIRTUAL_KEYBOARD).getEvents(text.toCharArray());
            } catch (Exception e) {
                Sys.warn("KeyCharacterMap unavailable before dispatch", e);
            }
            if (events != null && events.length > 0) return sendKeys(displayId, events);
        }
        return paste(displayId, text);
    }

    private static boolean isAscii(String text) {
        for (int i = 0; i < text.length(); i++) {
            if (text.charAt(i) >= 128) {
                return false;
            }
        }
        return true;
    }

    private static String paste(int displayId, String text) {
        ClipData prior = null;
        boolean readable = false;
        try {
            prior = (ClipData) Sys.clipboardCall("getPrimaryClip", null);
            readable = true;
        } catch (Throwable t) {
            Sys.warn("clipboard read failed (previous content cannot be restored)", t);
        }
        ClipData ours = ClipData.newPlainText("crossdive", text);
        try {
            Sys.clipboardCall("setPrimaryClip", ours);
        } catch (Throwable t) {
            return "cannot put text on the clipboard: " + Sys.describe(t)
                    + " (non-ASCII text needs a focused text field on the virtual display)";
        }
        try {
            String verify = Sys.clipboardText();
            if (verify != null && !verify.equals(text)) {
                return "clipboard write was rejected by the system";
            }
            String ctrlV = ctrlV(displayId);
            if (ctrlV != null) {
                return ctrlV;
            }
            SystemClock.sleep(150);
            return null;
        } finally {
            try {
                if (!readable) {
                    Sys.clipboardCall("clearPrimaryClip", null);
                } else if (prior != null) {
                    Sys.clipboardCall("setPrimaryClip", prior);
                } else {
                    Sys.clipboardCall("clearPrimaryClip", null);
                }
            } catch (Throwable t) {
                Sys.warn("clipboard restore failed", t);
            }
        }
    }

    private static String ctrlV(int displayId) {
        long down = SystemClock.uptimeMillis();
        int meta = KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON;
        KeyEvent ctrlDown = key(down, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_CTRL_LEFT, 0);
        KeyEvent vDown = key(down, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_V, meta);
        KeyEvent vUp = key(down, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_V, meta);
        KeyEvent ctrlUp = key(down, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_CTRL_LEFT, 0);
        return sendKeys(displayId, new KeyEvent[] {ctrlDown, vDown, vUp, ctrlUp});
    }

    private static KeyEvent key(long downTime, int action, int keyCode, int modifiers) {
        return new KeyEvent(downTime, SystemClock.uptimeMillis(), action, keyCode, 0, modifiers,
                VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD);
    }
}
