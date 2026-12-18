package dev.crossdive.helper;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.view.Display;
import android.view.Surface;

import java.io.ByteArrayOutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * One background virtual display rendered into an ImageReader, plus its MJPEG frame cache
 * and its keep-awake ticker.
 *
 * Virtual-display flags / trusted-then-untrusted fallback / windowing-mode + IME-policy
 * fixes come from Mika's shell/ShellService.kt; the rate-limited ImageReader pipeline and
 * the keep-awake trick come from Mika's display/AgentDisplay.kt and shell/DisplayAwake.kt
 * (Apache License 2.0, Copyright 2026 wangzan101, commit 7172c91). Java rewrite.
 */
final class DisplaySession {

    /* DisplayManager.VIRTUAL_DISPLAY_FLAG_* (several are @hide constants) */
    private static final int FLAG_PUBLIC = 1 << 0;
    private static final int FLAG_OWN_CONTENT_ONLY = 1 << 3;
    private static final int FLAG_SUPPORTS_TOUCH = 1 << 6;
    private static final int FLAG_ROTATES_WITH_CONTENT = 1 << 7;
    private static final int FLAG_DESTROY_CONTENT_ON_REMOVAL = 1 << 8;
    private static final int FLAG_TRUSTED = 1 << 10;
    private static final int FLAG_OWN_DISPLAY_GROUP = 1 << 11;
    private static final int FLAG_ALWAYS_UNLOCKED = 1 << 12;
    private static final int FLAG_TOUCH_FEEDBACK_DISABLED = 1 << 13;
    private static final int FLAG_OWN_FOCUS = 1 << 14;
    private static final int FLAG_STEAL_TOP_FOCUS_DISABLED = 1 << 16;

    /** ImageReader frame handling is rate limited to <= 10 fps; older frames are dropped. */
    private static final long FRAME_INTERVAL_MS = 100L;
    private static final int JPEG_QUALITY = 70;
    /** MJPEG preview width; keeps ~10 fps cheap over adb while staying readable. */
    static final int STREAM_MAX_WIDTH = 540;

    private static final int AWAKE_PERIOD_MS = 4000;
    private static final int AWAKE_EVENT_TOUCH = 2; // PowerManager.USER_ACTIVITY_EVENT_TOUCH

    private final int bufferWidth;
    private final int bufferHeight;
    private final int dpi;
    private final int flags;
    private final boolean trusted;
    private final DisplayManager displayManager;
    private final String createNote;

