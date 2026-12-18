/**
 * CrossDive Windows desktop driver.
 *
 * Owns one long-lived child process:
 *
 *   powershell -NoProfile -ExecutionPolicy Bypass -File helpers/win-helper.ps1
 *
 * which speaks the frozen DesktopHelperProtocol from `../contracts.js`
 * (JSON lines over stdin/stdout). This file is the only place that knows about
 * process lifetime, line framing, request/response ids, timeouts, crash
 * recovery and the [0,1000] <-> physical-pixel mapping.
 *
 * Contract rules honoured here:
 *   * every coordinate on the public surface is normalized to [0, 1000];
 *   * `click` flashes the overlay ripple and refreshes the status bar first;
 *   * an `emergency_stop` event from the helper is forwarded into the injected
 *     EmergencyStop before anything else happens;
 *   * constructing this class never throws — on a non-Windows host the driver
 *     simply reports `online: false`.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type {
  ActionResult,
  ClickOptions,
  DeviceDriver,
  DeviceInfo,
  OverlayStatus,
  ScreenshotData,
  ScreenState,
  ScrollOptions,
  UIElement,
} from "../contracts.js";
import {
  DEFAULT_MAX_WIDTH,
  clampNorm,
  formatElementOutline,
  normToPixel,
} from "../contracts.js";
import { globalStop, type EmergencyStop } from "../runtime/stop.js";

/* ------------------------------------------------------------------ *
 * Wire shapes (helper side, physical pixels). Not part of the frozen
 * contract: the frozen surface is DeviceDriver + DesktopHelperProtocol.
 * ------------------------------------------------------------------ */

export interface WinScreenRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface WindowsAccessibility {
  status: "available" | "permission-denied" | "unavailable";
  reason?: "session-zero" | "no-user" | "non-interactive" | "secure-desktop" | "no-window" |
    "foreground-changed" | "access-denied" | "uia-unavailable";
  note?: string;
}

/* ------------------------------------------------------------------ *
 * Voice recording. Same three-line interface on every driver;
 * deliberately NOT part of the frozen contracts.ts surface.
 * ------------------------------------------------------------------ */

export interface VoiceRecordOptions {
  /** Destination WAV path. Defaults to %TEMP%\crossdive-voice-<pid>-<ts>.wav. */
  outPath?: string;
  /** Hard stop after this many seconds. Default 20. */
  maxSec?: number;
  /** Stop this long after the last speech frame. Default 1500 ms. */
  silenceMs?: number;
}

export interface VoiceRecordResult {
  ok: boolean;
  path?: string;
  durationMs?: number;
  rmsPeak?: number;
  reason?: "silence_timeout" | "max_duration" | "esc" | "no_microphone" | "permission_denied" | "error";
  code?: string;
  message?: string;
}

/** Parsed standard 44-byte RIFF/WAVE header of a PCM recording. */
export interface WavHeaderInfo {
  riff: boolean;
  wave: boolean;
  pcm: boolean;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataBytes: number;
  durationMs: number;
}

/**
 * Validate the 44-byte RIFF header every voice recording must carry:
 * "RIFF" <size> "WAVE" "fmt " 16 PCM=1 ch rate byterate align bits "data" <len>.
 * Returns null when the buffer is shorter than 44 bytes or not a WAV.
 */
export function parseWavHeader(buf: Buffer): WavHeaderInfo | null {
  if (!buf || buf.length < 44) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF") return null;
  if (buf.toString("ascii", 8, 12) !== "WAVE") return null;
  if (buf.toString("ascii", 12, 16) !== "fmt ") return null;
  if (buf.toString("ascii", 36, 40) !== "data") return null;
  const fmtSize = buf.readUInt32LE(16);
  const format = buf.readUInt16LE(20);
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const bitsPerSample = buf.readUInt16LE(34);
  const dataBytes = buf.readUInt32LE(40);
  const frames = channels > 0 && bitsPerSample > 0 ? dataBytes / (channels * (bitsPerSample / 8)) : 0;
  return {
    riff: true,
    wave: fmtSize >= 16,
    pcm: format === 1,
    channels,
    sampleRate,
    bitsPerSample,
    dataBytes,
    durationMs: sampleRate > 0 ? Math.round((frames * 1000) / sampleRate) : 0,
  };
}

export interface WinHelperPing {
  name?: string;
  version?: string;
  os?: string;
  osVersion?: string;
  pid?: number;
  sessionId?: number;
  interactive?: boolean;
  user?: string;
  elevated?: boolean;
  once?: boolean;
  uptimeMs?: number;
  dpi?: {
    setByHelper?: boolean;
    setError?: number;
    mode?: string;
    systemDpi?: number;
    scalePercent?: number;
  };
  screen?: WinScreenRect & { primaryWidth?: number; primaryHeight?: number };
  monitors?: Array<{ device: string; primary: boolean; x: number; y: number; width: number; height: number }>;
  cursor?: { px: number; py: number; x: number; y: number };
  foreground?: { hwnd: number; title: string; class: string; pid: number; process: string };
  overlay?: {
    available: boolean;
    error: string | null;
    uiThreadId: number;
    statusHwnd: number;
    statusExStyle: number;
    statusFlags: Record<string, boolean>;
  };
  escHook?: { installed: boolean; error: string | null; handle: number; doubleTaps: number; escSeenTotal?: number; escSeenInjected?: number };
}

