package dev.crossdive.helper;

import android.content.Context;
import android.content.ContextWrapper;

/**
 * ContextWrapper that reports the package name owning this process' uid.
 *
 * The system context built by ActivityThread.systemMain() says "android", but the binder
 * caller is uid 2000 (shell). DisplayManagerService rejects that combination with
 * `SecurityException: packageName must match the calling uid`, so every framework service we
 * hand this wrapper to (DisplayManager, ClipboardManager) sees "com.android.shell" instead.
 */
final class ShellContext extends ContextWrapper {

    private final String packageName;

    ShellContext(Context base, String packageName) {
        super(base);
        this.packageName = packageName;
    }

    @Override
    public String getPackageName() {
        return packageName;
    }

    @Override
    public String getOpPackageName() {
        return packageName;
    }

    @Override
    public Context getApplicationContext() {
        return this;
    }

    @Override
    public String toString() {
        return "ShellContext{" + packageName + "}";
    }
}