    private final Object lock = new Object();
    private final Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG);

    private VirtualDisplay virtualDisplay;
    private ImageReader reader;
    private HandlerThread frameThread;
    private Handler frameHandler;
    private int displayId = -1;

    private Bitmap capture;   // guarded by lock: bufferWidth x bufferHeight ARGB_8888
    private Bitmap upright;   // guarded by lock: logical (rotation-corrected) screenshot
    private Bitmap preview;   // guarded by lock: reusable scaled bitmap for MJPEG
    private final ByteArrayOutputStream streamBuffer = new ByteArrayOutputStream(64 * 1024);
    private boolean hasFrame;
    private long frameId;
    private long lastProcessedAt;
    private boolean pending;
    private volatile boolean released;
    private volatile byte[] streamJpeg;

    private ScheduledExecutorService awakeExecutor;
    private ScheduledFuture<?> awakeFuture;
    private Method userActivityMethod;
    private Object powerManager;

    private DisplaySession(int width, int height, int dpi, int flags, boolean trusted, String createNote) {
        this.bufferWidth = width;
        this.bufferHeight = height;
        this.dpi = dpi;
        this.flags = flags;
        this.trusted = trusted;
        this.createNote = createNote;
        this.displayManager = obtainDisplayManager();
    }

    /* ------------------------------------------------------------------ *
     * Lifecycle
     * ------------------------------------------------------------------ */

    static DisplaySession start(int width, int height, int dpi, boolean takeFocus) throws Exception {
        int sdk = android.os.Build.VERSION.SDK_INT;
        // Trusted first (gives a private display group with its own focus + wake lock);
        // a ROM that does not grant ADD_TRUSTED_DISPLAY to uid 2000 answers SecurityException,
        // so we degrade exactly like the reference implementation does.
        Exception trustedFailure = null;
        try {
            return create(width, height, dpi, true, sdk, takeFocus);
        } catch (Exception e) {
            trustedFailure = e;
            Sys.warn("trusted virtual display rejected: " + Sys.describe(e) + " -- retrying untrusted");
        }
        try {
            DisplaySession session = create(width, height, dpi, false, sdk, takeFocus);
            session.untrustedBecause = Sys.describe(trustedFailure);
            return session;
        } catch (Exception e) {
            String detail = "createVirtualDisplay failed. trusted=" + Sys.describe(trustedFailure)
                    + " | untrusted=" + Sys.describe(e);
            Sys.warn(detail);
            throw new IllegalStateException(detail, e);
        }
    }

    private String untrustedBecause;

    private static DisplaySession create(int width, int height, int dpi, boolean trusted, int sdk,
                                        boolean takeFocus) throws Exception {
        int flags = flagsFor(sdk, trusted, takeFocus);
        DisplaySession session = new DisplaySession(width, height, dpi, flags, trusted,
                trusted ? "trusted" : "untrusted fallback");
        try {
            session.open();
        } catch (Exception e) {
            session.release();
            throw e;
        }
        return session;
    }

    /**
     * Trusted-only flags are stripped when degrading: TRUSTED, OWN_DISPLAY_GROUP,
     * ALWAYS_UNLOCKED, and the OWN_FOCUS pair all require ADD_TRUSTED_DISPLAY.
     */
    static int flagsFor(int sdk, boolean trusted, boolean takeFocus) {
        int flags = FLAG_PUBLIC | FLAG_OWN_CONTENT_ONLY | FLAG_SUPPORTS_TOUCH
                | FLAG_ROTATES_WITH_CONTENT | FLAG_DESTROY_CONTENT_ON_REMOVAL;
        if (sdk >= 33) { // Build.VERSION_CODES.TIRAMISU
            flags |= FLAG_TOUCH_FEEDBACK_DISABLED;
            if (trusted) {
                flags |= FLAG_TRUSTED | FLAG_OWN_DISPLAY_GROUP | FLAG_ALWAYS_UNLOCKED;
            }
        }
        if (sdk >= 34 && trusted) { // Build.VERSION_CODES.UPSIDE_DOWN_CAKE
            flags |= FLAG_OWN_FOCUS;
            // By default the virtual display must never take the top focus away from the user,
            // so focus stealing stays disabled. `takeFocus` opts in: the display then becomes the
            // system's top focused display, which is what lets accessibility answer
            // getRootInActiveWindow() for it (and is also why it is off by default).
            if (!takeFocus) {
                flags |= FLAG_STEAL_TOP_FOCUS_DISABLED;
            }
        }
        return flags;
    }

    private void open() throws Exception {
        reader = ImageReader.newInstance(bufferWidth, bufferHeight, PixelFormat.RGBA_8888, 2);
        frameThread = new HandlerThread("crossdive-display");
        frameThread.start();
        frameHandler = new Handler(frameThread.getLooper());

        surfaceReady(reader.getSurface());

        Method create = DisplayManager.class.getMethod("createVirtualDisplay",
                String.class, int.class, int.class, int.class, Surface.class, int.class);
        virtualDisplay = (VirtualDisplay) create.invoke(displayManager,
                "crossdive-bg", bufferWidth, bufferHeight, dpi, reader.getSurface(), flags);
        if (virtualDisplay == null) {
            throw new IllegalStateException("createVirtualDisplay returned null");
        }
        Display display = virtualDisplay.getDisplay();
        displayId = display.getDisplayId();

        setFullscreenWindowingMode(displayId);
        setImePolicy(displayId);
        startKeepAwake();

        reader.setOnImageAvailableListener(new ImageReader.OnImageAvailableListener() {
            @Override
            public void onImageAvailable(ImageReader r) {
                scheduleFrame();
            }
        }, frameHandler);
        frameHandler.post(new Runnable() {
            @Override
            public void run() {
                scheduleFrame();
            }
        });
        Sys.log("virtual display " + displayId + " created " + bufferWidth + "x" + bufferHeight
                + "@" + dpi + "dpi (" + createNote + ", flags=0x" + Integer.toHexString(flags) + ")");
    }

    private static void surfaceReady(Surface surface) {
        // nothing to poke: ImageReader surfaces are ready on creation
        if (surface == null) {
            throw new IllegalStateException("ImageReader surface is null");
        }
    }

    void release() {
        if (released) {
            return;
        }
        released = true;
        stopKeepAwake();
        synchronized (lock) {
            hasFrame = false;
            lock.notifyAll();
            streamJpeg = null;
            if (virtualDisplay != null) {
                try {
                    virtualDisplay.release();
                } catch (Throwable t) {
                    Sys.warn("virtualDisplay.release failed", t);
                }
                virtualDisplay = null;
            }
            if (capture != null) {
                capture.recycle();
                capture = null;
            }
            if (upright != null) {
                upright.recycle();
                upright = null;
            }
            if (preview != null) {
                preview.recycle();
                preview = null;
            }
        }
        final ImageReader toClose = reader;
        reader = null;
        if (frameHandler != null) {
            frameHandler.post(new Runnable() {
                @Override
                public void run() {
                    if (toClose != null) {
                        try {
                            toClose.close();
                        } catch (Throwable ignored) {
                            // already closed
                        }
                    }
                }
            });
        }
        if (frameThread != null) {
            frameThread.quitSafely();
            frameThread = null;
        }
        Sys.log("virtual display " + displayId + " released");
        displayId = -1;
    }

    /* ------------------------------------------------------------------ *
     * Display plumbing (hidden APIs, reflection only)
     * ------------------------------------------------------------------ */

    private static DisplayManager obtainDisplayManager() {
        try {
            Constructor<DisplayManager> ctor = DisplayManager.class.getDeclaredConstructor(android.content.Context.class);
            ctor.setAccessible(true);
            return ctor.newInstance(Sys.context());
        } catch (Throwable t) {
            Sys.warn("DisplayManager(Context) reflection failed, using getSystemService", t);
            return (DisplayManager) Sys.context().getSystemService(android.content.Context.DISPLAY_SERVICE);
        }
    }

    /** Some ROMs default a fresh virtual display to freeform; force fullscreen before launching. */
    private void setFullscreenWindowingMode(int id) {
        try {
            Object wms = Sys.staticCall("android.view.WindowManagerGlobal", "getWindowManagerService", null);
            Method m = Sys.findMethodExact(wms, "setWindowingMode", int.class, int.class);
            if (m == null) {
                throw new NoSuchMethodException("setWindowingMode(int,int)");
            }
            m.invoke(wms, id, 1); // WindowConfiguration.WINDOWING_MODE_FULLSCREEN
        } catch (Throwable t) {
            Sys.warn("setWindowingMode failed on display " + id + ", falling back to wm", t);
            Sys.Exec exec = Sys.exec(8000, "wm", "set-display-windowing-mode", "-d", String.valueOf(id), "1");
            if (exec.code != 0) {
                Sys.warn("wm set-display-windowing-mode exit=" + exec.code + " out=" + exec.out.trim());
            }
        }
    }

    /** WindowManager.DISPLAY_IME_POLICY_LOCAL: the IME shows up on the virtual display, not the user's. */
    private void setImePolicy(int id) {
        try {
            Object wms = Sys.staticCall("android.view.WindowManagerGlobal", "getWindowManagerService", null);
            Method m = Sys.findMethodExact(wms, "setDisplayImePolicy", int.class, int.class);
            if (m == null) {
                throw new NoSuchMethodException("setDisplayImePolicy(int,int)");
            }
            m.invoke(wms, id, 0);
        } catch (Throwable t) {
            Sys.warn("setDisplayImePolicy failed on display " + id, t);
        }
    }

    /**
     * A display created with OWN_DISPLAY_GROUP keeps its own screen-off timer, and injected
     * input does not count as user activity, so the group would eventually sleep. Report a
     * touch user-activity event for this display every few seconds while it exists.
     */
    private void startKeepAwake() {
        if ((flags & FLAG_OWN_DISPLAY_GROUP) == 0) {
            return;
        }
        Integer group = displayGroup(displayId);
        if (group != null && group.intValue() == 0) {
            Sys.log("display " + displayId + " shares the default display group; keep-awake skipped");
            return;
        }
        try {
            Object binder = Sys.staticCall("android.os.ServiceManager", "getService",
                    new Class<?>[]{String.class}, "power");
            Class<?> stub = Class.forName("android.os.IPowerManager$Stub");
            powerManager = stub.getMethod("asInterface", android.os.IBinder.class).invoke(null, binder);
            Method m = Sys.findMethod(powerManager, "userActivity", 4);
            if (m == null) {
                throw new NoSuchMethodException("userActivity(int,long,int,int)");
            }
            userActivityMethod = m;
        } catch (Throwable t) {
            Sys.warn("display keep-awake unavailable on display " + displayId, t);
            return;
        }
        awakeExecutor = Executors.newSingleThreadScheduledExecutor(new java.util.concurrent.ThreadFactory() {
            @Override
            public Thread newThread(Runnable r) {
                Thread t = new Thread(r, "crossdive-display-awake");
                t.setDaemon(true);
                return t;
            }
        });
        awakeFuture = awakeExecutor.scheduleWithFixedDelay(new Runnable() {
            @Override
            public void run() {
                poke(displayId);
            }
        }, 0, AWAKE_PERIOD_MS, TimeUnit.MILLISECONDS);
    }

    private void poke(int id) {
        if (released || id < 0 || userActivityMethod == null) {
            return;
        }
        try {
            userActivityMethod.invoke(powerManager, Integer.valueOf(id),
                    Long.valueOf(SystemClock.uptimeMillis()), Integer.valueOf(AWAKE_EVENT_TOUCH),
                    Integer.valueOf(0));
        } catch (Throwable t) {
            Sys.warn("userActivity failed on display " + id + "; keep-awake disabled", t);
            userActivityMethod = null;
            stopKeepAwake();
        }
    }

    private void stopKeepAwake() {
        if (awakeFuture != null) {
            awakeFuture.cancel(false);
            awakeFuture = null;
        }
        if (awakeExecutor != null) {
            awakeExecutor.shutdownNow();
            awakeExecutor = null;
        }
    }

    /** DisplayInfo.displayGroupId (@hide); null when unreadable. */
    private static Integer displayGroup(int id) {
        try {
            Object global = Sys.staticCall("android.hardware.display.DisplayManagerGlobal", "getInstance", null);
            Object info = Sys.invoke(global, "getDisplayInfo", new Class<?>[]{int.class}, Integer.valueOf(id));
            java.lang.reflect.Field f = info.getClass().getField("displayGroupId");
            f.setAccessible(true);
            return Integer.valueOf(f.getInt(info));
        } catch (Throwable t) {
            return null;
        }
    }

    /* ------------------------------------------------------------------ *
     * Frame pipeline
     * ------------------------------------------------------------------ */

    private void scheduleFrame() {
        if (released || pending) {
            return;
        }
        pending = true;
        long now = SystemClock.uptimeMillis();
        long wait = lastProcessedAt + FRAME_INTERVAL_MS - now;
        if (wait > 0) {
            frameHandler.postDelayed(processRunnable, wait);
        } else {
            frameHandler.post(processRunnable);
        }
    }

    private final Runnable processRunnable = new Runnable() {
        @Override
        public void run() {
            pending = false;
            lastProcessedAt = SystemClock.uptimeMillis();
            processLatest();
        }
    };

    private void processLatest() {
        if (released) {
            return;
        }
        ImageReader r = reader;
        if (r == null) {
            return;
        }
        Image image = null;
        try {
            image = r.acquireLatestImage();
        } catch (Throwable t) {
            Sys.warn("acquireLatestImage failed", t);
        }
        if (image == null) {
            return;
        }
        try {
            Image.Plane plane = image.getPlanes()[0];
            int pixelStride = plane.getPixelStride();
            int rowStride = plane.getRowStride();
            if (pixelStride <= 0) {
                return;
            }
            int strideWidth = rowStride / pixelStride;
            ByteBuffer buffer = plane.getBuffer();
            buffer.rewind();

            int rotation = currentRotation();
            synchronized (lock) {
                if (released) return;
                if (capture == null || capture.getWidth() != strideWidth || capture.getHeight() != bufferHeight) {
                    if (capture != null) {
                        capture.recycle();
                    }
                    capture = Bitmap.createBitmap(strideWidth, bufferHeight, Bitmap.Config.ARGB_8888);
                    // keep the full-resolution capture: it is the source for /screenshot
                    if (upright != null) {
                        upright.recycle();
                        upright = null;
                    }
                }
                capture.copyPixelsFromBuffer(buffer);
                drawUpright(strideWidth, rotation);
                hasFrame = true;
                frameId++;
                lock.notifyAll();
                byte[] jpeg = encodeStream(upright);
                if (jpeg != null) {
                    streamJpeg = jpeg;
                }
            }
        } catch (Throwable t) {
            Sys.warn("frame processing failed", t);
        } finally {
            try {
                image.close();
            } catch (Throwable ignored) {
                // already closed
            }
        }
    }

    private int currentRotation() {
        try {
            Display display = displayManager.getDisplay(displayId);
            return display == null ? 0 : display.getRotation();
        } catch (Throwable t) {
            return 0;
        }
    }

    /** Logical size: quarter-turn rotations swap width and height. */
    int logicalWidth() {
        int r = currentRotation();
        return (r == 1 || r == 3) ? bufferHeight : bufferWidth;
    }

    int logicalHeight() {
        int r = currentRotation();
        return (r == 1 || r == 3) ? bufferWidth : bufferHeight;
    }

    /**
     * Redraw the captured buffer into the reused full-resolution upright bitmap, applying the
     * display rotation (same transform order as Mika's DisplayFrame.kt: scale, then translate+rotate).
     */
    private void drawUpright(int strideWidth, int rotation) {
        int logicalW = (rotation == 1 || rotation == 3) ? bufferHeight : bufferWidth;
        int logicalH = (rotation == 1 || rotation == 3) ? bufferWidth : bufferHeight;
        if (upright == null || upright.getWidth() != logicalW || upright.getHeight() != logicalH) {
            if (upright != null) {
                upright.recycle();
            }
            upright = Bitmap.createBitmap(logicalW, logicalH, Bitmap.Config.ARGB_8888);
        }
        Canvas canvas = new Canvas(upright);
        canvas.save();
        float sx = logicalW / (float) logicalW;
        float sy = logicalH / (float) logicalH;
        canvas.scale(sx, sy);
        switch (rotation) {
            case 1:
                canvas.translate(0f, (float) bufferWidth);
                canvas.rotate(-90f);
                break;
            case 2:
                canvas.translate((float) bufferWidth, (float) bufferHeight);
                canvas.rotate(180f);
                break;
            case 3:
                canvas.translate((float) bufferHeight, 0f);
                canvas.rotate(90f);
                break;
            default:
                break;
        }
        Rect content = new Rect(0, 0, bufferWidth, bufferHeight);
        canvas.drawBitmap(capture, content, content, paint);
        canvas.restore();
    }

    /** Scale into a reusable buffer (stream) or a throwaway buffer (screenshot). */
    private Bitmap scaled(Bitmap source, int maxWidth, boolean reusable) {
        if (maxWidth <= 0 || source.getWidth() <= maxWidth) {
            return source;
        }
        int w = maxWidth;
        int h = Math.max(1, (int) ((long) source.getHeight() * maxWidth / source.getWidth()));
        Bitmap target;
        if (reusable) {
            if (preview == null || preview.getWidth() != w || preview.getHeight() != h
                    || preview.isRecycled()) {
                if (preview != null) {
                    preview.recycle();
                }
                preview = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
            }
            target = preview;
        } else {
            target = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        }
        Canvas canvas = new Canvas(target);
        canvas.drawBitmap(source, null, new Rect(0, 0, w, h), paint);
        return target;
    }

    /** Streaming frame: scaled into the reused preview bitmap, compressed into a reused buffer. */
    private byte[] encodeStream(Bitmap source) {
        if (source == null) {
            return null;
        }
        Bitmap target = scaled(source, STREAM_MAX_WIDTH, true);
        try {
            streamBuffer.reset();
            if (!target.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, streamBuffer)) {
                return null;
            }
            return streamBuffer.toByteArray();
        } catch (Throwable t) {
            Sys.warn("jpeg encode failed", t);
            return null;
        }
    }

    /** One-off encode for /screenshot; the scaled copy is thrown away afterwards. */
    private byte[] encodeOnce(Bitmap source, int maxWidth, int quality) {
        Bitmap temp = null;
        try {
            Bitmap target = source;
            if (maxWidth > 0 && source.getWidth() > maxWidth) {
                int w = maxWidth;
                int h = Math.max(1, (int) ((long) source.getHeight() * maxWidth / source.getWidth()));
                temp = Bitmap.createScaledBitmap(source, w, h, true);
                target = temp;
            }
            ByteArrayOutputStream out = new ByteArrayOutputStream(96 * 1024);
            if (!target.compress(Bitmap.CompressFormat.JPEG, quality, out)) {
                return null;
            }
            return out.toByteArray();
        } catch (Throwable t) {
            Sys.warn("jpeg encode failed", t);
            return null;
        } finally {
            if (temp != null) {
                temp.recycle();
            }
        }
    }

    /* ------------------------------------------------------------------ *
     * Accessors used by the HTTP layer
     * ------------------------------------------------------------------ */

    int displayId() {
        return displayId;
    }

    boolean isActive() {
        return !released && displayId >= 0;
    }

    boolean hasFrame() {
        synchronized (lock) {
            return hasFrame;
        }
    }

    int width() {
        return bufferWidth;
    }

    int height() {
        return bufferHeight;
    }

    int dpi() {
        return dpi;
    }

    int flags() {
        return flags;
    }

    boolean trusted() {
        return trusted;
    }

    String diagnostic() {
        return "virtual display " + displayId + " " + bufferWidth + "x" + bufferHeight + "@" + dpi
                + "dpi, " + createNote + " (flags=0x" + Integer.toHexString(flags) + ")"
                + (untrustedBecause == null ? "" : ", trusted attempt error: " + untrustedBecause);
    }

    /** Latest JPEG frame for /stream (already ~10 fps and scaled to STREAM_MAX_WIDTH). */
    byte[] streamFrame() {
        return streamJpeg;
    }

    static final class Frame {
        final long id;
        final int width, height;
        final byte[] jpeg;

        Frame(long id, Bitmap bitmap, byte[] jpeg) {
            this.id = id;
            this.width = bitmap.getWidth();
            this.height = bitmap.getHeight();
            this.jpeg = jpeg;
        }
    }

    /** A static app may never redraw. After a bounded wait return the last frame with its original id. */
    Frame screenshot(int maxWidth, Integer afterFrame) {
        synchronized (lock) {
            long deadline = SystemClock.uptimeMillis() + 500L;
            while (!released && afterFrame != null && frameId <= afterFrame) {
                long remaining = deadline - SystemClock.uptimeMillis();
                if (remaining <= 0) break;
                try {
                    lock.wait(remaining);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return null;
                }
            }
            if (released || !hasFrame || upright == null) return null;
            byte[] jpeg = encodeOnce(upright, maxWidth, 72);
            return jpeg == null ? null : new Frame(frameId, upright, jpeg);
        }
    }

    int screenshotWidth() {
        return logicalWidth();
    }

    int screenshotHeight() {
        return logicalHeight();
    }
}
