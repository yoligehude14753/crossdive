/**
 * macOS desktop driver.
 *
 * Owns the lifecycle of the native helper (helpers/macos-helper.m):
 *   source sha256 -> ~/.cache/crossdive/macos-helper-<hash>  (clang -fobjc-arc)
 *   spawned once, spoken to with JSON-lines on stdin/stdout.
 *
 * Everything the model sees is normalized to [0, 1000]; the helper only ever
 * receives real screen points (display frame size in points, not Retina pixels).
 *
 * Voice (`recordVoice` / `listenVoice`) is exposed on this class only — it is
 * deliberately NOT part of the cross-platform DeviceDriver contract, because
 * Windows/Linux capture through different facilities and the ASR runtime routes
 * per-platform anyway.
 */

import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  clampNorm,
  formatElementOutline,
  normToPixel,
  type ActionResult,
  type ClickOptions,
  type DeviceDriver,
  type DeviceInfo,
  type PermissionsResult,
  type ScreenState,
  type ScreenshotData,
  type ScrollOptions,
  type UIElement,
} from "../contracts.js";
import type { EmergencyStop } from "../runtime/stop.js";

const REQUEST_TIMEOUT = 10_000;
const SCREEN_TIMEOUT = 30_000;
const HELPER_VERSION = "0.1.0";

/** Frameworks the helper links; AVFoundation + Speech carry the voice commands. */
export const HELPER_FRAMEWORKS = [
  "AppKit",
  "ApplicationServices",
  "CoreGraphics",
  "Foundation",
  "AVFoundation",
  "Speech",
] as const;

