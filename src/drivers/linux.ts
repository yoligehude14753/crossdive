/**
 * Linux desktop driver — deliberately thin.
 *
 * Strategy: Linux is a *compatibility* target, not a polish target. We shell out to
 * whatever the distro already ships (scrot/grim/import + xdotool/ydotool) instead of
 * pulling in native bindings, so there is no node-gyp and nothing to compile.
 * Headless hosts (e.g. an SSH-only box with no DISPLAY) report online:false with a
 * readable reason instead of throwing.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clampNorm,
  formatElementOutline,
  normToPixel,
  type ActionResult,
  type ClickOptions,
  type DeviceDriver,
  type DeviceInfo,
  type ScreenState,
  type ScreenshotData,
  type ScrollOptions,
  type UIElement,
} from "../contracts.js";

const EXEC_TIMEOUT = 8000;

function run(cmd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: EXEC_TIMEOUT, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: (stdout ?? "").toString(),
        stderr: (stderr ?? "").toString() || (err ? String(err.message) : ""),
      });
    });
  });
}

async function has(cmd: string): Promise<boolean> {
  const r = await run("sh", ["-c", `command -v ${cmd} >/dev/null 2>&1 && echo yes`]);
  return r.ok && r.stdout.trim() === "yes";
}

type Capture = { tool: "grim" | "scrot" | "import" | "gnome-screenshot"; wayland: boolean };
type Input = { tool: "ydotool" | "xdotool"; wayland: boolean };

/* ------------------------------------------------------------------ *
 * Voice recording. Same three-line interface as every other
 * driver; NOT part of the frozen contracts.ts surface.
 * ------------------------------------------------------------------ */

export interface VoiceRecordOptions {
  /** Destination WAV path. Defaults to $TMPDIR/crossdive-voice-<pid>-<ts>.wav. */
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

type RecorderTool = "parecord" | "arecord" | "ffmpeg";

interface RecorderChoice {
  tool: RecorderTool;
  /** Native live VU meter -> real silence auto-stop. */
  vu: boolean;
  args: string[];
}

/** Minimal 44-byte RIFF/WAVE probe (PCM 16-bit mono files from the recorers). */
function wavDurationMs(buf: Buffer): number | null {
  if (buf.length < 44) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;
  if (buf.toString("ascii", 36, 40) !== "data") return null;
  const channels = buf.readUInt16LE(22) || 1;
  const rate = buf.readUInt32LE(24) || 16000;
  const bits = buf.readUInt16LE(34) || 16;
  const dataBytes = buf.readUInt32LE(40);
  const frames = dataBytes / (channels * (bits / 8));
  return Math.round((frames * 1000) / rate);
}

export class LinuxDriver implements DeviceDriver {
  readonly kind = "desktop" as const;

  private detected?: {
    session: "x11" | "wayland" | "headless";
    display: string;
    capture?: Capture;
    input?: Input;
    width: number;
    height: number;
    reason?: string;
  };

  async detect(): Promise<NonNullable<LinuxDriver["detected"]>> {
    if (this.detected) return this.detected;

    if (process.platform !== "linux") {
      this.detected = {
        session: "headless",
        display: "",
        width: 0,
        height: 0,
        reason: `Linux driver only runs on linux (current: ${process.platform})`,
      };
      return this.detected;
    }

    const wayland = (process.env.WAYLAND_DISPLAY ?? "").trim();
    const x11 = (process.env.DISPLAY ?? "").trim();
    const session: "x11" | "wayland" | "headless" = wayland ? "wayland" : x11 ? "x11" : "headless";

    let capture: Capture | undefined;
    let input: Input | undefined;
    if (session !== "headless") {
      if (session === "wayland" && (await has("grim"))) {
        capture = { tool: "grim", wayland: true };
      } else if (await has("scrot")) {
        capture = { tool: "scrot", wayland: false };
      } else if (await has("import")) {
        capture = { tool: "import", wayland: false };
      } else if (await has("gnome-screenshot")) {
        capture = { tool: "gnome-screenshot", wayland: false };
      }
      if ((session === "wayland" || !x11) && (await has("ydotool"))) {
        input = { tool: "ydotool", wayland: true };
      } else if (await has("xdotool")) {
        input = { tool: "xdotool", wayland: false };
      }
    }

    let width = 0;
    let height = 0;
    if (x11 && (await has("xdpyinfo"))) {
      const r = await run("xdpyinfo", []);
      const m = /dimensions:\s+(\d+)x(\d+)/.exec(r.stdout);
      if (m) {
        width = Number(m[1]);
        height = Number(m[2]);
      }
    }

    let reason: string | undefined;
    if (session === "headless") {
      reason = "No DISPLAY / WAYLAND_DISPLAY — headless host (SSH-only). Install a desktop session or use crossdive doctor for details.";
    } else if (!capture) {
      reason = "No screenshot tool found (install scrot / grim / imagemagick).";
    }

    this.detected = { session, display: wayland || x11, capture, input, width, height, reason };
    return this.detected;
  }

