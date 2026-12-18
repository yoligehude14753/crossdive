package dev.crossdive.helper;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Build;
import android.os.HandlerThread;
import android.os.Looper;
import android.util.SparseArray;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;

/**
 * Accessibility probe for the helper's virtual display. API 30 introduced a window map
 * keyed by display ID. The active window has no such guarantee, even when its bounds fit.
 */
final class TreeProbe {

    private static final int MAX_NODES = 400;
    private static final int MAX_DEPTH = 30;
    private static final long RETRY_BACKOFF_MS = 5000L;

    /** One flattened accessibility node. */
    static final class Element {
        int id;
        String role = "";
        String label = "";
        String value;
        int left;
        int top;
        int right;
        int bottom;
        boolean clickable;
        boolean focused;
        int nx;
        int ny;
        int nLeft;
        int nTop;
        int nRight;
        int nBottom;
    }

    static final class Result {
        boolean supported;
        final List<Element> elements = new ArrayList<Element>();
        String error;
        String source;
        String visibleApp;
    }

    private UiAutomation automation;
    private HandlerThread automationThread;
    private boolean connected;
    private String lastError;
    private long lastAttemptAt;

    /* ------------------------------------------------------------------ *
     * Connection
     * ------------------------------------------------------------------ */

    private synchronized String ensureConnected() {
        if (connected && automation != null) {
            return null;
        }
        long now = android.os.SystemClock.uptimeMillis();
        if (lastError != null && now - lastAttemptAt < RETRY_BACKOFF_MS) {
            return lastError;
        }
        lastAttemptAt = now;
        disconnectLocked();
        try {
            if (automationThread == null) {
                automationThread = new HandlerThread("crossdive-uiautomation");
                automationThread.start();
            }
            Looper looper = automationThread.getLooper();
            Class<?> connectionClass = Class.forName("android.app.UiAutomationConnection");
            Constructor<?> connectionCtor = connectionClass.getDeclaredConstructor();
            connectionCtor.setAccessible(true);
            Object connection = connectionCtor.newInstance();
            Class<?> automationClass = Class.forName("android.app.UiAutomation");
            Constructor<?> ctor = automationClass.getDeclaredConstructor(Looper.class,
                    Class.forName("android.app.IUiAutomationConnection"));
            ctor.setAccessible(true);
            automation = (UiAutomation) ctor.newInstance(looper, connection);
            connectWithTimeout(automation);
            AccessibilityServiceInfo info = automation.getServiceInfo();
            if (info == null) {
                throw new IllegalStateException("UiAutomation.getServiceInfo() returned null");
            }
            info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
            automation.setServiceInfo(info);
            connected = true;
            lastError = null;
            Sys.log("UiAutomation connected");
            return null;
        } catch (Throwable t) {
            lastError = describeChain(t);
            Sys.warn("UiAutomation connect failed: " + lastError);
            disconnectLocked();
            return lastError;
        }
    }

    private static String describeChain(Throwable t) {
        StringBuilder b = new StringBuilder();
        Throwable cursor = t;
        int guard = 0;
        while (cursor != null && guard++ < 4) {
            if (b.length() > 0) {
                b.append(" <- ");
            }
            b.append(cursor.getClass().getSimpleName()).append(": ").append(cursor.getMessage());
            if (cursor instanceof java.lang.reflect.InvocationTargetException
                    && ((java.lang.reflect.InvocationTargetException) cursor).getTargetException() != null) {
                cursor = ((java.lang.reflect.InvocationTargetException) cursor).getTargetException();
            } else {
                cursor = cursor.getCause();
            }
        }
        return b.toString();
    }

