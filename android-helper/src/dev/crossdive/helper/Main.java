package dev.crossdive.helper;

import android.os.Build;
import android.os.Process;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

/**
 * CrossDive Android headless helper — entry point.
 *
 *   adb push helpers/android-helper.dex /data/local/tmp/crossdive-helper.dex
 *   adb shell CLASSPATH=/data/local/tmp/crossdive-helper.dex \
 *       app_process /system/bin dev.crossdive.helper.Main --port 27190
 *   adb forward tcp:27190 tcp:27190
 *
 * With --token the server demands `Authorization: Bearer <token>` (or ?token=<token>) on
 * *every* request, including /health: the port is forwarded to the host and may sit behind
 * a cloudflared tunnel, where an unauthenticated /stream would leak the phone screen.
 *
 * Serves the frozen AndroidHelperProtocol (src/contracts.ts) over HTTP/1.1 on 127.0.0.1:
 *   GET  /health | /stream | /screenshot | /tree
 *   POST /display/start | /display/stop | /app/start | /tap | /swipe | /key | /type | /handoff
 *
 * Every failure is a JSON body {ok:false,error:"..."} — the server itself never dies.
 */
public final class Main {

    static final String VERSION = "0.1.1";
    static final int DEFAULT_WIDTH = 720;
    static final int DEFAULT_HEIGHT = 1600;
    static final int DEFAULT_DPI = 320;
    private static final String DEFAULT_PID_FILE = "/data/local/tmp/crossdive-helper.pid";

    private static volatile DisplaySession session;
    private static final TreeProbe probe = new TreeProbe();
    /** null/empty = legacy mode (no auth). Set from --token. */
    private static volatile String token;

    private Main() {}