  async listDevices(): Promise<DeviceInfo[]> {
    const d = await this.detect();
    const online = Boolean(d.capture) && d.session !== "headless";
    return [
      {
        id: "desktop",
        kind: "desktop",
        name: "Desktop",
        os: "linux",
        width: d.width || undefined,
        height: d.height || undefined,
        online,
        capabilities: [
          ...(d.capture ? ["screenshot"] : []),
          ...(d.input ? ["click", "type", "key", "scroll"] : []),
          ...(d.session !== "headless" ? ["window-list"] : []),
        ],
        details: {
          platform: "linux",
          session: d.session,
          display: d.display,
          captureTool: d.capture?.tool,
          inputTool: d.input?.tool,
          ...(d.reason ? { reason: d.reason } : {}),
        },
      },
    ];
  }

  private async online(): Promise<NonNullable<LinuxDriver["detected"]>> {
    const d = await this.detect();
    if (d.session === "headless" || !d.capture) {
      throw new Error(d.reason ?? "No usable Linux desktop session detected.");
    }
    return d;
  }

  /** Soft variant of online() — actions return ok:false instead of throwing. */
  private async ready(): Promise<{ d?: NonNullable<LinuxDriver["detected"]>; reason?: string }> {
    try {
      return { d: await this.online() };
    } catch (err) {
      return { reason: err instanceof Error ? err.message : String(err) };
    }
  }

  private async dimensions(d: { width: number; height: number }): Promise<{ width: number; height: number }> {
    if (d.width > 0 && d.height > 0) return { width: d.width, height: d.height };
    // Fall back to the screenshot's own size.
    const shot = await this.captureToBuffer();
    const size = pngSize(shot);
    return size ?? { width: 1920, height: 1080 };
  }

  private async captureToBuffer(): Promise<Buffer> {
    const d = await this.online();
    const tmp = path.join(os.tmpdir(), `crossdive-linux-${process.pid}-${Date.now()}.png`);
    try {
      if (d.capture!.tool === "grim") await run("grim", [tmp]);
      else if (d.capture!.tool === "scrot") await run("scrot", ["-o", tmp]);
      else if (d.capture!.tool === "gnome-screenshot") await run("gnome-screenshot", ["-f", tmp]);
      else await run("import", ["-window", "root", tmp]);
      return await fs.readFile(tmp);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  async takeScreenshot(_deviceId: string): Promise<ScreenshotData> {
    const buf = await this.captureToBuffer();
    const size = pngSize(buf) ?? { width: 1920, height: 1080 };
    return {
      base64: buf.toString("base64"),
      mimeType: "image/png",
      width: size.width,
      height: size.height,
      logicalWidth: size.width,
      logicalHeight: size.height,
    };
  }

  async getScreenState(deviceId: string): Promise<ScreenState> {
    const d = await this.online();
    const { width, height } = await this.dimensions(d);
    const elements: UIElement[] = [];
    let activeApp: string | undefined;

    if (d.input?.tool === "xdotool") {
      const win = await run("xdotool", ["getactivewindow"]);
      if (win.ok) {
        const name = await run("xdotool", ["getwindowname", win.stdout.trim()]);
        if (name.ok) activeApp = name.stdout.trim().slice(0, 80);
      }
      const search = await run("xdotool", ["search", "--onlyvisible", "--name", "."]);
      if (search.ok) {
        const ids = search.stdout.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 30);
        let idx = 1;
        for (const id of ids) {
          const geo = await run("xdotool", ["getwindowgeometry", "--shell", id]);
          if (!geo.ok) continue;
          const nums = Object.fromEntries(
            geo.stdout
              .trim()
              .split("\n")
              .map((l) => l.split("="))
              .filter((p) => p.length === 2)
          ) as Record<string, string>;
          const w = Number(nums["WIDTH"]);
          const h = Number(nums["HEIGHT"]);
          if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) continue;
          const x = Number(nums["X"] ?? 0);
          const y = Number(nums["Y"] ?? 0);
          const name = (await run("xdotool", ["getwindowname", id])).stdout.trim().slice(0, 60);
          elements.push({
            id: idx++,
            role: "window",
            label: name || "(untitled)",
            x: clampNorm(((x + w / 2) / Math.max(1, width)) * 1000),
            y: clampNorm(((y + h / 2) / Math.max(1, height)) * 1000),
            bounds: [
              clampNorm((x / Math.max(1, width)) * 1000),
              clampNorm((y / Math.max(1, height)) * 1000),
              clampNorm(((x + w) / Math.max(1, width)) * 1000),
              clampNorm(((y + h) / Math.max(1, height)) * 1000),
            ],
            clickable: true,
          });
        }
      }
    }

    return {
      deviceId,
      kind: "desktop",
      activeApp,
      windowTitle: activeApp,
      width,
      height,
      elements,
      elementSummary:
        elements.length > 0
          ? formatElementOutline(elements)
          : "(X11 window list unavailable or empty — use screenshot coordinates; install xdotool for window elements)",
      note: d.input ? undefined : "No input tool (xdotool/ydotool) — click/type are read-only on this host.",
    };
  }

