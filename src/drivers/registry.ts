/**
 * Device driver registry — the ONE seam between platform drivers and every
 * consumer (CLI, MCP server, Strata loop).
 *
 * Platform wiring lives in `createDriverSet()`: the desktop driver for the host
 * platform plus the Android driver (which reports `online:false` when adb is
 * missing instead of failing).
 */

import type { DeviceDriver, DeviceInfo, DeviceKind } from "../contracts.js";
import { globalStop } from "../runtime/stop.js";
import { AndroidDriver } from "./android.js";
import { LinuxDriver } from "./linux.js";
import { MacOsDriver } from "./macos.js";
import { WindowsDriver } from "./windows.js";

export interface RegisteredDriver {
  driver: DeviceDriver;
  /** Human-readable platform tag, e.g. "macos" | "windows" | "linux" | "android". */
  platform: string;
  /** Lower number wins when several desktop drivers are present. */
  priority: number;
}

export class DriverRegistry {
  private readonly desktop: RegisteredDriver[] = [];
  private readonly android: RegisteredDriver[] = [];

  register(driver: DeviceDriver, platform: string, priority = 100): void {
    const entry: RegisteredDriver = { driver, platform, priority };
    const bucket = driver.kind === "android" ? this.android : this.desktop;
    bucket.push(entry);
    bucket.sort((a, b) => a.priority - b.priority);
  }

  has(kind: DeviceKind): boolean {
    return this.bucket(kind).length > 0;
  }

  /** Highest-priority driver for a kind, or undefined when absent. */
  get(kind: DeviceKind): DeviceDriver | undefined {
    return this.bucket(kind)[0]?.driver;
  }

  getAll(kind: DeviceKind): DeviceDriver[] {
    return this.bucket(kind).map((r) => r.driver);
  }

  /** Route a device id like "android:emulator-5554" or "desktop". */
  resolve(deviceId?: string): DeviceDriver | undefined {
    if (!deviceId) return this.get("desktop") ?? this.get("android");
    if (deviceId.startsWith("android")) return this.get("android");
    return this.get("desktop") ?? this.get("android");
  }

  async listDevices(): Promise<DeviceInfo[]> {
    const out: DeviceInfo[] = [];
    for (const kind of ["desktop", "android"] as DeviceKind[]) {
      for (const { driver, platform } of this.bucket(kind)) {
        try {
          const devices = await driver.listDevices();
          for (const d of devices) out.push({ ...d, details: { ...(d.details ?? {}), platform } });
        } catch (err) {
          out.push(offlinePlaceholder(kind, platform, err));
        }
      }
    }
    return out;
  }

  async dispose(): Promise<void> {
    for (const kind of ["desktop", "android"] as DeviceKind[]) {
      for (const { driver } of this.bucket(kind)) {
        try {
          await driver.dispose?.();
        } catch {
          /* best-effort teardown */
        }
      }
    }
    this.desktop.length = 0;
    this.android.length = 0;
  }

  private bucket(kind: DeviceKind): RegisteredDriver[] {
    return kind === "android" ? this.android : this.desktop;
  }
}

function offlinePlaceholder(kind: DeviceKind, platform: string, err: unknown): DeviceInfo {
  return {
    id: `${kind}:${platform}`,
    kind,
    name: platform,
    os: platform,
    online: false,
    capabilities: [],
    details: { error: err instanceof Error ? err.message : String(err) },
  };
}

/**
 * Build the driver set for this host:
 *   darwin  -> MacOsDriver   (native helper + click-through overlay)
 *   win32   -> WindowsDriver (PowerShell + inline C# helper)
 *   linux   -> LinuxDriver   (scrot/grim + xdotool/ydotool, degrades when headless)
 *   always  -> AndroidDriver (adb; online:false without a device)
 *
 * `platform` is injectable so tests can assert the wiring without switching OS.
 */
export async function createDriverSet(opts: { platform?: NodeJS.Platform } = {}): Promise<DriverRegistry> {
  const registry = new DriverRegistry();
  const platform =
    opts.platform ??
    ((process.env.CROSSDIVE_PLATFORM as NodeJS.Platform | undefined) || process.platform);

  if (platform === "darwin") {
    registry.register(new MacOsDriver({ stop: globalStop }), "macos", 10);
  } else if (platform === "win32") {
    registry.register(new WindowsDriver({ stop: globalStop }), "windows", 10);
  } else if (platform === "linux") {
    registry.register(new LinuxDriver(), "linux", 10);
  }

  registry.register(new AndroidDriver(), "android", 20);
  return registry;
}

/** Resolve the driver for a device spec, throwing a readable error. */
export function requireDriver(registry: DriverRegistry, deviceId?: string): DeviceDriver {
  const driver = registry.resolve(deviceId);
  if (!driver) {
    throw new Error(
      `No driver registered for "${deviceId ?? "desktop"}" on ${process.platform}. Run \`crossdive doctor\` for details.`
    );
  }
  return driver;
}