interface WinHelperElement {
  id: number;
  role: string;
  label: string;
  value?: string;
  x: number;
  y: number;
  bounds: [number, number, number, number];
  clickable?: boolean;
  focused?: boolean;
  offscreen?: boolean;
}

interface WinHelperScreen {
  app?: string;
  windowTitle?: string;
  windowClass?: string;
  hwnd?: number;
  pid?: number;
  width: number;
  height: number;
  virtualLeft?: number;
  virtualTop?: number;
  sessionId?: number;
  dpi?: number;
  walker?: string;
  elementCount?: number;
  elements?: WinHelperElement[];
  elementSummary?: string;
  /** Opaque UI Automation focus identity, present only when a focused element was observed. */
  focusId?: string;
  note?: string;
  imageBase64?: string;
  imageMimeType?: string;
  imageWidth?: number;
  imageHeight?: number;
  imageBlank?: boolean;
}

interface WinHelperShot {
  base64: string;
  mimeType: string;
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
  blank?: boolean;
  bytes?: number;
  sessionId?: number;
}

/** Raw `voice_record` payload from helpers/win-helper.ps1. */
interface WinHelperVoice {
  ok?: boolean;
  path?: string;
  durationMs?: number;
  rmsPeak?: number;
  reason?: string | null;
  code?: string;
  message?: string;
  bytes?: number;
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  format?: string;
  spoke?: boolean;
}

interface WinHelperPoint extends WinScreenRect {
  verification?: "focus-changed" | "content-changed" | "unchanged" | "unavailable";
  px: number;
  py: number;
  x: number;
  y: number;
}

interface WinHelperType {
  verification?: "content-changed" | "unchanged" | "unavailable" | string;
  /** UTF-16 code units entered, excluding skipped CR. */
  chars?: number;
  /** UTF-16 code units in the requested text. */
  length?: number;
  pressEnter?: boolean;
}

interface WinHelperOverlay {
  visible: boolean;
  text?: string;
  subtext?: string;
  hwnd?: number;
  exStyle?: number;
  styleFlags?: Record<string, boolean>;
  bounds?: [number, number, number, number];
  focusStolen?: boolean;
  clickThroughProof?: Record<string, unknown>;
}

interface WinHelperWindow {
  hwnd: number;
  title: string;
  class: string;
  pid: number;
  process: string;
  rectPx: [number, number, number, number];
  center: [number, number];
  minimized: boolean;
  enabled: boolean;
  foreground: boolean;
}

/* ------------------------------------------------------------------ *
 * Errors
 * ------------------------------------------------------------------ */

export type WindowsHelperErrorCode =
  | "timeout"
  | "helper_gone"
  | "helper_unavailable"
  | "unsupported_platform"
  | "disposed"
  | "unknown_element"
  | "helper_error";

export class WindowsHelperError extends Error {
  readonly code: WindowsHelperErrorCode;
  readonly cmd: string;
  readonly helperCode?: string;

  constructor(code: WindowsHelperErrorCode, message: string, cmd = "", helperCode?: string) {
    super(message);
    this.name = "WindowsHelperError";
    this.code = code;
    this.cmd = cmd;
    this.helperCode = helperCode;
  }
}

/* ------------------------------------------------------------------ *
 * Driver
 * ------------------------------------------------------------------ */

export interface WindowsDriverOptions {
  /** Explicit path to helpers/win-helper.ps1. Auto-resolved when omitted. */
  helperPath?: string;
  /** powershell.exe path override (e.g. pwsh.exe). */
  powershellPath?: string;
  /** EmergencyStop that receives `emergency_stop` events. Defaults to globalStop. */
  stop?: EmergencyStop;
  /** Per-request timeout. Default 15000 ms. */
  requestTimeoutMs?: number;
  /** Timeout for `screen` / `screenshot`. Default 30000 ms. */
  screenTimeoutMs?: number;
  /** Default screenshot width. Default 1280. */
  maxWidth?: number;
  /** Flash a ripple + refresh the status bar before every click. Default true. */
  autoFlash?: boolean;
  /** Keep the status bar text in sync with the click label. Default true. */
  updateStatusOnClick?: boolean;
  /** Restart the helper once after an unexpected exit. Default true. */
  restartOnCrash?: boolean;
  /** Logger for helper stderr / protocol noise. */
  logger?: (message: string) => void;
  /**
   * Override the child process. Used by tests to swap the PowerShell helper for
   * a fake JSON-lines script; also allows `pwsh` or a container wrapper.
   */
  launch?: { command: string; args: string[]; env?: Record<string, string> };
}

const CAPABILITIES = [
  "screen",
  "uia-tree",
  "screenshot",
  "click",
  "move",
  "drag",
  "scroll",
  "type",
  "type-unicode",
  "key",
  "windows",
  "focus",
  "overlay-status",
  "overlay-flash",
  "overlay-click-through",
  "esc-double-tap-stop",
  "voice-record",
];

const DEVICE_ID = "desktop:windows";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  cmd: string;
}

export class WindowsDriver implements DeviceDriver {
  readonly kind = "desktop" as const;
  readonly deviceId = DEVICE_ID;

  private readonly options: WindowsDriverOptions;
  private readonly stop: EmergencyStop;
  private readonly requestTimeoutMs: number;
  private readonly screenTimeoutMs: number;
  private readonly maxWidth: number;
  private readonly platformSupported: boolean;