  async click(deviceId: string, opts: ClickOptions): Promise<ActionResult> {
    const { d, reason } = await this.ready();
    if (!d) return { ok: false, deviceId, action: "click", message: reason ?? "Linux desktop session unavailable." };
    if (!d.input) return { ok: false, deviceId, action: "click", message: d.reason ?? "No input tool installed (xdotool/ydotool)." };
    const { width, height } = await this.dimensions(d);
    const px = normToPixel(opts.x ?? 500, width);
    const py = normToPixel(opts.y ?? 500, height);
    const btn = opts.button === "right" ? "3" : opts.button === "middle" ? "2" : "1";
    const repeat = opts.double ? ["--repeat", "2", "--delay", "80"] : [];
    const r =
      d.input.tool === "ydotool"
        ? await run("ydotool", ["mousemove", "--absolute", "-x", String(px), "-y", String(py)])
        : await run("xdotool", ["mousemove", "--sync", String(px), String(py), ...repeat, "click", btn]);
    if (d.input.tool === "ydotool" && r.ok) await run("ydotool", ["click", btn === "1" ? "0xC0" : btn === "3" ? "0xC1" : "0xC2"]);
    return {
      ok: r.ok,
      deviceId,
      action: "click",
      message: r.ok ? `clicked (${opts.x ?? 500},${opts.y ?? 500}) → ${px},${py}` : r.stderr.slice(0, 200),
      coords: { x: opts.x ?? 500, y: opts.y ?? 500, px, py },
    };
  }

  async typeText(deviceId: string, text: string, opts?: { pressEnter?: boolean }): Promise<ActionResult> {
    const { d, reason } = await this.ready();
    if (!d) return { ok: false, deviceId, action: "type", message: reason ?? "Linux desktop session unavailable." };
    if (!d.input) return { ok: false, deviceId, action: "type", message: d.reason ?? "No input tool installed." };
    const file = path.join(os.tmpdir(), `crossdive-type-${process.pid}-${Date.now()}.txt`);
    try {
      await fs.writeFile(file, text, "utf8");
      const r =
        d.input.tool === "ydotool"
          ? await run("ydotool", ["type", "--file", file])
          : await run("xdotool", ["type", "--clearmodifiers", "--file", file]);
      if (!r.ok && d.input.tool === "xdotool") {
        const fallback = await run("xdotool", ["type", "--clearmodifiers", "--delay", "12", text]);
        if (!fallback.ok) return { ok: false, deviceId, action: "type", message: fallback.stderr.slice(0, 200) };
      }
      if (opts?.pressEnter) await this.keyPress(deviceId, "enter");
      return { ok: true, deviceId, action: "type", message: `typed ${text.length} chars` };
    } finally {
      await fs.rm(file, { force: true });
    }
  }