export interface VoiceRecordOptions {
  /** Default /tmp/crossdive-voice-<pid>-<ts>.wav */
  outPath?: string;
  /** Hard cap in seconds. Default 20. */
  maxSec?: number;
  /** Stop this long after the last speech frame. Default 1500. */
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

export interface VoiceListenResult {
  ok: boolean;
  text?: string;
  onDevice?: boolean;
  code?: "speech_unavailable" | "permission_denied" | "error";
  message?: string;
}

const RECORD_REASONS = new Set<VoiceRecordResult["reason"]>([
  "silence_timeout",
  "max_duration",
  "esc",
  "no_microphone",
  "permission_denied",
  "error",
]);

const LISTEN_CODES = new Set<NonNullable<VoiceListenResult["code"]>>([
  "speech_unavailable",
  "permission_denied",
  "error",
]);

/** Voice permissions reported by the helper's `permissions` command. */
export interface VoicePermissions {
  microphone?: boolean;
  speechRecognition?: boolean;
}

type HelperResult = Record<string, unknown>;

interface Pending {
  resolve: (value: HelperResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface MacOsDriverOptions {
  /** Force a prebuilt helper binary (tests / advanced users). */
  helperPath?: string;
  /** Fully override the spawn command (tests use a node fake helper). */
  spawnCommand?: { command: string; args: string[] };
  /** Skip compilation entirely (used with spawnCommand). */
  skipCompile?: boolean;
  /** Emergency stop bus to trip on Esc×2. */
  stop?: Pick<EmergencyStop, "trigger">;
  onEmergencyStop?: (reason: string) => void;
}

export function helperCachePath(sourceHash: string): string {
  return path.join(os.homedir(), ".cache", "crossdive", `macos-helper-${sourceHash.slice(0, 16)}`);
}

/**
 * Cache key for the compiled helper.
 *
 * `extra` is the embedded Info.plist text: the plist is linked INTO the binary
 * (-sectcreate __TEXT __info_plist), so editing the usage descriptions must
 * rebuild the helper exactly like editing the .m does. Without this the cache
 * would keep serving a binary whose TCC strings are stale — and a stale string
 * is the difference between "prompt appears" and "SIGABRT".
 */
export function helperSourceHash(source: string, extra?: string): string {
  const hash = createHash("sha256").update(source);
  if (extra !== undefined) hash.update("\u0000info_plist\u0000").update(extra);
  return hash.digest("hex");
}

/** Exact clang argv used to build the helper (exported for tests/diagnostics). */
export function helperCompileArgs(sourcePath: string, outPath: string, plistPath?: string): string[] {
  const args = ["-fobjc-arc", "-O2", "-Wno-deprecated-declarations"];
  for (const framework of HELPER_FRAMEWORKS) args.push("-framework", framework);
  if (plistPath) {
    /* Embed the usage descriptions so TCC can read them from the Mach-O when
       the helper itself is the responsible process. */
    args.push("-sectcreate", "__TEXT", "__info_plist", plistPath);
  }
  args.push("-o", outPath, sourcePath);
  return args;
}

export class MacOsDriver implements DeviceDriver {
  readonly kind = "desktop" as const;

  private proc?: ChildProcessWithoutNullStreams;
  private pending = new Map<string, Pending>();
  private stdoutBuf = "";
  private seq = 0;
  private elementCache = new Map<number, { x: number; y: number; label: string; role: string }>();
  private expected?: { expectedWindowId: string; expectedWindowTitle: string };
  private blockedRead?: string;
  private screenPoints = { width: 0, height: 0 };
  private lastError?: string;
  private starting?: Promise<void>;
  /** Active voice_listen partial sink (voice_partial events carry no request id). */
  private voicePartial?: (text: string) => void;
  private readonly opts: MacOsDriverOptions;

  constructor(opts: MacOsDriverOptions = {}) {
    this.opts = opts;
  }

  /* ---------------------------------------------------------------- *
   * Process lifecycle
   * ---------------------------------------------------------------- */

  private async resolveHelper(): Promise<{ command: string; args: string[] }> {
    if (this.opts.spawnCommand) return this.opts.spawnCommand;
    if (this.opts.helperPath) return { command: this.opts.helperPath, args: [] };

    const sourcePath = findHelperSource();
    if (!sourcePath) throw new Error("helpers/macos-helper.m not found (package install looks broken).");
    const source = await fsp.readFile(sourcePath, "utf8");
    const plistPath = findHelperPlist();
    const plist = plistPath ? await fsp.readFile(plistPath, "utf8") : "";
    const out = helperCachePath(helperSourceHash(source, plist));

    if (existsSync(out)) return { command: out, args: [] };

    await fsp.mkdir(path.dirname(out), { recursive: true });
    await new Promise<void>((resolve, reject) => {
      execFile(
        "clang",
        helperCompileArgs(sourcePath, out, plistPath),
        { timeout: 120_000 },
        (err, _stdout, stderr) => {
          if (err) {
            reject(new Error(`clang failed to build the macOS helper: ${String(stderr).slice(0, 400)}`));
            return;
          }
          resolve();
        }
      );
    });
    await fsp.chmod(out, 0o755);
    return { command: out, args: [] };
  }

  async ensureStarted(): Promise<void> {
    if (this.proc && !this.proc.killed) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const { command, args } = await this.resolveHelper();
      const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
      this.proc = child;
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        this.lastError = String(chunk).slice(0, 400);
      });
      child.on("exit", (code) => {
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error(`macOS helper exited (code ${code ?? "?"})${this.lastError ? `: ${this.lastError}` : ""}`));
        }
        this.pending.clear();
        this.proc = undefined;
        this.starting = undefined;
      });
      await this.request("ping", {}, 5000);
    })();
    try {
      await this.starting;
    } catch (err) {
      this.starting = undefined;
      throw err;
    }
  }

  private onStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let idx: number;
    while ((idx = this.stdoutBuf.indexOf("\n")) >= 0) {
      const line = this.stdoutBuf.slice(0, idx).trim();
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (msg.event) {
        this.handleEvent(msg);
        continue;
      }
      const id = String(msg.id ?? "");
      const p = this.pending.get(id);
      if (!p) continue;
      this.pending.delete(id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve((msg.result as HelperResult) ?? {});
      else p.reject(new Error(String(msg.error ?? "helper error")));
    }
  }

  private handleEvent(msg: Record<string, unknown>): void {
    if (msg.event === "emergency_stop") {
      const reason = String(msg.reason ?? "esc_double_tap");
      this.opts.stop?.trigger(reason);
      this.opts.onEmergencyStop?.(reason);
      return;
    }
    if (msg.event === "voice_partial") {
      const text = String(msg.text ?? "");
      try {
        this.voicePartial?.(text);
      } catch {
        /* a throwing consumer must not kill event dispatch */
      }
    }
  }

  private request(cmd: string, params: Record<string, unknown> = {}, timeout = REQUEST_TIMEOUT): Promise<HelperResult> {
    const proc = this.proc;
    if (!proc || proc.killed) return Promise.reject(new Error("macOS helper is not running"));
    const id = String(++this.seq);
    return new Promise<HelperResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`macOS helper timeout on "${cmd}" after ${timeout}ms`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      proc.stdin.write(JSON.stringify({ id, cmd, params }) + "\n");
    });
  }

  /* ---------------------------------------------------------------- *
   * Coordinates
   * ---------------------------------------------------------------- */

  private async refreshScreenPoints(): Promise<{ width: number; height: number }> {
    if (this.screenPoints.width > 0) return this.screenPoints;
    const pong = await this.request("ping", {}, 5000);
    this.screenPoints = {
      width: Number(pong.screenWidth ?? 0) || 1470,
      height: Number(pong.screenHeight ?? 0) || 956,
    };
    return this.screenPoints;
  }

  private toPoints(normX: number, normY: number, size: { width: number; height: number }) {
    return { px: normToPixel(clampNorm(normX), size.width), py: normToPixel(clampNorm(normY), size.height) };
  }

  /* ---------------------------------------------------------------- *
   * DeviceDriver
   * ---------------------------------------------------------------- */

  /** Preflight a single TCC permission without starting the interactive helper. */
  async checkPermission(id: string): Promise<boolean> {
    const { command, args } = await this.resolveHelper();
    const { stdout } = await promisify(execFile)(command, [...args, "--check-permission", id], { timeout: 5000 });
    const result = JSON.parse(stdout);
    if (result?.id !== id || typeof result.granted !== "boolean") {
      throw new Error(`macOS helper did not report ${id}`);
    }
    return result.granted;
  }

  /**
   * Permission probe for `crossdive doctor` (duck-typed there, not part of
   * DeviceDriver). The helper answers "permissions" from live TCC state and
   * returns copy-pasteable fix commands; a missing/dead helper must not throw,
   * it reports "not granted" with the reason as the hint.
   */
  async checkPermissions(): Promise<PermissionsResult> {
    try {
      await this.ensureStarted();
      const raw = await this.request("permissions", {}, 5000);
      const hints = Array.isArray(raw.hints) ? (raw.hints as unknown[]).map((h) => String(h)) : [];
      /* microphone / speechRecognition are additive extras: doctor reads them
         opportunistically and the desktop ok/hints semantics are untouched. */
      const out: PermissionsResult & VoicePermissions = {
        accessibility: raw.accessibility === true,
        screenRecording: raw.screenRecording === true,
        hints,
      };
      if (typeof raw.microphone === "boolean") out.microphone = raw.microphone;
      if (typeof raw.speechRecognition === "boolean") out.speechRecognition = raw.speechRecognition;
      return out;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        accessibility: false,
        screenRecording: false,
        hints: [`macOS helper unavailable: ${message}`],
      };
    }
  }

  async listDevices(): Promise<DeviceInfo[]> {
    try {
      await this.ensureStarted();
      const { width, height } = await this.refreshScreenPoints();
      return [
        {
          id: "desktop",
          kind: "desktop",
          name: "Desktop",
          os: "macos",
          width,
          height,
          online: true,
          capabilities: [
            "screen",
            "screenshot",
            "click",
            "type",
            "key",
            "scroll",
            "overlay",
            "window-list",
            "voice",
          ],
          details: { platform: "macos", helperVersion: HELPER_VERSION, points: `${width}x${height}` },
        },
      ];
    } catch (err) {
      return [
        {
          id: "desktop",
          kind: "desktop",
          name: "Desktop",
          os: "macos",
          online: false,
          capabilities: [],
          details: { platform: "macos", error: err instanceof Error ? err.message : String(err) },
        },
      ];
    }
  }

  expectWindow(windowId: string, windowTitle?: string): void {
    if (!/^[1-9]\d*:[1-9]\d*$/.test(windowId)) throw new Error("Invalid macOS foreground window identity");
    this.expected = { expectedWindowId: windowId, expectedWindowTitle: windowTitle ?? "" };
  }

  private inputTarget() {
    if (this.blockedRead || !this.expected) throw new Error(this.blockedRead ?? "Read the foreground window before issuing input.");
    return this.expected;
  }

  async getScreenState(deviceId: string, opts?: { includeImage?: boolean; maxWidth?: number }): Promise<ScreenState & { windowId?: string }> {
    this.elementCache.clear();
    this.expected = undefined;
    this.blockedRead = "Read the foreground window again before issuing input.";
    await this.ensureStarted();
    const size = await this.refreshScreenPoints();
    const raw = await this.request(
      "screen",
      { includeImage: Boolean(opts?.includeImage), maxWidth: opts?.maxWidth ?? 1280 },
      SCREEN_TIMEOUT
    );

    const blocked = typeof raw.note === "string" && /^(?:unavailable:|permission-denied:|(?:accessibility|screen recording) permission not granted)/i.test(raw.note);
    const elements = blocked ? [] : normalizeElements(raw.elements);
    const state: ScreenState & { windowId?: string } = {
      deviceId,
      kind: "desktop",
      activeApp: typeof raw.activeApp === "string" ? raw.activeApp : undefined,
      windowTitle: typeof raw.windowTitle === "string" ? raw.windowTitle : undefined,
      width: Number(raw.width ?? size.width),
      height: Number(raw.height ?? size.height),
      elements,
      elementSummary: blocked ? String(raw.note) : formatElementOutline(elements),
    };
    if (typeof raw.note === "string") state.note = raw.note;
    if (blocked) {
      this.blockedRead = state.note;
      return state;
    }
    if (typeof raw.windowId === "string") {
      this.expectWindow(raw.windowId, state.windowTitle);
      state.windowId = raw.windowId;
      this.blockedRead = undefined;
      this.screenPoints = { width: state.width, height: state.height };
      for (const el of elements) this.elementCache.set(el.id, { x: el.x, y: el.y, label: el.label, role: el.role });
    }
    if (typeof raw.screenshotBase64 === "string") {
      state.screenshotBase64 = raw.screenshotBase64;
      state.screenshotMime = "image/jpeg";
    }
    return state;
  }

  async takeScreenshot(_deviceId: string, opts?: { maxWidth?: number }): Promise<ScreenshotData> {
    await this.ensureStarted();
    const size = await this.refreshScreenPoints();
    const raw = await this.request("screenshot", { maxWidth: opts?.maxWidth ?? 1280 }, SCREEN_TIMEOUT);
    if (typeof raw.base64 !== "string") throw new Error("screenshot failed (screen recording permission?)");
    return {
      base64: raw.base64,
      mimeType: "image/jpeg",
      width: Number(raw.width ?? size.width),
      height: Number(raw.height ?? size.height),
      logicalWidth: Number(raw.logicalWidth ?? size.width),
      logicalHeight: Number(raw.logicalHeight ?? size.height),
    };
  }

  async click(deviceId: string, opts: ClickOptions): Promise<ActionResult> {
    await this.ensureStarted();
    const size = await this.refreshScreenPoints();

    let normX = opts.x;
    let normY = opts.y;
    let label = opts.label;
    if (opts.elementId !== undefined) {
      const cached = this.elementCache.get(opts.elementId);
      if (!cached) {
        return {
          ok: false,
          deviceId,
          action: "click",
          message: `element #${opts.elementId} is not in the last screen snapshot — run \`crossdive screen\` again first.`,
        };
      }
      normX = cached.x;
      normY = cached.y;
      label = label ?? cached.label;
    }
    if (normX === undefined || normY === undefined) {
      return { ok: false, deviceId, action: "click", message: "click needs either --id or --x/--y." };
    }

    const { px, py } = this.toPoints(normX, normY, size);
    const labelText = label ? `Clicking "${label.slice(0, 28)}"` : `Clicking (${clampNorm(normX)},${clampNorm(normY)})`;

    const target = this.inputTarget();
    await this.flashOverlayClick(normX, normY, label).catch(() => {});
    await this.showOverlayStatus({ visible: true, text: labelText }).catch(() => {});

    const raw = await this.request("click", {
      ...target,
      px,
      py,
      button: opts.button ?? "left",
      double: Boolean(opts.double),
    });
    return {
      ok: raw.ok === true,
      deviceId,
      action: "click",
      message: `${labelText} → (${px},${py})`,
      coords: { x: clampNorm(normX), y: clampNorm(normY), px, py },
      data: { label: label ?? null, clicks: raw.clicks ?? 1 },
    };
  }

  async typeText(deviceId: string, text: string, opts?: { pressEnter?: boolean }): Promise<ActionResult> {
    await this.ensureStarted();
    const target = this.inputTarget();
    await this.showOverlayStatus({ visible: true, text: `Typing ${text.length} chars` }).catch(() => {});
    const raw = await this.request("type", { ...target, text, pressEnter: Boolean(opts?.pressEnter) }, 20_000);
    return {
      ok: raw.ok === true,
      deviceId,
      action: "type",
      message: `typed ${String(raw.chars ?? text.length)} chars${opts?.pressEnter ? " + Enter" : ""}`,
    };
  }

  async keyPress(deviceId: string, keys: string): Promise<ActionResult> {
    await this.ensureStarted();
    const raw = await this.request("key", { ...this.inputTarget(), keys });
    return { ok: raw.ok === true, deviceId, action: "key", message: `sent ${keys}` };
  }

  async scroll(deviceId: string, opts: ScrollOptions): Promise<ActionResult> {
    await this.ensureStarted();
    const size = await this.refreshScreenPoints();
    const amount = Math.max(1, opts.amount ?? 3);
    const params: Record<string, unknown> = { ...this.inputTarget(), direction: opts.direction, amount };
    if (opts.x !== undefined && opts.y !== undefined) {
      const { px, py } = this.toPoints(opts.x, opts.y, size);
      params.px = px;
      params.py = py;
    }
    const raw = await this.request("scroll", params);
    return {
      ok: raw.ok === true,
      deviceId,
      action: "scroll",
      message: `scrolled ${opts.direction} x${amount}`,
    };
  }

  /* ---------------------------------------------------------------- *
   * Voice (macOS-native capture + on-device Speech recognition)
   * ---------------------------------------------------------------- */

  /**
   * Record a short WAV (16 kHz / 16-bit / mono) through AVAudioEngine.
   *
   * The helper answers with a structured object; failures come back as
   * `ok:false` + code instead of an exception, because "no microphone" and
   * "permission denied" are expected states on a headless Mac and callers
   * (voice CLI / MCP / ASR router) need to branch on them.
   */
  async recordVoice(opts: VoiceRecordOptions = {}): Promise<VoiceRecordResult> {
    const maxSec = clampNumber(opts.maxSec ?? 20, 1, 120);
    const silenceMs = clampNumber(opts.silenceMs ?? 1500, 200, 10_000);
    try {
      await this.ensureStarted();
      const params: Record<string, unknown> = { maxSec, silenceMs };
      if (opts.outPath) params.outPath = opts.outPath;
      /* silence watch + esc + wiring: never time out before the helper does. */
      const raw = await this.request("voice_record", params, maxSec * 1000 + 15_000);
      return normalizeRecordResult(raw);
    } catch (err) {
      return {
        ok: false,
        reason: "error",
        code: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Stream a transcription through the system recognizer.
   *
   * Partials arrive as `voice_partial` events (no id, one stream at a time) and
   * are forwarded to `onPartial`; the helper also mirrors them into the overlay.
   * The recognizer is forced on-device whenever the locale supports it, so the
   * audio never leaves the machine.
   */
  async listenVoice(opts: { lang?: string; maxSec?: number; onPartial?: (t: string) => void } = {}): Promise<VoiceListenResult> {
    const maxSec = clampNumber(opts.maxSec ?? 20, 1, 120);
    const previous = this.voicePartial;
    this.voicePartial = opts.onPartial;
    try {
      await this.ensureStarted();
      const params: Record<string, unknown> = { maxSec };
      if (opts.lang) params.lang = opts.lang;
      const raw = await this.request("voice_listen", params, maxSec * 1000 + 20_000);
      return normalizeListenResult(raw);
    } catch (err) {
      /* A dying helper (or a killed recognizer) degrades, it never throws. */
      return {
        ok: false,
        code: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.voicePartial = previous;
    }
  }

  /* ---------------------------------------------------------------- *
   * Overlay
   * ---------------------------------------------------------------- */

  async showOverlayStatus(status: { visible: boolean; text: string; subtext?: string }): Promise<void> {
    await this.ensureStarted();
    await this.request("overlay_status", { text: status.text, visible: status.visible }, 5000);
  }

  async flashOverlayClick(xNorm: number, yNorm: number, label?: string): Promise<void> {
    await this.ensureStarted();
    const size = await this.refreshScreenPoints();
    const { px, py } = this.toPoints(xNorm, yNorm, size);
    await this.request("overlay_flash", { px, py, label: label ?? "" }, 5000);
  }

  async hideOverlay(): Promise<void> {
    if (!this.proc) return;
    await this.request("overlay_hide", {}, 5000).catch(() => {});
  }

  async listWindows(): Promise<Array<Record<string, unknown>>> {
    await this.ensureStarted();
    const raw = await this.request("windows", {}, 5000);
    return Array.isArray(raw.windows) ? (raw.windows as Array<Record<string, unknown>>) : [];
  }

  async focusApp(appName: string): Promise<ActionResult> {
    await this.ensureStarted();
    const raw = await this.request("focus", { app: appName });
    return {
      ok: raw.ok === true,
      deviceId: "desktop",
      action: "focus",
      message: `focused ${String(raw.app ?? appName)}`,
    };
  }

  async dispose(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    await this.request("shutdown", {}, 3000).catch(() => {});
    this.proc = undefined;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        resolve();
      }, 1500);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/**
 * Candidate paths for helpers/macos-helper.m, in the same probe order the
 * driver has always used.
 *
 * `URL.pathname` is percent-encoded, so a checkout or npm install under a
 * directory with a space ("/Users/me/My Projects/crossdive") yielded
 * ".../My%20Projects/..." and clang died with ENOENT. fileURLToPath (the same
 * pattern windows.ts uses for its PowerShell helper) decodes correctly.
 */
export function helperSourceCandidates(baseUrl: URL = new URL(import.meta.url), cwd: string = process.cwd()): string[] {
  return [
    fileURLToPath(new URL("../../helpers/macos-helper.m", baseUrl)), // dist/src/drivers -> dist/helpers
    fileURLToPath(new URL("../../../helpers/macos-helper.m", baseUrl)), // dist/src/drivers -> <root>/helpers
    path.join(cwd, "helpers", "macos-helper.m"),
  ];
}

export function findHelperSource(baseUrl: URL = new URL(import.meta.url), cwd: string = process.cwd()): string | undefined {
  return helperSourceCandidates(baseUrl, cwd).find((candidate) => existsSync(candidate));
}

/**
 * Candidate paths for helpers/macos-info.plist, same probe order as the source
 * (dist layout, then <root>/helpers). fileURLToPath keeps paths with spaces
 * usable — the plist path is handed straight to clang's -sectcreate.
 */
export function helperPlistCandidates(baseUrl: URL = new URL(import.meta.url), cwd: string = process.cwd()): string[] {
  return [
    fileURLToPath(new URL("../../helpers/macos-info.plist", baseUrl)), // dist/src/drivers -> dist/helpers
    fileURLToPath(new URL("../../../helpers/macos-info.plist", baseUrl)), // dist/src/drivers -> <root>/helpers
    path.join(cwd, "helpers", "macos-info.plist"),
  ];
}

export function findHelperPlist(baseUrl: URL = new URL(import.meta.url), cwd: string = process.cwd()): string | undefined {
  return helperPlistCandidates(baseUrl, cwd).find((candidate) => existsSync(candidate));
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function normalizeRecordResult(raw: HelperResult): VoiceRecordResult {
  const out: VoiceRecordResult = { ok: raw.ok === true };
  if (typeof raw.path === "string") out.path = raw.path;
  if (typeof raw.durationMs === "number") out.durationMs = raw.durationMs;
  if (typeof raw.rmsPeak === "number") out.rmsPeak = raw.rmsPeak;
  if (typeof raw.code === "string") out.code = raw.code;
  if (typeof raw.message === "string") out.message = raw.message;
  const reason = String(raw.reason ?? raw.stop ?? "");
  if (reason && RECORD_REASONS.has(reason as VoiceRecordResult["reason"])) {
    out.reason = reason as VoiceRecordResult["reason"];
  } else if (!out.ok) {
    out.reason = "error";
  }
  return out;
}

function normalizeListenResult(raw: HelperResult): VoiceListenResult {
  const out: VoiceListenResult = { ok: raw.ok === true };
  if (typeof raw.text === "string") out.text = raw.text;
  if (typeof raw.onDevice === "boolean") out.onDevice = raw.onDevice;
  if (typeof raw.message === "string") out.message = raw.message;
  if (!out.ok) {
    const code = String(raw.code ?? "");
    out.code = (LISTEN_CODES.has(code as NonNullable<VoiceListenResult["code"]>)
      ? code
      : "error") as NonNullable<VoiceListenResult["code"]>;
  }
  return out;
}

function normalizeElements(raw: unknown): UIElement[] {
  if (!Array.isArray(raw)) return [];
  const out: UIElement[] = [];
  for (const item of raw as Array<Record<string, unknown>>) {
    const bounds = Array.isArray(item.bounds) ? (item.bounds as number[]) : [0, 0, 0, 0];
    if (bounds.length !== 4) continue;
    out.push({
      id: Number(item.id ?? out.length + 1),
      role: String(item.role ?? "unknown"),
      label: String(item.label ?? ""),
      ...(item.value ? { value: String(item.value) } : {}),
      x: clampNorm(Number(item.x ?? 0)),
      y: clampNorm(Number(item.y ?? 0)),
      bounds: [bounds[0], bounds[1], bounds[2], bounds[3]] as [number, number, number, number],
      clickable: item.clickable === true,
      ...(item.focused !== undefined ? { focused: Boolean(item.focused) } : {}),
    });
  }
  return out;
}