  private child?: ChildProcess;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private buffer = "";
  private restarts = 0;
  private booting?: Promise<WinHelperPing>;
  private disposed = false;
  /** Per-child: set only once that child's first ping response is accepted. */
  private handshaken = new WeakSet<ChildProcess>();
  /** Children already signalled, so a late failure cannot kill twice. */
  private terminating = new WeakSet<ChildProcess>();
  private helperReady = false;

  private screenRect: WinScreenRect = { left: 0, top: 0, width: 1920, height: 1080 };
  private elements = new Map<number, UIElement>();
  private expected?: {
    expectedWindowId: string;
    expectedWindowTitle?: string;
    expectedFocusId?: string;
  };
  private blockedRead?: string;
  private lastStderr = "";
  private lastEvent?: Record<string, unknown>;

  constructor(options: WindowsDriverOptions = {}) {
    this.options = options;
    this.stop = options.stop ?? globalStop;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.screenTimeoutMs = options.screenTimeoutMs ?? 30_000;
    this.maxWidth = options.maxWidth ?? DEFAULT_MAX_WIDTH;
    this.platformSupported = process.platform === "win32" || options.launch !== undefined;
  }

  /* ---------------------------------------------------------------- *
   * Public surface
   * ---------------------------------------------------------------- */

  async listDevices(): Promise<DeviceInfo[]> {
    if (!this.platformSupported) return [this.offline("windows helper only runs on win32 hosts")];
    try {
      const ping = await this.ensureReady();
      if (ping.interactive === false || ping.sessionId === 0) {
        return [this.offline(ping.sessionId === 0
          ? "unavailable: [session-zero] Session 0 (SSH/service). 请在目标机已登录的桌面直接运行助手。"
          : "unavailable: [non-interactive] 请在目标机的交互桌面直接运行助手。")];
      }
      return [
        {
          id: DEVICE_ID,
          kind: "desktop",
          name: "Windows desktop",
          os: "windows",
          width: ping.screen?.width,
          height: ping.screen?.height,
          online: true,
          capabilities: [...CAPABILITIES],
          details: {
            helperVersion: ping.version,
            osVersion: ping.osVersion,
            sessionId: ping.sessionId,
            interactive: ping.interactive,
            elevated: ping.elevated,
            dpi: ping.dpi,
            monitors: ping.monitors,
            overlay: ping.overlay,
            escHook: ping.escHook,
            restarts: this.restarts,
          },
        },
      ];
    } catch (err) {
      return [this.offline(describeError(err))];
    }
  }

  /** Probe the foreground UIA root without starting the overlay, Esc hook or capture. */
  async checkPermission(id: "accessibility"): Promise<WindowsAccessibility> {
    if (this.disposed) throw new WindowsHelperError("disposed", "Windows driver has been disposed");
    if (!this.platformSupported || id !== "accessibility") {
      throw new WindowsHelperError("unsupported_platform", "Windows accessibility requires a Windows desktop");
    }
    const { command, args } = this.resolveLaunch();
    const { stdout } = await promisify(execFile)(command, [...args, "-CheckAccessibility"], {
      windowsHide: true,
      timeout: this.screenTimeoutMs,
      env: { ...process.env, CROSSDIVE_HELPER: "1", ...this.options.launch?.env },
    });
    const result = JSON.parse(stdout);
    if (
      !["available", "permission-denied", "unavailable"].includes(result?.status) ||
      (result.note !== undefined && typeof result.note !== "string")
    ) {
      throw new WindowsHelperError("helper_error", "Invalid Windows accessibility response", "permissions");
    }
    return { status: result.status, ...(result.note ? { note: result.note } : {}),
      ...(typeof result.reason === "string" ? { reason: result.reason } : {}) };
  }

  /** A CLI invocation can bind the window observed by an earlier screen command. */
  expectWindow(windowId: string, windowTitle?: string, focusId?: string): void {
    if (!/^[1-9]\d*:-?[1-9]\d*$/.test(windowId)) {
      throw new WindowsHelperError("helper_error", "Invalid foreground identity. Read the target window again.");
    }
    this.expected = {
      expectedWindowId: windowId,
      expectedWindowTitle: windowTitle,
      ...(typeof focusId === "string" && focusId.length > 0 ? { expectedFocusId: focusId } : {}),
    };
  }

  private async inputTarget(): Promise<Record<string, unknown>> {
    if (this.blockedRead) throw new WindowsHelperError("helper_error", this.blockedRead);
    const ping = await this.ensureReady();
    if (this.expected) {
      return {
        expectedWindowId: this.expected.expectedWindowId,
        expectedWindowTitle: this.expected.expectedWindowTitle,
      };
    }
    const fg = ping.foreground;
    if (!fg?.pid || !fg.hwnd || ping.sessionId === 0 || ping.interactive === false)
      throw new WindowsHelperError("helper_error", "No verified foreground window. Read the target window again.");
    return { expectedWindowId: `${fg.pid}:${fg.hwnd}`, expectedWindowTitle: fg.title };
  }

  /**
   * Typing only ever targets the window/focus pair observed by the latest
   * successful screen read. The ping's foreground window is not an observation
   * of UIA focus and must never be used here.
   */
  private typeTarget(): { expectedWindowId: string; expectedWindowTitle?: string; expectedFocusId: string } {
    if (this.blockedRead) throw new WindowsHelperError("helper_error", this.blockedRead);
    if (!this.expected) {
      throw new WindowsHelperError(
        "helper_error",
        "No observed foreground window or focus. Read the target window again before typing."
      );
    }
    if (!this.expected.expectedFocusId) {
      throw new WindowsHelperError(
        "helper_error",
        "No UI Automation focus ID was observed for this window. Read the target window again before typing; this driver will not guess or reuse a typing target."
      );
    }
    return {
      expectedWindowId: this.expected.expectedWindowId,
      expectedWindowTitle: this.expected.expectedWindowTitle,
      expectedFocusId: this.expected.expectedFocusId,
    };
  }