  async keyPress(deviceId: string, keys: string): Promise<ActionResult> {
    const { d, reason } = await this.ready();
    if (!d) return { ok: false, deviceId, action: "key", message: reason ?? "Linux desktop session unavailable." };
    if (!d.input) return { ok: false, deviceId, action: "key", message: d.reason ?? "No input tool installed." };
    const seq = normalizeKeys(keys);
    const r =
      d.input.tool === "ydotool"
        ? await run("ydotool", ["key", ...ydotoolKeySequence(seq)])
        : await run("xdotool", ["key", "--clearmodifiers", seq]);
    return {
      ok: r.ok,
      deviceId,
      action: "key",
      message: r.ok ? `sent ${seq}` : r.stderr.slice(0, 200),
    };
  }

  async scroll(deviceId: string, opts: ScrollOptions): Promise<ActionResult> {
    const { d, reason } = await this.ready();
    if (!d) return { ok: false, deviceId, action: "scroll", message: reason ?? "Linux desktop session unavailable." };
    if (!d.input) return { ok: false, deviceId, action: "scroll", message: d.reason ?? "No input tool installed." };
    const amount = Math.max(1, opts.amount ?? 3);
    const button = { up: "4", down: "5", left: "6", right: "7" }[opts.direction];
    const { width, height } = await this.dimensions(d);
    const px = normToPixel(opts.x ?? 500, width);
    const py = normToPixel(opts.y ?? 500, height);
    if (d.input.tool === "xdotool") {
      await run("xdotool", ["mousemove", "--sync", String(px), String(py)]);
      const r = await run("xdotool", ["click", "--repeat", String(amount), "--delay", "40", button]);
      return { ok: r.ok, deviceId, action: "scroll", message: r.ok ? `scrolled ${opts.direction} x${amount}` : r.stderr.slice(0, 200) };
    }
    const dy = opts.direction === "up" ? -120 * amount : opts.direction === "down" ? 120 * amount : 0;
    const dx = opts.direction === "left" ? -120 * amount : opts.direction === "right" ? 120 * amount : 0;
    const r = await run("ydotool", ["mousemove", "--absolute", "-x", String(px), "-y", String(py)]);
    return { ok: r.ok, deviceId, action: "scroll", message: r.ok ? `moved to ${px},${py} (ydotool wheel dx=${dx} dy=${dy})` : r.stderr.slice(0, 200) };
  }

  async dispose(): Promise<void> {
    this.detected = undefined;
  }

  /* ---------------------------------------------------------------- *
   * Voice recording
   * ---------------------------------------------------------------- */