    /** connect() can block on the accessibility service; never wedge an HTTP worker on it. */
    private void connectWithTimeout(final UiAutomation instance) throws Exception {
        final Throwable[] failure = new Throwable[1];
        Thread worker = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    Method connect = instance.getClass().getMethod("connect");
                    connect.setAccessible(true);
                    connect.invoke(instance);
                } catch (Throwable t) {
                    failure[0] = t;
                }
            }
        }, "crossdive-uiautomation-connect");
        worker.setDaemon(true);
        worker.start();
        worker.join(8000);
        if (worker.isAlive()) {
            throw new IllegalStateException("UiAutomation.connect() timed out after 8000ms");
        }
        if (failure[0] != null) {
            throw new IllegalStateException(describeChain(failure[0]), failure[0]);
        }
    }

    void disconnect() {
        synchronized (this) {
            disconnectLocked();
        }
    }

    private void disconnectLocked() {
        connected = false;
        if (automation != null) {
            try {
                Method disconnect = automation.getClass().getMethod("disconnect");
                disconnect.setAccessible(true);
                disconnect.invoke(automation);
            } catch (Throwable ignored) {
                // connection already gone
            }
            automation = null;
        }
        if (automationThread != null) {
            automationThread.quitSafely();
            automationThread = null;
        }
    }

    String error() {
        return lastError;
    }

    /* ------------------------------------------------------------------ *
     * Probe
     * ------------------------------------------------------------------ */

    synchronized Result probe(int displayId, int screenWidth, int screenHeight) {
        Result out = new Result();
        out.source = "uiAutomation.getWindowsOnAllDisplays";
        if (displayId <= 0 || screenWidth <= 0 || screenHeight <= 0) {
            out.error = "No active virtual display";
            return out;
        }
        if (Build.VERSION.SDK_INT < 30) {
            out.error = "Per-display accessibility windows require Android API 30 or newer";
            return out;
        }
        String connectError = ensureConnected();
        if (connectError != null) {
            out.error = connectError;
            out.source = "uiAutomation.connect";
            return out;
        }
        try {
            // Window registration is asynchronous. Wait only for the requested display.
            long deadline = android.os.SystemClock.uptimeMillis() + 1500L;
            SparseArray<List<AccessibilityWindowInfo>> byDisplay;
            List<AccessibilityWindowInfo> windows;
            while (true) {
                byDisplay = automation.getWindowsOnAllDisplays();
                windows = byDisplay.get(displayId);
                if (windows != null && !windows.isEmpty()) {
                    break;
                }
                if (android.os.SystemClock.uptimeMillis() >= deadline) {
                    StringBuilder ids = new StringBuilder();
                    for (int i = 0; i < byDisplay.size(); i++) {
                        if (i > 0) ids.append(',');
                        ids.append(byDisplay.keyAt(i));
                    }
                    out.error = "No accessibility windows for display " + displayId
                            + "; reported display IDs: [" + ids + "]";
                    return out;
                }
                android.os.SystemClock.sleep(150);
            }
            out.source = "uiAutomation.getWindowsOnAllDisplays (SparseArray, "
                    + byDisplay.size() + " display(s))";
            int matching = 0;
            int roots = 0;
            int appLayer = Integer.MIN_VALUE;
            for (AccessibilityWindowInfo window : windows) {
                if (window == null || window.getDisplayId() != displayId) {
                    continue;
                }
                matching++;
                AccessibilityNodeInfo root = window.getRoot();
                if (root == null || root.getWindowId() != window.getId()) {
                    continue;
                }
                roots++;
                // A secondary display can show an application without owning keyboard focus.
                if (window.getType() == AccessibilityWindowInfo.TYPE_APPLICATION
                        && window.getLayer() > appLayer && root.isVisibleToUser()) {
                    appLayer = window.getLayer();
                    out.visibleApp = trim(root.getPackageName());
                }
                collectRoot(root, out.elements, screenWidth, screenHeight);
            }
            // A valid window with no usable controls is a successful, empty read.
            out.supported = roots > 0;
            if (!out.supported) {
                out.error = "No verified window root for display " + displayId + " (windows="
                        + windows.size() + ", matching=" + matching + ", roots=" + roots + ")";
            }
        } catch (Throwable t) {
            out.elements.clear();
            out.supported = false;
            out.error = "Window query failed for display " + displayId + ": " + describeChain(t);
        }
        return out;
    }

    private static void collectRoot(AccessibilityNodeInfo root, List<Element> out,
                                    int screenWidth, int screenHeight) {
        if (root == null) {
            return;
        }
        Deque<Object[]> queue = new ArrayDeque<Object[]>();
        queue.add(new Object[]{root, Integer.valueOf(0)});
        int visited = 0;
        while (!queue.isEmpty() && out.size() < MAX_NODES) {
            Object[] item = queue.poll();
            AccessibilityNodeInfo node = (AccessibilityNodeInfo) item[0];
            int depth = ((Integer) item[1]).intValue();
            visited++;
            try {
                Element element = toElement(node, out.size(), screenWidth, screenHeight);
                if (element != null) {
                    out.add(element);
                }
                if (depth < MAX_DEPTH) {
                    int count = node.getChildCount();
                    for (int i = 0; i < count; i++) {
                        AccessibilityNodeInfo child = node.getChild(i);
                        if (child != null) {
                            queue.add(new Object[]{child, Integer.valueOf(depth + 1)});
                        }
                    }
                }
            } catch (Throwable t) {
                Sys.warn("node walk failed at depth " + depth + " (" + visited + " visited)", t);
            }
        }
    }

    private static Element toElement(AccessibilityNodeInfo node, int id, int screenWidth, int screenHeight) {
        String text = trim(node.getText());
        String description = trim(node.getContentDescription());
        String role = simpleName(node.getClassName());
        boolean clickable = node.isClickable();
        boolean focused = node.isFocused();
        if ((text == null || text.isEmpty()) && (description == null || description.isEmpty())
                && !clickable && !focused) {
            return null;
        }
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        // An item scrolling off one edge must not invalidate its visible siblings.
        if (bounds.isEmpty() || !bounds.intersect(0, 0, screenWidth, screenHeight)) {
            return null;
        }
        Element element = new Element();
        element.id = id;
        element.role = role;
        element.label = firstNonEmpty(text, description, "");
        if (text != null && description != null && !text.equals(description)) {
            element.value = description;
        }
        element.clickable = clickable;
        element.focused = focused;
        element.left = bounds.left;
        element.top = bounds.top;
        element.right = bounds.right;
        element.bottom = bounds.bottom;
        element.nLeft = normalize(bounds.left, screenWidth);
        element.nTop = normalize(bounds.top, screenHeight);
        element.nRight = normalize(bounds.right, screenWidth);
        element.nBottom = normalize(bounds.bottom, screenHeight);
        if (element.nLeft >= element.nRight || element.nTop >= element.nBottom) {
            return null;
        }
        element.nx = clamp((element.nLeft + element.nRight) / 2);
        element.ny = clamp((element.nTop + element.nBottom) / 2);
        return element;
    }

    private static int normalize(int pixel, int size) {
        if (size <= 0) {
            return 0;
        }
        return clamp(Math.round(pixel * 1000f / size));
    }

    private static int clamp(int v) {
        if (v < 0) {
            return 0;
        }
        return v > 1000 ? 1000 : v;
    }

    private static String trim(CharSequence cs) {
        if (cs == null) {
            return null;
        }
        String s = cs.toString().trim();
        return s.isEmpty() ? null : s;
    }

    private static String simpleName(CharSequence className) {
        if (className == null) {
            return "node";
        }
        String s = className.toString();
        int dot = s.lastIndexOf('.');
        return dot >= 0 && dot + 1 < s.length() ? s.substring(dot + 1) : s;
    }

    private static String firstNonEmpty(String a, String b, String fallback) {
        if (a != null && !a.isEmpty()) {
            return a;
        }
        if (b != null && !b.isEmpty()) {
            return b;
        }
        return fallback;
    }
}