  async getScreenState(
    deviceId: string,
    opts: { includeImage?: boolean; maxWidth?: number; displayId?: number } = {}
  ): Promise<ScreenState & { windowId?: string; focusId?: string }> {
    void deviceId;
    void opts.displayId;
    this.elements.clear();
    this.expected = undefined;
    this.blockedRead = "Read the target window again before issuing input.";
    const params = { includeImage: opts.includeImage === true, maxWidth: opts.maxWidth ?? this.maxWidth };
    let result = await this.request<WinHelperScreen>("screen", params, this.screenTimeoutMs);
    if (/^unavailable: (?:\[foreground-changed\]|foreground window changed during UI Automation)/i.test(result.note ?? "")) {
      await new Promise(resolve => setTimeout(resolve, 80));
      result = await this.request<WinHelperScreen>("screen", params, this.screenTimeoutMs);
    }
    this.absorbRect({ ...result, left: result.virtualLeft, top: result.virtualTop });
    const denied = /^(?:unavailable|permission-denied):/i.test(result.note ?? "");
    if (denied || !result.hwnd || !result.pid || result.sessionId === 0 || result.note?.includes("tree walked from the desktop root")) {
      this.blockedRead = denied ? result.note : result.sessionId === 0
        ? "unavailable: [session-zero] Session 0 (SSH/service). 请在目标机已登录的桌面直接运行助手。"
        : "unavailable: [no-window] bring a normal application window to the foreground and retry.";
      return {
        deviceId: DEVICE_ID,
        kind: "desktop",
        width: result.width,
        height: result.height,
        elements: [],
        elementSummary: "",
        note: this.blockedRead,
      };
    }
    const elements = this.indexElements(result.elements);
    const summary = result.elementSummary || formatElementOutline(elements);
    const windowId = `${result.pid}:${result.hwnd}`;
    const focusId = typeof result.focusId === "string" && result.focusId.length > 0 ? result.focusId : undefined;
    this.expectWindow(windowId, result.windowTitle, focusId);
    this.blockedRead = undefined;
    const state: ScreenState & { windowId: string; focusId?: string } = {
      windowId,
      deviceId: DEVICE_ID,
      kind: "desktop",
      activeApp: result.app || undefined,
      windowTitle: result.windowTitle || undefined,
      width: result.width,
      height: result.height,
      elements,
      elementSummary: summary,
    };
    if (focusId !== undefined) state.focusId = focusId;
    if (result.imageBase64) {
      state.screenshotBase64 = result.imageBase64;
      state.screenshotMime = "image/jpeg";
    }
    if (result.note) state.note = result.note;
    if (elements.length === 1 && elements[0].role === "Pane") {
      state.note = "UI Automation 仅识别窗口外框，无法确认内部控件。请切到本地目标应用并重新读屏，勿向远程查看器盲发输入。";
      delete state.focusId;
      this.expected = undefined;
      this.blockedRead = state.note;
      this.elements.clear();
    }
    return state;
  }

  async takeScreenshot(deviceId: string, opts: { maxWidth?: number; displayId?: number } = {}): Promise<ScreenshotData> {
    void deviceId;
    void opts.displayId;
    const shot = await this.request<WinHelperShot>(
      "screenshot",
      { maxWidth: opts.maxWidth ?? this.maxWidth },
      this.screenTimeoutMs
    );
    this.screenRect = {
      left: this.screenRect.left,
      top: this.screenRect.top,
      width: shot.logicalWidth,
      height: shot.logicalHeight,
    };
    return {
      base64: shot.base64,
      mimeType: "image/jpeg",
      width: shot.width,
      height: shot.height,
      logicalWidth: shot.logicalWidth,
      logicalHeight: shot.logicalHeight,
    };
  }

  async click(deviceId: string, opts: ClickOptions): Promise<ActionResult> {
    void deviceId;
    const target = await this.inputTarget();

    let xNorm = opts.x;
    let yNorm = opts.y;
    let label = opts.label;

    if (opts.elementId !== undefined) {
      const el = this.elements.get(opts.elementId);
      if (!el) {
        throw new WindowsHelperError(
          "unknown_element",
          `unknown elementId ${opts.elementId}: call getScreenState() first (${this.elements.size} ids cached)`,
          "click"
        );
      }
      xNorm = el.x;
      yNorm = el.y;
      Object.assign(target, { elementId: el.id, elementRole: el.role, elementLabel: el.label, elementX: el.x, elementY: el.y });
      if (label === undefined) label = el.label;
    }

    const gx = clampNorm(xNorm ?? 500);
    const gy = clampNorm(yNorm ?? 500);
    const { px, py } = this.toPixels(gx, gy);
    const shown = label && label.length > 0 ? label : `(${gx}, ${gy})`;

    if (this.options.autoFlash !== false) {
      // Ripple first: the helper returns as soon as the frame is on screen.
      await this.request("overlay_flash", { px, py, label: shown }, this.requestTimeoutMs);
    }
    if (this.options.updateStatusOnClick !== false) {
      await this.request("overlay_status", { text: `Clicking "${truncate(shown, 48)}"` }, this.requestTimeoutMs);
    }

    const result = await this.request<WinHelperPoint>("click", {
      ...target,
      px,
      py,
      button: opts.button ?? "left",
      double: opts.double === true,
      label: shown,
    });

    const verification = result.verification ?? "unavailable";
    const confirmed = verification === "focus-changed" || verification === "content-changed";
    this.elements.clear();
    return {
      ok: confirmed,
      deviceId: DEVICE_ID,
      action: "click",
      message: confirmed ? `clicked ${shown} at px=(${px},${py}) norm=(${result.x},${result.y}) · ${verification}`
        : `已发送点击 ${shown}，未确认效果（${verification}）。请重新读屏核对，不要自动重复点击。`,
      coords: { x: result.x, y: result.y, px, py },
      data: { verification, button: opts.button ?? "left", double: opts.double === true, elementId: opts.elementId },
    };
  }