  /**
   * Record 16 kHz / 16-bit / mono PCM WAV with whatever the distro already
   * ships. Probe order: parecord (PulseAudio/PipeWire) -> arecord (ALSA) ->
   * ffmpeg. `maxSec` is enforced by a timer that SIGTERMs the tool so it can
   * flush the WAV header; live silence auto-stop only exists when the tool
   * prints a VU meter (`arecord -V mono`), otherwise the clip runs to `maxSec`
   * and `message` says so.
   */
  async recordVoice(opts: VoiceRecordOptions = {}): Promise<VoiceRecordResult> {
    const maxSec = clampInt(opts.maxSec, 20, 1, 300);
    const silenceMs = clampInt(opts.silenceMs, 1500, 200, 60_000);
    const outPath =
      typeof opts.outPath === "string" && opts.outPath.trim().length > 0
        ? opts.outPath
        : path.join(os.tmpdir(), `crossdive-voice-${process.pid}-${Date.now()}.wav`);

    const rec = await this.pickRecorder(outPath);
    if (!rec) {
      return {
        ok: false,
        code: "no_recorder",
        reason: "no_microphone",
        message: "no recorder found: install pulseaudio-utils / alsa-utils / ffmpeg",
      };
    }

    let child: ChildProcess;
    try {
      child = spawn(rec.tool, rec.args, { stdio: ["ignore", "ignore", "pipe"] });
    } catch (err) {
      return { ok: false, code: "no_recorder", reason: "no_microphone", message: `failed to start ${rec.tool}: ${String(err)}` };
    }

    const startedAt = Date.now();
    let spoke = false;
    let lastVoiceAt = startedAt;
    let peakPercent = 0;
    let stderr = "";
    let reason: VoiceRecordResult["reason"];
    let ticker: NodeJS.Timeout | undefined;
    let killer: NodeJS.Timeout | undefined;
    let stopped = false;

    const stop = (why: VoiceRecordResult["reason"]) => {
      if (stopped) return;
      stopped = true;
      reason = why;
      if (ticker) clearInterval(ticker);
      if (killer) clearTimeout(killer);
      try {
        child.kill("SIGTERM"); // lets the tool rewrite the RIFF/data sizes
      } catch {
        /* already gone */
      }
      setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            /* noop */
          }
        }
      }, 1500).unref?.();
    };

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr = (stderr + text).slice(-4000);
      if (!rec.vu) return;
      // arecord -V mono: "max= 42%" lines, separated by \r
      const re = /max=\s*(\d+)%/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const level = Number(m[1]);
        if (level > peakPercent) peakPercent = level;
        if (level >= 3) {
          spoke = true;
          lastVoiceAt = Date.now();
        }
      }
    });

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: string }>((resolve) => {
      child.once("error", (err) => resolve({ code: null, signal: null, error: String(err) }));
      child.once("close", (code, signal) => resolve({ code, signal }));
    });

    // Hard cap: SIGTERM at maxSec so the tool finishes the header itself.
    killer = setTimeout(() => stop("max_duration"), maxSec * 1000);
    ticker = setInterval(() => {
      const now = Date.now();
      const elapsed = now - startedAt;
      if (elapsed >= maxSec * 1000) {
        stop("max_duration");
        return;
      }
      if (!rec.vu) return;
      if (!spoke && elapsed >= 6000) {
        stop("silence_timeout");
        return;
      }
      if (spoke && now - lastVoiceAt >= silenceMs) stop("silence_timeout");
    }, 100);

    const exit = await exited;
    if (ticker) clearInterval(ticker);
    if (killer) clearTimeout(killer);
    if (!stopped) reason = reason ?? "max_duration";

    if (exit.error) {
      return { ok: false, code: "no_recorder", reason: "no_microphone", message: `failed to start ${rec.tool}: ${exit.error}` };
    }

    let buf: Buffer | null = null;
    try {
      buf = await fs.readFile(outPath);
    } catch {
      buf = null;
    }
    const durationMs = buf ? wavDurationMs(buf) : null;
    if (!buf || durationMs === null || durationMs <= 0) {
      const denied = /permission denied|not permitted/i.test(stderr);
      return {
        ok: false,
        code: denied ? "permission_denied" : "error",
        reason: denied ? "permission_denied" : "no_microphone",
        message: `${rec.tool} produced no usable WAV (exit=${exit.code ?? exit.signal ?? "?"})${stderr ? `: ${stderr.trim().slice(0, 300)}` : ""}`,
      };
    }

    const notes: string[] = [];
    if (!rec.vu) {
      notes.push(`${rec.tool} has no live VU meter: silence auto-stop skipped, recorded ${(durationMs / 1000).toFixed(2)}s until the ${maxSec}s cap`);
    }
    if (stopped && reason === "max_duration") notes.push(`stopped at maxSec=${maxSec}`);

    return {
      ok: true,
      path: outPath,
      durationMs,
      ...(rec.vu ? { rmsPeak: Math.round((peakPercent / 100) * 10_000) / 10_000 } : {}),
      reason: reason ?? "max_duration",
      ...(notes.length > 0 ? { message: notes.join("; ") } : {}),
    };
  }

  /** Pick the first available recorder and its argument vector for `out`. */
  private async pickRecorder(out: string): Promise<RecorderChoice | null> {
    if (await has("parecord")) {
      return {
        tool: "parecord",
        vu: false,
        args: ["--format=s16le", "--rate=16000", "--channels=1", "--file-format=wav", out],
      };
    }
    if (await has("arecord")) {
      return {
        tool: "arecord",
        vu: true,
        args: ["-q", "-V", "mono", "-f", "S16_LE", "-r", "16000", "-c", "1", "-t", "wav", out],
      };
    }
    if (await has("ffmpeg")) {
      const linux = process.platform === "linux";
      const fmt = linux ? (await has("pactl")) ? "pulse" : "alsa" : "avfoundation";
      const input = fmt === "avfoundation" ? ":0" : "default";
      return {
        tool: "ffmpeg",
        vu: false,
        args: [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          fmt,
          "-i",
          input,
          "-ar",
          "16000",
          "-ac",
          "1",
          "-c:a",
          "pcm_s16le",
          out,
        ],
      };
    }
    return null;
  }
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function normalizeKeys(keys: string): string {
  return keys
    .split("+")
    .map((k) => k.trim().toLowerCase())
    .map((k) => {
      const map: Record<string, string> = {
        cmd: "super",
        command: "super",
        win: "super",
        meta: "super",
        ctrl: "ctrl",
        control: "ctrl",
        alt: "alt",
        shift: "shift",
        enter: "Return",
        return: "Return",
        esc: "Escape",
        escape: "Escape",
        tab: "Tab",
        space: "space",
        backspace: "BackSpace",
        delete: "Delete",
        up: "Up",
        down: "Down",
        left: "Left",
        right: "Right",
        pageup: "Page_Up",
        pagedown: "Page_Down",
        home: "Home",
        end: "End",
      };
      return map[k] ?? k;
    })
    .join(" ");
}