    public static void main(String[] args) {
        int port = 27190;
        String host = "127.0.0.1";
        String pidFile = DEFAULT_PID_FILE;
        String tokenArg = null;
        for (int i = 0; i < args.length; i++) {
            String arg = args[i];
            if ("--port".equals(arg) && i + 1 < args.length) {
                port = parseInt(args[++i], 27190);
            } else if ("--host".equals(arg) && i + 1 < args.length) {
                host = args[++i];
            } else if ("--pid-file".equals(arg) && i + 1 < args.length) {
                pidFile = args[++i];
            } else if ("--token".equals(arg) && i + 1 < args.length) {
                tokenArg = args[++i];
            } else if ("--help".equals(arg) || "-h".equals(arg)) {
                System.out.println("usage: dev.crossdive.helper.Main [--port 27190] [--host 127.0.0.1] "
                        + "[--pid-file /data/local/tmp/crossdive-helper.pid] [--token <secret>]");
                return;
            }
        }
        token = (tokenArg != null && !tokenArg.trim().isEmpty()) ? tokenArg.trim() : null;

        Sys.log("CrossDive Android helper " + VERSION + " (api " + Build.VERSION.SDK_INT
                + ", uid " + Process.myUid() + ", pid " + Process.myPid()
                + ", auth " + (token == null ? "off" : "token") + ")");
        android.content.Context context = Sys.initContext();
        if (context == null) {
            Sys.warn("running without a Context: /health will report ok:false and /display/* will fail");
        }
        writePidFile(pidFile);
        installShutdownHook();

        // Watchdog: a stuck client thread must never take the process down.
        Thread.setDefaultUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
            @Override
            public void uncaughtException(Thread t, Throwable e) {
                Sys.warn("uncaught exception on " + t.getName(), e);
            }
        });

        final String bindHost = host;
        final int bindPort = port;
        Thread server = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    Http.serve(bindHost, bindPort, new Router());
                } catch (Throwable t) {
                    Sys.warn("http server stopped", t);
                }
            }
        }, "crossdive-http-accept");
        server.setDaemon(false);
        server.start();

        // Keep the process (and the ActivityThread message queue) alive; if the main looper is
        // unusable, just park this thread and let the server thread own the process lifetime.
        try {
            android.os.Looper mainLooper = android.os.Looper.getMainLooper();
            if (mainLooper != null) {
                android.os.Looper.loop();
            } else {
                Thread.sleep(Long.MAX_VALUE);
            }
        } catch (Throwable t) {
            Sys.warn("main looper stopped, parking main thread", t);
            try {
                while (true) {
                    Thread.sleep(60000);
                }
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private static void writePidFile(String path) {
        if (path == null || path.isEmpty()) {
            return;
        }
        try {
            FileOutputStream out = new FileOutputStream(new File(path));
            out.write(String.valueOf(Process.myPid()).getBytes(StandardCharsets.UTF_8));
            out.close();
            Sys.log("pid file written: " + path);
        } catch (Throwable t) {
            Sys.warn("cannot write pid file " + path, t);
        }
    }

    private static void installShutdownHook() {
        try {
            Runtime.getRuntime().addShutdownHook(new Thread(new Runnable() {
                @Override
                public void run() {
                    releaseAll();
                }
            }, "crossdive-shutdown"));
        } catch (Throwable t) {
            Sys.warn("cannot install shutdown hook", t);
        }
    }

    private static void releaseAll() {
        try {
            probe.disconnect();
        } catch (Throwable ignored) {
            // best effort
        }
        synchronized (Main.class) {
            if (session != null) {
                session.release();
                session = null;
            }
        }
    }

    private static int parseInt(String raw, int fallback) {
        try {
            return Integer.parseInt(raw.trim());
        } catch (Throwable t) {
            return fallback;
        }
    }

    /* ------------------------------------------------------------------ *
     * Routing
     * ------------------------------------------------------------------ */

    private static final class Router implements Http.Route {
        @Override
        public void handle(Http.Req req, Http.Res res) throws Exception {
            // Auth first: with a token configured even /health needs it, so an exposed
            // forward cannot be used to fingerprint or drive the phone.
            if (!authorized(req, res)) {
                return;
            }
            String key = req.method + " " + req.path;
            if ("GET /health".equals(key) || "POST /health".equals(key)) {
                health(res);
            } else if ("POST /display/start".equals(key)) {
                displayStart(req, res);
            } else if ("POST /display/stop".equals(key)) {
                displayStop(res);
            } else if ("GET /stream".equals(key)) {
                stream(res);
            } else if ("GET /screenshot".equals(key) || "POST /screenshot".equals(key)) {
                screenshot(req, res);
            } else if ("GET /tree".equals(key) || "POST /tree".equals(key)) {
                tree(res);
            } else if ("POST /app/start".equals(key)) {
                appStart(req, res);
            } else if ("POST /tap".equals(key)) {
                tap(req, res);
            } else if ("POST /swipe".equals(key)) {
                swipe(req, res);
            } else if ("POST /key".equals(key)) {
                key(req, res);
            } else if ("POST /type".equals(key)) {
                type(req, res);
            } else if ("POST /handoff".equals(key)) {
                handoff(res);
            } else if ("POST /shutdown".equals(key)) {
                res.json(200, Json.obj().put("ok", true).json());
                releaseAll();
                try {
                    Thread.sleep(120);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
                System.exit(0);
            } else if ("GET /".equals(key) || "GET /help".equals(key)) {
                res.json(200, Json.obj()
                        .put("ok", true)
                        .put("version", VERSION)
                        .put("routes", "GET /health,/stream,/screenshot,/tree ; POST /display/start,"
                                + "/display/stop,/app/start,/tap,/swipe,/key,/type,/handoff")
                        .json());
            } else if (knownPath(req.path)) {
                fail(res, "method " + req.method + " is not allowed on " + req.path);
            } else {
                res.json(404, Json.obj().put("ok", false).put("error", "no route for " + key).json());
            }
        }
    }

    /**
     * `Authorization: Bearer <token>` or `?token=<token>`. No token configured → legacy
     * (open) behaviour, so an old host can still talk to a new helper.
     */
    private static boolean authorized(Http.Req req, Http.Res res) throws IOException {
        String expected = token;
        if (expected == null) {
            return true;
        }
        String provided = null;
        String header = req.header("authorization");
        if (header != null) {
            String h = header.trim();
            if (h.regionMatches(true, 0, "Bearer ", 0, 7)) {
                provided = h.substring(7).trim();
            } else if (!h.isEmpty()) {
                provided = h;
            }
        }
        if (provided == null || provided.isEmpty()) {
            String q = req.q("token");
            if (q != null && !q.isEmpty()) {
                provided = q;
            }
        }
        if (provided != null && constantTimeEquals(expected, provided)) {
            return true;
        }
        res.json(401, Json.obj()
                .put("ok", false)
                .put("error", "unauthorized: pass Authorization: Bearer <token> (or ?token=)")
                .json());
        return false;
    }

    /** Length-independent comparison: a token is a secret, not a lookup key. */
    private static boolean constantTimeEquals(String a, String b) {
        byte[] x = a.getBytes(StandardCharsets.UTF_8);
        byte[] y = b.getBytes(StandardCharsets.UTF_8);
        if (x.length != y.length) {
            return false;
        }
        int diff = 0;
        for (int i = 0; i < x.length; i++) {
            diff |= x[i] ^ y[i];
        }
        return diff == 0;
    }

    private static boolean knownPath(String path) {
        return "/health".equals(path) || "/display/start".equals(path) || "/display/stop".equals(path)
                || "/stream".equals(path) || "/screenshot".equals(path) || "/tree".equals(path)
                || "/app/start".equals(path) || "/tap".equals(path) || "/swipe".equals(path)
                || "/key".equals(path) || "/type".equals(path) || "/handoff".equals(path)
                || "/shutdown".equals(path);
    }

    private static void fail(Http.Res res, String message) throws IOException {
        res.json(500, Json.obj().put("ok", false).put("error", message).json());
    }

    /* ------------------------------------------------------------------ *
     * Handlers
     * ------------------------------------------------------------------ */

    private static void health(Http.Res res) throws IOException {
        DisplaySession current = session;
        boolean hasContext = Sys.context() != null;
        Json.Obj body = Json.obj()
                .put("ok", hasContext)
                .put("inputMode", Injector.INPUT_MODE)
                .put("version", VERSION)
                .put("displayId", current != null ? current.displayId() : -1)
                .put("width", current != null ? current.width() : 0)
                .put("height", current != null ? current.height() : 0)
                .put("apiLevel", Build.VERSION.SDK_INT);
        if (!hasContext) {
            body.put("error", "no Android Context (ActivityThread.systemMain failed)");
        }
        if (current != null) {
            body.put("trusted", current.trusted());
            body.put("dpi", current.dpi());
            body.put("flags", current.flags());
            body.put("hasFrame", current.hasFrame());
        }
        res.json(200, body.json());
    }

    private static void displayStart(Http.Req req, Http.Res res) throws IOException {
        if (Sys.context() == null) {
            fail(res, "no Android Context available; cannot create a virtual display");
            return;
        }
        Map<String, Object> body = req.bodyJson();
        int width = intOr(body, "width", DEFAULT_WIDTH);
        int height = intOr(body, "height", DEFAULT_HEIGHT);
        int dpi = intOr(body, "dpi", DEFAULT_DPI);
        boolean takeFocus = Boolean.TRUE.equals(body == null ? null : body.get("takeFocus"));
        if (width < 200 || width > 4096 || height < 200 || height > 4096 || dpi < 72 || dpi > 640) {
            fail(res, "invalid geometry " + width + "x" + height + "@" + dpi
                    + " (200..4096 per side, dpi 72..640)");
            return;
        }
        try {
            synchronized (Main.class) {
                if (session != null && session.isActive()) {
                    if (session.width() == width && session.height() == height) {
                        res.json(200, Json.obj()
                                .put("ok", true)
                                .put("displayId", session.displayId())
                                .put("width", session.width())
                                .put("height", session.height())
                                .put("streamPath", "/stream")
                                .json());
                        return;
                    }
                    session.release();
                    session = null;
                }
                session = DisplaySession.start(width, height, dpi, takeFocus);
            }
            DisplaySession started = session;
            res.json(200, Json.obj()
                    .put("ok", true)
                    .put("displayId", started.displayId())
                    .put("width", started.width())
                    .put("height", started.height())
                    .put("streamPath", "/stream")
                    .json());
        } catch (Throwable t) {
            fail(res, "display/start failed: " + Sys.describe(t));
        }
    }

    private static void displayStop(Http.Res res) throws IOException {
        synchronized (Main.class) {
            if (session != null) {
                session.release();
                session = null;
            }
        }
        res.json(200, Json.obj().put("ok", true).json());
    }

    private static void stream(Http.Res res) throws IOException {
        final DisplaySession current = session;
        if (current == null || !current.isActive()) {
            fail(res, "display not started; POST /display/start first");
            return;
        }
        final String boundary = "frame";
        Map<String, String> headers = new HashMap<String, String>();
        OutputStream out = res.beginStream("multipart/x-mixed-replace; boundary=" + boundary, headers);
        res.keepAliveHint(120);
        byte[] lastSent = null;
        try {
            while (true) {
                if (session != current || !current.isActive()) {
                    break;
                }
                byte[] frame = current.streamFrame();
                if (frame != null && frame.length > 0) {
                    lastSent = frame;
                    StringBuilder part = new StringBuilder(128);
                    part.append("--").append(boundary).append("\r\n");
                    part.append("Content-Type: image/jpeg\r\n");
                    part.append("Content-Length: ").append(frame.length).append("\r\n");
                    part.append("X-Display-Width: ").append(current.screenshotWidth()).append("\r\n");
                    part.append("X-Display-Height: ").append(current.screenshotHeight()).append("\r\n");
                    part.append("\r\n");
                    out.write(part.toString().getBytes(StandardCharsets.UTF_8));
                    out.write(frame);
                    out.write("\r\n".getBytes(StandardCharsets.UTF_8));
                    out.flush();
                } else if (lastSent == null) {
                    // nothing rendered yet: wait for the first frame
                }
                Thread.sleep(100);
            }
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
        } catch (IOException ioe) {
            Sys.log("stream client disconnected: " + ioe.getMessage());
        } catch (Throwable t) {
            Sys.warn("stream aborted", t);
        }
    }

    private static void screenshot(Http.Req req, Http.Res res) throws IOException {
        DisplaySession current = session;
        if (current == null || !current.isActive()) {
            fail(res, "display not started; POST /display/start first");
            return;
        }
        Integer maxWidth = req.qInt("maxWidth");
        int limit = maxWidth == null ? 900 : Math.max(80, Math.min(4000, maxWidth.intValue()));
        Integer afterFrame = req.qInt("afterFrame");
        DisplaySession.Frame frame = current.screenshot(limit, afterFrame);
        if (frame == null) {
            fail(res, "no frame captured yet; wait ~200ms after /display/start");
            return;
        }
        Map<String, String> headers = new HashMap<String, String>();
        headers.put("X-Frame-Id", String.valueOf(frame.id));
        headers.put("Cache-Control", "no-store");
        headers.put("X-Display-Width", String.valueOf(frame.width));
        headers.put("X-Display-Height", String.valueOf(frame.height));
        headers.put("X-Display-Id", String.valueOf(current.displayId()));
        res.bytes(200, "image/jpeg", frame.jpeg, headers);
    }

    private static void tree(Http.Res res) throws IOException {
        DisplaySession current = session;
        int displayId = current != null ? current.displayId() : -1;
        int width = current != null ? current.screenshotWidth() : DEFAULT_WIDTH;
        int height = current != null ? current.screenshotHeight() : DEFAULT_HEIGHT;
        TreeProbe.Result result = probe.probe(displayId, width, height);
        StringBuilder elements = new StringBuilder("[");
        for (int i = 0; i < result.elements.size(); i++) {
            TreeProbe.Element e = result.elements.get(i);
            if (i > 0) {
                elements.append(',');
            }
            Json.Obj item = Json.obj()
                    .put("id", e.id)
                    .put("role", e.role)
                    .put("label", e.label)
                    .raw("bounds", "[" + e.nLeft + "," + e.nTop + "," + e.nRight + "," + e.nBottom + "]")
                    .raw("boundsPx", "[" + e.left + "," + e.top + "," + e.right + "," + e.bottom + "]")
                    .put("x", e.nx)
                    .put("y", e.ny)
                    .put("clickable", e.clickable)
                    .put("focused", e.focused);
            if (e.value != null) {
                item.put("value", e.value);
            }
            elements.append(item.json());
        }
        elements.append(']');
        Json.Obj body = Json.obj()
                .put("ok", true)
                .put("supported", result.supported)
                .put("displayId", displayId)
                .raw("elements", elements.toString());
        if (result.error != null) {
            body.put("error", result.error);
        }
        if (result.supported && result.visibleApp != null) {
            body.put("visibleApp", result.visibleApp);
        }
        if (result.source != null) {
            body.put("source", result.source);
        }
        res.json(200, body.json());
    }

    private static void appStart(Http.Req req, Http.Res res) throws IOException {
        DisplaySession current = session;
        if (current == null || !current.isActive()) {
            fail(res, "display not started; POST /display/start first");
            return;
        }
        Map<String, Object> body = req.bodyJson();
        String pkg = Json.str(body, "packageName");
        if (pkg == null || pkg.trim().isEmpty()) {
            fail(res, "packageName is required");
            return;
        }
        try {
            int taskId = TaskOps.startApp(current.displayId(), pkg.trim());
            Json.Obj out = Json.obj().put("ok", true);
            if (taskId >= 0) {
                out.put("taskId", taskId);
            }
            res.json(200, out.json());
        } catch (Throwable t) {
            fail(res, "app/start failed: " + Sys.describe(t));
        }
    }

    private static void inputResult(Http.Res res, String error) throws IOException {
        if (error != null) {
            fail(res, error);
        } else {
            res.json(200, Json.obj().put("ok", true).put("inputMode", Injector.INPUT_MODE).json());
        }
    }

    private static void tap(Http.Req req, Http.Res res) throws IOException {
        DisplaySession current = session;
        if (current == null || !current.isActive()) {
            fail(res, "display not started; POST /display/start first");
            return;
        }
        Map<String, Object> body = req.bodyJson();
        Integer x = Json.integer(body, "x");
        Integer y = Json.integer(body, "y");
        if (x == null || y == null) {
            fail(res, "x and y (pixels) are required");
            return;
        }
        if (x.intValue() < 0 || y.intValue() < 0
                || x.intValue() >= current.screenshotWidth() || y.intValue() >= current.screenshotHeight()) {
            fail(res, "point (" + x + "," + y + ") is outside the virtual display "
                    + current.screenshotWidth() + "x" + current.screenshotHeight());
            return;
        }
        inputResult(res, Injector.tap(current.displayId(), x.intValue(), y.intValue()));
    }

    private static void swipe(Http.Req req, Http.Res res) throws IOException {
        DisplaySession current = session;
        if (current == null || !current.isActive()) {
            fail(res, "display not started; POST /display/start first");
            return;
        }
        Map<String, Object> body = req.bodyJson();
        Integer x1 = Json.integer(body, "x1");
        Integer y1 = Json.integer(body, "y1");
        Integer x2 = Json.integer(body, "x2");
        Integer y2 = Json.integer(body, "y2");
        if (x1 == null || y1 == null || x2 == null || y2 == null) {
            fail(res, "x1, y1, x2, y2 are required");
            return;
        }
        Integer duration = Json.integer(body, "durationMs");
        inputResult(res, Injector.swipe(current.displayId(), x1.intValue(), y1.intValue(),
                x2.intValue(), y2.intValue(), duration == null ? 300 : duration.intValue()));
    }

    private static void key(Http.Req req, Http.Res res) throws IOException {
        DisplaySession current = session;
        if (current == null || !current.isActive()) {
            fail(res, "display not started; POST /display/start first");
            return;
        }
        Map<String, Object> body = req.bodyJson();
        Integer keyCode = Json.integer(body, "keyCode");
        if (keyCode == null) {
            fail(res, "keyCode is required");
            return;
        }
        inputResult(res, Injector.key(current.displayId(), keyCode.intValue()));
    }

    private static void type(Http.Req req, Http.Res res) throws IOException {
        DisplaySession current = session;
        if (current == null || !current.isActive()) {
            fail(res, "display not started; POST /display/start first");
            return;
        }
        Map<String, Object> body = req.bodyJson();
        String text = Json.str(body, "text");
        if (text == null) {
            fail(res, "text is required");
            return;
        }
        inputResult(res, Injector.type(current.displayId(), text));
    }

    private static void handoff(Http.Res res) throws IOException {
        DisplaySession current = session;
        if (current == null || !current.isActive()) {
            fail(res, "display not started; POST /display/start first");
            return;
        }
        try {
            String pkg = TaskOps.topPackage(current.displayId());
            int taskId = TaskOps.handoff(current.displayId(), pkg);
            res.json(200, Json.obj().put("ok", true).put("taskId", taskId).json());
        } catch (Throwable t) {
            fail(res, "handoff failed: " + Sys.describe(t));
        }
    }

    private static int intOr(Map<String, Object> body, String key, int fallback) {
        Integer value = Json.integer(body, key);
        return value == null ? fallback : value.intValue();
    }
}