  async typeText(deviceId: string, text: string, opts: { pressEnter?: boolean } = {}): Promise<ActionResult> {
    void deviceId;
    const target = this.typeTarget();
    const pressEnter = opts.pressEnter === true;
    // The native helper skips CR even though it stays in `length`; count the
    // UTF-16 units it will actually enter so exact confirmation can be checked.
    const expectedChars = utf16TypedUnits(text);
    const expectedLength = text.length;
    const result = await this.request<WinHelperType>("type", {
      ...target,
      text,
      pressEnter,
    });

    const confirmed =
      result.verification === "content-changed" &&
      result.chars === expectedChars &&
      result.length === expectedLength &&
      result.pressEnter === pressEnter;
    if (confirmed) {
      return {
        ok: true,
        deviceId: DEVICE_ID,
        action: "type",
        message: `typed ${result.chars} chars${pressEnter ? " + Enter" : ""} · content-changed verified via SendInput KEYEVENTF_UNICODE (clipboard untouched)`,
        data: {
          verification: "content-changed",
          chars: result.chars,
          length: result.length,
          pressEnter: result.pressEnter,
          unicode: true,
        },
      };
    }

    const verification = result.verification === "unchanged" ? "unchanged" : "unavailable";
    return {
      ok: false,
      deviceId: DEVICE_ID,
      action: "type",
      message: `已发送输入，但未确认精确文本（${verification}）。请重新读屏核对后再决定，不要自动重复输入。`,
      data: {
        verification,
        ...(typeof result.chars === "number" ? { chars: result.chars } : {}),
        ...(typeof result.length === "number" ? { length: result.length } : {}),
        ...(typeof result.pressEnter === "boolean" ? { pressEnter: result.pressEnter } : {}),
      },
    };
  }

  async keyPress(deviceId: string, keys: string): Promise<ActionResult> {
    void deviceId;
    const result = await this.request<{ keys?: string; vk?: number }>("key", { ...await this.inputTarget(), keys });
    return {
      ok: true,
      deviceId: DEVICE_ID,
      action: "key",
      message: `sent key chord "${keys}" (vk=${result.vk ?? "?"})`,
      data: { keys },
    };
  }

  async scroll(deviceId: string, opts: ScrollOptions): Promise<ActionResult> {
    void deviceId;
    const target = await this.inputTarget();
    const { px, py } = this.toPixels(opts.x ?? 500, opts.y ?? 500);
    const result = await this.request<{ direction?: string; amount?: number }>("scroll", {
      ...target,
      direction: opts.direction,
      amount: opts.amount ?? 3,
      px,
      py,
    });
    return {
      ok: true,
      deviceId: DEVICE_ID,
      action: "scroll",
      message: `scrolled ${result.direction ?? opts.direction} by ${result.amount ?? opts.amount ?? 3}`,
      coords: { x: clampNorm(opts.x ?? 500), y: clampNorm(opts.y ?? 500), px, py },
    };
  }

  async showOverlayStatus(status: OverlayStatus): Promise<void> {
    await this.ensureReady();
    if (!status.visible) {
      await this.hideOverlay();
      return;
    }
    await this.request("overlay_status", { text: status.text, subtext: status.subtext ?? "" });
  }

  async flashOverlayClick(xNorm: number, yNorm: number, label?: string): Promise<void> {
    await this.ensureReady();
    const { px, py } = this.toPixels(xNorm, yNorm);
    await this.request("overlay_flash", { px, py, label: label ?? "" });
  }