/**
 * evdev scan codes for `ydotool key` (raw key events, no keysym translation).
 * Keys are lowercase; normalizeKeys() has already lowercased everything, and
 * its named keys ("Return", "Page_Up") fold down to the same table.
 */
const YDOTOOL_SCAN_CODES: Record<string, number> = {
  /* letters */
  q: 16, w: 17, e: 18, r: 19, t: 20, y: 21, u: 22, i: 23, o: 24, p: 25,
  a: 30, s: 31, d: 32, f: 33, g: 34, h: 35, j: 36, k: 37, l: 38,
  z: 44, x: 45, c: 46, v: 47, b: 48, n: 49, m: 50,
  /* digits */
  "1": 2, "2": 3, "3": 4, "4": 5, "5": 6, "6": 7, "7": 8, "8": 9, "9": 10, "0": 11,
  /* modifiers */
  ctrl: 29, control: 29, alt: 56, option: 56, shift: 42, super: 125, meta: 125, win: 125,
  /* editing / navigation */
  return: 28, enter: 28, escape: 1, esc: 1, tab: 15, space: 57, backspace: 14, delete: 111,
  insert: 110, home: 102, end: 107, pageup: 104, page_up: 104, pagedown: 109, page_down: 109,
  up: 103, down: 108, left: 105, right: 106,
  /* function keys */
  f1: 59, f2: 60, f3: 61, f4: 62, f5: 63, f6: 64, f7: 65, f8: 66, f9: 67, f10: 68, f11: 87, f12: 88,
  /* punctuation */
  minus: 12, "-": 12, equal: 13, "=": 13, "[": 26, "]": 27, "\\": 43, ";": 39,
  "'": 40, "`": 41, ",": 51, ".": 52, "/": 53,
};

/** Same fallback the previous single-event mapping used (Return). */
const YDOTOOL_FALLBACK_CODE = 28;

export function ydotoolScanCode(name: string): number {
  return YDOTOOL_SCAN_CODES[name] ?? YDOTOOL_SCAN_CODES[name.toLowerCase()] ?? YDOTOOL_FALLBACK_CODE;
}

/**
 * `ydotool key` consumes explicit press (:1) / release (:0) events. Emitting
 * only `29:1` (the old behaviour) left ctrl — and any other modifier — stuck
 * down system-wide after a single `ctrl+c` (P2-2). Every press now gets a
 * release, in reverse order so modifiers lift last:
 *   "ctrl c" -> ["29:1", "46:1", "46:0", "29:0"]
 */
export function ydotoolKeySequence(sequence: string): string[] {
  const names = sequence.split(/\s+/).filter(Boolean);
  const presses = names.map((name) => `${ydotoolScanCode(name)}:1`);
  const releases = names.map((name) => `${ydotoolScanCode(name)}:0`).reverse();
  return [...presses, ...releases];
}

/** Minimal PNG header reader — avoids a dependency just to learn the size. */
function pngSize(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length < 24) return undefined;
  if (buf.readUInt32BE(0) !== 0x89504e47) return undefined;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