  async hideOverlay(): Promise<void> {
    await this.request("overlay_hide", {});
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    this.child = undefined;
    this.failPending(new WindowsHelperError("disposed", "driver disposed", ""));
    if (!child) return;
    try {
      child.stdin?.write(JSON.stringify({ id: "shutdown", cmd: "shutdown" }) + "\n");
    } catch {
      /* stdin may already be closed */
    }
    await new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        child.off("exit", finish);
        resolve();
      };
      child.once("exit", finish);
      timer = setTimeout(() => {
        // The helper may have exited cleanly just before the timeout fired.
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill();
          } catch {
            /* already gone */
          }
        }
        finish();
      }, 1500);
    });
  }

  /* ---------------------------------------------------------------- *
   * Diagnostics outside the frozen DeviceDriver surface.
   * Used by `crossdive doctor` / the demo; safe to call anytime.
   * ---------------------------------------------------------------- */

  /** Round-trip the helper's own Esc x2 judgement (no human keypress needed). */
  async debugEsc(opts: { injectEsc?: boolean } = {}): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("debug_esc", { injectEsc: opts.injectEsc === true }, this.screenTimeoutMs);
  }

  /** Prove SendInput KEYEVENTF_UNICODE by typing into a probe window and reading it back. */
  async selfTestType(text = "CrossDive \u4E2D\u6587 OK"): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("debug_type_probe", { text }, this.screenTimeoutMs);
  }

  /** Raw helper ping (capabilities, session, DPI, overlay + hook state). */
  async describe(): Promise<WinHelperPing> {
    return this.ensureReady();
  }

  /** Last unsolicited event line the helper pushed (e.g. emergency_stop). */
  get lastHelperEvent(): Record<string, unknown> | undefined {
    return this.lastEvent;
  }

  /* ---------------------------------------------------------------- *
   * Voice recording (optional, not part of the frozen DeviceDriver)
   * ---------------------------------------------------------------- */

  /**
   * Record 16 kHz / 16-bit / mono PCM into a standard 44-byte-header WAV.
   *
   * Runs through the same long-lived helper process and the same id pairing as
   * every other command; the per-request timeout is `maxSec + 10s` so the
   * helper's own silence/`maxSec`/Esc stop is always the one that fires first.
   * Never throws: every failure becomes `{ ok: false, code, message }`.
   */
  async recordVoice(opts: VoiceRecordOptions = {}): Promise<VoiceRecordResult> {
    const maxSec = clampNumber(opts.maxSec, 20, 1, 300);
    const silenceMs = clampNumber(opts.silenceMs, 1500, 200, 60_000);
    const params: Record<string, unknown> = { maxSec, silenceMs };
    if (typeof opts.outPath === "string" && opts.outPath.trim().length > 0) params.outPath = opts.outPath;

    let raw: WinHelperVoice;
    try {
      raw = await this.request<WinHelperVoice>("voice_record", params, maxSec * 1000 + 10_000);
    } catch (err) {
      const code = err instanceof WindowsHelperError ? err.helperCode ?? err.code : "error";
      return { ok: false, code, message: describeError(err), reason: "error" };
    }

    if (!raw || raw.ok !== true) {
      const code = typeof raw?.code === "string" ? raw.code : "error";
      return {
        ok: false,
        code,
        message: typeof raw?.message === "string" ? raw.message : "voice_record failed",
        reason: code === "no_microphone" || code === "permission_denied" ? code : "error",
      };
    }

    const result: VoiceRecordResult = { ok: true };
    if (typeof raw.path === "string" && raw.path.length > 0) {
      result.path = raw.path;
      // Trust the file over the metadata: recompute the duration from the real
      // 44-byte header so a truncated write can never report a longer clip.
      const head = await readWavHeader(raw.path);
      if (head && head.durationMs > 0) result.durationMs = head.durationMs;
    }
    if (result.durationMs === undefined && typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)) {
      result.durationMs = Math.max(0, Math.round(raw.durationMs));
    }
    if (typeof raw.rmsPeak === "number" && Number.isFinite(raw.rmsPeak)) {
      result.rmsPeak = Math.round(raw.rmsPeak * 10_000) / 10_000;
    }
    const reason = normalizeVoiceReason(raw.reason);
    if (reason) result.reason = reason;
    return result;
  }

  /* ---------------------------------------------------------------- *
   * Process + protocol plumbing
   * ---------------------------------------------------------------- */

  private async ensureReady(): Promise<WinHelperPing> {
    if (this.disposed) throw new WindowsHelperError("disposed", "Windows driver has been disposed", "");
    if (!this.platformSupported) {
      throw new WindowsHelperError(
        "unsupported_platform",
        `Windows helper cannot run on ${process.platform}: needs win32 or an explicit launch override`,
        ""
      );
    }
    if (!this.booting) {
      this.booting = this.boot();
      // Never leave an unhandled rejection behind when callers only probe later.
      this.booting.catch(() => undefined);
    }
    return this.booting;
  }

  private async boot(): Promise<WinHelperPing> {
    const launch = this.resolveLaunch();
    if (!launch.command) {
      throw new WindowsHelperError("helper_unavailable", "helpers/win-helper.ps1 not found", "");
    }
    const child = spawn(launch.command, launch.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, CROSSDIVE_HELPER: "1", ...(this.options.launch?.env ?? {}) },
    });
    this.child = child;
    this.buffer = "";
    this.lastStderr = "";
    this.lastEvent = undefined;
    this.helperReady = false;

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    // Must exist before the first stdin write, otherwise a helper that closes
    // its pipe makes Node surface an uncaught EPIPE.
    child.stdin?.on("error", (err) => {
      this.onStdinError(child, err);
    });
    child.stdout?.on("data", (chunk: string) => {
      if (this.child === child) this.onStdout(chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.lastStderr = (this.lastStderr + chunk).slice(-4000);
      this.log(chunk.trim());
    });
    child.on("error", (err) => {
      if (this.child !== child) return;
      this.log(`helper spawn error: ${describeError(err)}`);
      this.failPending(new WindowsHelperError("helper_gone", `helper spawn error: ${describeError(err)}`, ""));
    });
    child.on("exit", (code, signal) => {
      if (this.child === child) this.onChildExit(child, code, signal);
    });

    try {
      const ping = await this.send<WinHelperPing>("ping", {}, this.screenTimeoutMs);
      if (this.child !== child) {
        throw new WindowsHelperError("helper_gone", "windows helper exited during startup", "ping");
      }
      this.handshaken.add(child);
      this.absorbRect(ping.screen);
      return ping;
    } catch (err) {
      // A timed-out startup must not pin a failed promise or restart behind the caller's back.
      if (this.child === child) {
        this.child = undefined;
        this.booting = undefined;
        this.helperReady = false;
        this.terminateChild(child);
      }
      throw err;
    }
  }

  private resolveLaunch(): { command: string; args: string[] } {
    if (this.options.launch) return this.options.launch;
    const helper = this.resolveHelperPath();
    const exe = this.options.powershellPath ?? "powershell.exe";
    return {
      command: exe,
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", helper],
    };
  }

  /**
   * helpers/win-helper.ps1 ships next to the package root (`files: ["helpers"]`),
   * so resolve it relative to this module for both `tsx src/` and `dist/src/`.
   */
  private resolveHelperPath(): string {
    if (this.options.helperPath) return this.options.helperPath;
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(here, "../../../helpers/win-helper.ps1"), // dist/src/drivers -> <root>/helpers
      path.resolve(here, "../../helpers/win-helper.ps1"), // src/drivers -> <root>/helpers
      path.resolve(process.cwd(), "helpers/win-helper.ps1"),
      path.resolve(process.cwd(), "../helpers/win-helper.ps1"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    return candidates[0];
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const raw = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (raw.trim().length > 0) this.onLine(raw);
      index = this.buffer.indexOf("\n");
    }
    // Guard against a helper that forgets the newline: never grow unbounded.
    if (this.buffer.length > 8 * 1024 * 1024) this.buffer = "";
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.log(`non-json line from helper: ${truncate(line, 200)}`);
      return;
    }
    const id = message.id;
    if (typeof id === "string" || typeof id === "number") {
      const pending = this.pending.get(String(id));
      if (pending) {
        this.pending.delete(String(id));
        clearTimeout(pending.timer);
        if (message.ok === false) {
          pending.reject(
            new WindowsHelperError(
              "helper_error",
              String(message.error ?? "helper returned ok:false"),
              pending.cmd,
              message.code === undefined ? undefined : String(message.code)
            )
          );
        } else {
          // A ping response (not the unsolicited `ready` event) is the only
          // proof that this child completed the protocol handshake.
          if (pending.cmd === "ping" && this.child) this.handshaken.add(this.child);
          pending.resolve(message.result);
        }
        return;
      }
    }
    if (typeof message.event === "string") {
      this.onEvent(message);
      return;
    }
    this.log(`unmatched helper line: ${truncate(line, 200)}`);
  }

  private onEvent(event: Record<string, unknown>): void {
    this.lastEvent = event;
    const name = String(event.event);
    if (name === "emergency_stop") {
      const reason = String(event.reason ?? "esc_double_tap");
      // Forward into the injected EmergencyStop before any other work.
      this.stop.trigger(reason === "sigint" ? "sigint" : "esc_double_tap");
      this.log(`emergency_stop received from helper (${reason})`);
      return;
    }
    if (name === "ready") {
      this.helperReady = true;
      this.log(`helper ready: ${String(event.detail ?? "")}`);
    }
    else if (name === "log") this.log(`helper log: ${String(event.detail ?? "")}`);
  }

  private onChildExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    const established = this.handshaken.has(child);
    this.child = undefined;
    this.booting = undefined;
    this.helperReady = false;
    this.failPending(
      new WindowsHelperError(
        "helper_gone",
        `windows helper exited (code=${code ?? "null"}, signal=${signal ?? "null"})${this.lastStderr ? `: ${truncate(this.lastStderr, 300)}` : ""}`,
        ""
      )
    );
    if (this.disposed) return;
    // An exit before the first accepted ping is a failed boot, not a runtime
    // crash: restarting it would hide the failure and burn the crash budget.
    if (!established) return;
    if (this.options.restartOnCrash === false) return;
    if (this.restarts >= 1) {
      this.log("helper crashed again; not restarting (restart budget exhausted)");
      return;
    }
    this.restarts += 1;
    this.log(`helper exited unexpectedly; restarting (attempt ${this.restarts})`);
    // Re-boot lazily so a failed restart surfaces on the next real request.
    this.booting = this.boot();
    this.booting.catch(() => undefined);
  }

  /**
   * The helper closed its stdin pipe (EPIPE / ERR_STREAM_DESTROYED). Reject
   * whatever this child still owed, retire only this child, and clear the boot
   * promise so the next explicit request can start a fresh helper. Late errors
   * from an already-retired child are ignored so they can never touch a newer
   * one.
   */
  private onStdinError(child: ChildProcess, err: unknown): void {
    if (this.child !== child) {
      this.log(`late helper stdin error ignored: ${describeError(err)}`);
      return;
    }
    const message = describeError(err);
    this.log(`helper stdin error: ${message}`);
    this.child = undefined;
    this.booting = undefined;
    this.helperReady = false;
    this.handshaken.delete(child);
    this.failPending(new WindowsHelperError("helper_gone", `windows helper stdin closed: ${message}`, ""));
    this.terminateChild(child);
  }

  /** Signal a failed child at most once; exit/dispose paths may follow later. */
  private terminateChild(child: ChildProcess): void {
    if (this.terminating.has(child)) return;
    this.terminating.add(child);
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  }

  private failPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  private async request<T>(cmd: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (this.disposed) throw new WindowsHelperError("disposed", "Windows driver has been disposed", cmd);
    await this.ensureReady();
    return this.send<T>(cmd, params, timeoutMs ?? this.requestTimeoutMs);
  }

  private send<T>(cmd: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const child = this.child;
    if (!child || child.exitCode !== null || !child.stdin || child.stdin.destroyed) {
      return Promise.reject(
        new WindowsHelperError("helper_gone", `windows helper is not running (cmd=${cmd})`, cmd)
      );
    }
    const id = `r${++this.seq}`;
    const payload = JSON.stringify(params === undefined ? { id, cmd } : { id, cmd, params });
    const ms = timeoutMs ?? this.requestTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const detail = cmd !== "ping" ? "" : this.helperReady
          ? "。Windows 助手已就绪，但未返回进程间握手响应。"
          : "。PowerShell 助手未报告就绪，请检查 win-helper.ps1 的加载与启动。";
        reject(new WindowsHelperError("timeout", `windows helper timeout after ${ms}ms (cmd=${cmd})${detail}`, cmd));
      }, ms);
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        cmd,
      });
      try {
        child.stdin!.write(payload + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new WindowsHelperError("helper_gone", `failed to write to helper stdin: ${describeError(err)}`, cmd));
      }
    });
  }

  /* ---------------------------------------------------------------- *
   * Geometry + cache
   * ---------------------------------------------------------------- */

  private absorbRect(rect?: Partial<WinScreenRect> | null): void {
    if (!rect) return;
    const left = Number(rect.left ?? 0);
    const top = Number(rect.top ?? 0);
    const width = Number(rect.width ?? 0);
    const height = Number(rect.height ?? 0);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      this.screenRect = { left, top, width, height };
    }
  }

  /** [0,1000] -> physical pixels of the virtual desktop (origin aware). */
  toPixels(xNorm: number, yNorm: number): { px: number; py: number } {
    const { left, top, width, height } = this.screenRect;
    return {
      px: left + normToPixel(clampNorm(xNorm), width),
      py: top + normToPixel(clampNorm(yNorm), height),
    };
  }

  /** Physical pixels -> [0,1000] (inverse of toPixels; used by diagnostics). */
  toNorm(px: number, py: number): { x: number; y: number } {
    const { left, top, width, height } = this.screenRect;
    return {
      x: clampNorm(((px - left) / Math.max(1, width)) * 1000),
      y: clampNorm(((py - top) / Math.max(1, height)) * 1000),
    };
  }

  get screenBounds(): WinScreenRect {
    return { ...this.screenRect };
  }

  get elementCacheSize(): number {
    return this.elements.size;
  }

  private indexElements(raw?: WinHelperElement[]): UIElement[] {
    this.elements.clear();
    if (!Array.isArray(raw)) return [];
    const out: UIElement[] = [];
    for (const item of raw) {
      if (!item || typeof item.id !== "number") continue;
      const bounds: [number, number, number, number] = Array.isArray(item.bounds)
        ? [
            clampNorm(item.bounds[0] ?? 0),
            clampNorm(item.bounds[1] ?? 0),
            clampNorm(item.bounds[2] ?? 0),
            clampNorm(item.bounds[3] ?? 0),
          ]
        : [0, 0, 0, 0];
      const element: UIElement = {
        id: item.id,
        role: String(item.role ?? "Unknown"),
        label: String(item.label ?? ""),
        x: clampNorm(item.x ?? (bounds[0] + bounds[2]) / 2),
        y: clampNorm(item.y ?? (bounds[1] + bounds[3]) / 2),
        bounds,
        clickable: item.clickable === true,
        focused: item.focused === true,
      };
      if (item.value !== undefined) element.value = String(item.value);
      out.push(element);
      this.elements.set(element.id, element);
    }
    return out;
  }

  private offline(reason: string): DeviceInfo {
    return {
      id: DEVICE_ID,
      kind: "desktop",
      name: "Windows desktop",
      os: "windows",
      online: false,
      capabilities: [],
      details: {
        reason,
        platform: process.platform,
        helperPath: this.options.launch ? undefined : this.resolveHelperPath(),
        stderr: this.lastStderr ? truncate(this.lastStderr, 500) : undefined,
      },
    };
  }

  private log(message: string): void {
    if (!message) return;
    this.options.logger?.(message);
  }
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}\u2026`;
}

/** UTF-16 code units the native helper enters: everything except skipped CR. */
function utf16TypedUnits(text: string): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 0x0d) units++;
  }
  return units;
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

const VOICE_REASONS = new Set(["silence_timeout", "max_duration", "esc", "no_microphone", "permission_denied", "error"]);

function normalizeVoiceReason(value: unknown): VoiceRecordResult["reason"] | undefined {
  if (typeof value !== "string") return undefined;
  return VOICE_REASONS.has(value) ? (value as VoiceRecordResult["reason"]) : undefined;
}

function clampNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Read the first 44 bytes of a recording and validate the RIFF/WAVE header. */
export async function readWavHeader(file: string): Promise<WavHeaderInfo | null> {
  try {
    const buf = await readFile(file);
    return parseWavHeader(buf);
  } catch {
    return null;
  }
}

/** Convenience factory mirroring the other platform drivers. */
export function createWindowsDriver(options?: WindowsDriverOptions): WindowsDriver {
  return new WindowsDriver(options);
}
