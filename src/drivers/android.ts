/**
 * Android driver — two layers, one interface.
 *
 *   A layer (default): pure ADB against the phone's *main* screen.
 *     uiautomator dump -> numbered [0,1000] tree, exec-out screencap, input tap/swipe/text.
 *   B layer (opt-in): the headless helper (helpers/android-helper.dex) running a
 *     virtual display in the background, spoken to over 127.0.0.1:27190 (adb forward).
 *     Gives ~10fps MJPEG preview, instant screenshots, background input and handoff.
 *
 * A/B routing is automatic per serial: once the helper is up, screen/input calls go
 * to the helper; `stopBackgroundDisplay()` drops back to A.
 *
 * NOTE: real devices can report serials containing spaces and parentheses
 * (`adb-xxxx (2)._adb-tls-connect._tcp`), so every adb call goes through
 * AdbConnector (argv arrays, one shared server port) — never a shell string.
 */

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, chmodSync } from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ANDROID_HELPER_PORT,
  clampNorm,
  formatElementOutline,
  normToPixel,
  type ActionResult,
  type AndroidHealth,
  type AndroidTreeResponse,
  type ClickOptions,
  type DeviceDriver,
  type DeviceInfo,
  type PhoneActionOptions,
  type ScreenState,
  type ScreenshotData,
  type ScrollOptions,
  type UIElement,
} from "../contracts.js";
import {
  AdbNotFoundError,
  candidateAdbPaths,
  crossdiveHome,
  getAdbConnector,
} from "../runtime/adb-connector.js";
import { ensurePhoneLink, summarizeTried } from "../runtime/phone-link.js";

const HTTP_TIMEOUT = 6_000;
// The first tree request includes up to 8s to connect and 1.5s for window registration.
const TREE_TIMEOUT = 15_000;
const HELPER_READY_TIMEOUT = 10_000;
/**
 * 掉线重连冷却：设备确实掉线才按入口名册试一次，之后 10 s 内不再试
 * （否则每一次 `listDevices()` 都会重连，弱网下变成自杀式重试）。
 */
const RELINK_COOLDOWN_MS = 10_000;
const HELPER_REMOTE_PATH = "/data/local/tmp/crossdive-helper.dex";
const HELPER_LOG_PATH = "/data/local/tmp/crossdive-helper.log";
const HELPER_PID_PATH = "/data/local/tmp/crossdive-helper.pid";

type Mode = "a" | "b";
export type InputGate = { status: "blocked" | "enabled" | "unknown"; note?: string };
type HelperHealth = AndroidHealth & { inputMode?: string };
type VirtualTree = AndroidTreeResponse & { source?: string; error?: string };
type Frame = { id: number; bytes: Buffer };
type Gesture = { route: "/tap" | "/swipe" | "/key" | "/type"; body: Record<string, string | number>; adb: string[] };
const INPUT_MODE = "wait-for-result";
const BLOCKED_INPUT = "设备禁止模拟输入（persist.security.adbinput=0）。小米/红米请在「设置 → 更多设置 → 开发者选项」开启「USB 调试（安全设置）」，可能需要登录小米账号。";
const LOST_DISPLAY = "已启动的后台虚拟屏无法连接，未切换到手机主屏。请恢复连接，或执行 crossdive phone bg stop 后再操作主屏。";
const OLD_HELPER = "当前后台助手不支持同步确认输入。请先执行 crossdive phone bg stop，再用新版执行 crossdive phone bg start。";

export function parseInputGate(value: string | undefined): InputGate {
  if (value?.trim() === "0") return { status: "blocked", note: BLOCKED_INPUT };
  if (value?.trim() === "1") return { status: "enabled" };
  return { status: "unknown", note: value === undefined ? "无法读取厂商输入权限。" : "系统未提供已知的厂商输入权限值，需根据实际输入结果判断。" };
}

// null = explicitly empty. A missing/unparseable display is never evidence of a transition.
export function virtualFocus(dump: string, displayId: number): string | null | undefined {
  if (!Number.isInteger(displayId) || displayId <= 0) return;
  let inFocus = false;
  let windowIndent: number | undefined;
  for (const line of dump.split(/\r?\n/)) {
    // WindowManager still lists an empty display when InputDispatcher omits it.
    const display = /^(\s*)Display:\s*mDisplayId=(\d+)\b/.exec(line);
    if (display) {
      windowIndent = Number(display[2]) === displayId ? display[1].length : undefined;
      continue;
    }
    if (windowIndent !== undefined && line.trim()) {
      if (line.search(/\S/) <= windowIndent) windowIndent = undefined;
      else if (/^\s*mCurrentFocus=/.test(line)) {
        if (/=null\s*$/.test(line)) return null;
        return /\b([\w.]+\/[\w.$]+)/.exec(line)?.[1];
      }
    }
    if (/^\s*FocusedWindows\s*:/i.test(line)) { inFocus = true; continue; }
    if (inFocus && /^\s*[A-Za-z ]+:\s*$/.test(line)) inFocus = false;
    if (!inFocus && !/\bFocusedWindow\b|\bhasFocus=true\b/i.test(line)) continue;
    const id = /\bdisplayId\s*[=:]\s*(\d+)\b/i.exec(line);
    if (!id || Number(id[1]) !== displayId) continue;
    const component = /\b([\w.]+\/[\w.$]+)/.exec(line);
    if (component) return component[1];
    if (/\b(?:name|window)\s*[=:]\s*['"]?(?:null|<none>|none)(?:['",\s]|$)/i.test(line)) return null;
  }
}

function trustedTree(tree: VirtualTree | undefined, st: SerialState): boolean {
  if (!tree?.ok || !tree.supported || tree.displayId !== st.displayId || st.displayId <= 0 ||
      !Array.isArray(tree.elements)) return false;
  // Some Android releases treat the argument to getRootInActiveWindow(int) as
  // a prefetch strategy and can actually return display 0. Only trust per-display windows.
  if (!tree.source?.startsWith("uiAutomation.getWindowsOnAllDisplays (SparseArray,")) return false;
  const fits = (bounds: unknown, w: number, h: number) => Array.isArray(bounds) && bounds.length === 4 &&
    bounds.every(Number.isFinite) && bounds[0] >= 0 && bounds[1] >= 0 &&
    bounds[0] < bounds[2] && bounds[1] < bounds[3] && bounds[2] <= w && bounds[3] <= h;
  return tree.elements.every(el => fits(el.bounds, 1000, 1000) &&
    fits((el as { boundsPx?: unknown }).boundsPx, st.width, st.height));
}

/** Bumped per screenshot so two concurrent `sips` runs never share a temp file. */
let shotSeq = 0;

export interface AndroidDriverOptions {
  /** Helper HTTP port. Defaults to ANDROID_HELPER_PORT; tests point it at a mock server. */
  helperPort?: number;
  /** When set, skip `adb devices` discovery and talk to this serial (offline tests). */
  serial?: string;
}

interface SerialState {
  mode: Mode;
  displayId: number;
  width: number;
  height: number;
  elements: Map<number, UIElement>;
  previewUrl?: string;
  queue: Promise<unknown>;
}

/** Non-adb local command (sips, where). adb itself never goes through here. */
function run(cmd: string, args: string[], timeoutMs = 20_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: (stdout ?? "").toString(),
        stderr: (stderr ?? "").toString() || (err ? String(err.message) : ""),
      });
    });
  });
}

/* ------------------------------------------------------------------ *
 * adb discovery (owned by the connector; re-exported for the CLI hints)
 * ------------------------------------------------------------------ */

export { candidateAdbPaths } from "../runtime/adb-connector.js";

/* ------------------------------------------------------------------ *
 * helper token (~/.cache/crossdive/helpers/<sha256(serial)>.token)
 * ------------------------------------------------------------------ */

/**
 * The phone helper listens on 127.0.0.1:27190 *inside the phone*, but one
 * `cloudflared tunnel` away that is the whole internet. So the driver mints a
 * 32-byte token per serial and the helper rejects anything without it.
 *
 * It has to survive the process: `phone bg start` mints it, a later `phone bg
 * status` (fresh process) must present the same one. Hence a 0600 file, not memory.
 */
export function helperTokenPath(serial: string): string {
  const digest = crypto.createHash("sha256").update(serial).digest("hex").slice(0, 16);
  return path.join(crossdiveHome(), "helpers", `${digest}.token`);
}

// A new CLI invocation cannot tell a dropped adb forward from an unused port.
// Keep the user's chosen target until they explicitly stop background mode.
function backgroundPath(serial: string): string {
  return `${helperTokenPath(serial)}.display`;
}

function rememberBackground(serial: string, displayId: number): void {
  try {
    writeFileSync(backgroundPath(serial), `${displayId}\n`, { mode: 0o600 });
  } catch (error) {
    throw new Error(`无法保存后台屏目标，请执行 crossdive phone bg stop 并检查缓存目录权限。${(error as Error).message}`);
  }
}

const tokenCache = new Map<string, string>();

export function helperTokenFor(serial: string): string {
  const cached = tokenCache.get(serial);
  if (cached) return cached;
  try {
    const raw = readFileSync(helperTokenPath(serial), "utf8").trim();
    if (raw.length >= 32) {
      tokenCache.set(serial, raw);
      return raw;
    }
  } catch {
    // no token yet — mint one below
  }
  const token = crypto.randomBytes(32).toString("hex");
  try {
    const file = helperTokenPath(serial);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${token}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch {
    // read-only home: the token still works for this process
  }
  tokenCache.set(serial, token);
  return token;
}

/** Status queries must never create a token or borrow one from another device. */
export function existingHelperToken(serial: string): string | undefined {
  try {
    const value = readFileSync(helperTokenPath(serial), "utf8").trim();
    return value.length >= 32 ? value : undefined;
  } catch { return undefined; }
}

export function hasBackgroundTarget(serial: string): boolean {
  return existsSync(backgroundPath(serial));
}

/** Header form every driver → helper request carries. */
export function helperAuthHeaders(token: string | undefined): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** `<url>?token=…` (or `&token=…`): for URLs a browser opens directly (the MJPEG preview). */
export function appendTokenParam(url: string, token: string | undefined): string {
  if (!token) return url;
  return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

/* ------------------------------------------------------------------ *
 * `adb devices -l` parsing (serials may contain spaces!)
 * ------------------------------------------------------------------ */

export interface ParsedDevice {
  serial: string;
  state: string;
  model?: string;
  product?: string;
  transportId?: string;
}

export function parseAdbDevices(output: string): ParsedDevice[] {
  const out: ParsedDevice[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    if (line.startsWith("List of devices")) continue;
    if (line.startsWith("*")) continue;
    // Find the state token from the right: `... <serial>\t<state> key:value ...`
    const stateMatch = /\s+(device|offline|unauthorized|no permissions|recovery|sideload|bootloader)\b/.exec(line);
    if (!stateMatch) continue;
    const serial = line.slice(0, stateMatch.index).trim();
    if (!serial) continue;
    const rest = line.slice(stateMatch.index + stateMatch[1].length).trim();
    const fields = Object.fromEntries(
      rest
        .split(/\s+/)
        .map((kv) => kv.split(":"))
        .filter((p) => p.length === 2)
    ) as Record<string, string>;
    out.push({
      serial,
      state: stateMatch[1],
      model: fields.model,
      product: fields.product,
      transportId: fields.transport_id,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * uiautomator XML parsing
 * ------------------------------------------------------------------ */

export interface RawXmlNode {
  text: string;
  desc: string;
  className: string;
  clickable: boolean;
  focused: boolean;
  bounds: [number, number, number, number];
}

const ATTR_RE = /([a-zA-Z_][\w-]*)="([^"]*)"/g;
const BOUNDS_RE = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/;

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

export function parseUiXml(xml: string): RawXmlNode[] {
  const nodes: RawXmlNode[] = [];
  const nodeRe = /<node\b([^>]*)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = nodeRe.exec(xml))) {
    const attrs: Record<string, string> = {};
    ATTR_RE.lastIndex = 0;
    let a: RegExpExecArray | null;
    while ((a = ATTR_RE.exec(m[1]))) attrs[a[1]] = a[2];
    const b = BOUNDS_RE.exec(m[1]);
    if (!b) continue;
    nodes.push({
      text: decodeXmlEntities(attrs.text ?? ""),
      desc: decodeXmlEntities(attrs["content-desc"] ?? ""),
      className: attrs.class ?? "",
      clickable: attrs.clickable === "true",
      focused: attrs.focused === "true",
      bounds: [Number(b[1]), Number(b[2]), Number(b[3]), Number(b[4])],
    });
  }
  return nodes;
}

export function xmlToElements(nodes: RawXmlNode[], screenW: number, screenH: number): UIElement[] {
  const out: UIElement[] = [];
  let id = 0;
  for (const n of nodes) {
    const [l, t, r, b] = n.bounds;
    const w = r - l;
    const h = b - t;
    if (w <= 1 || h <= 1) continue;
    const label = (n.text || n.desc).trim();
    const interactive = n.clickable || n.focused;
    if (!label && !interactive) continue;
    const role = n.className.includes(".")
      ? n.className.slice(n.className.lastIndexOf(".") + 1)
      : n.className || "View";
    id += 1;
    out.push({
      id,
      role,
      label: label.slice(0, 120) || `(${role})`,
      x: clampNorm(((l + r) / 2 / Math.max(1, screenW)) * 1000),
      y: clampNorm(((t + b) / 2 / Math.max(1, screenH)) * 1000),
      bounds: [
        clampNorm((l / Math.max(1, screenW)) * 1000),
        clampNorm((t / Math.max(1, screenH)) * 1000),
        clampNorm((r / Math.max(1, screenW)) * 1000),
        clampNorm((b / Math.max(1, screenH)) * 1000),
      ],
      clickable: n.clickable,
      focused: n.focused,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * key mapping
 * ------------------------------------------------------------------ */

const KEYCODES: Record<string, number> = {
  back: 4,
  home: 3,
  recents: 187,
  enter: 66,
  esc: 111,
  escape: 111,
  tab: 61,
  space: 62,
  delete: 67,
  backspace: 67,
  menu: 82,
  search: 84,
  volumeup: 24,
  volumedown: 25,
  power: 26,
  up: 19,
  down: 20,
  left: 21,
  right: 22,
  wakeup: 224,
  camera: 27,
};

export function keyCodeFor(keys: string): number | undefined {
  const k = keys.trim().toLowerCase();
  if (/^\d+$/.test(k)) return Number(k);
  return KEYCODES[k];
}

/* ------------------------------------------------------------------ *
 * pure geometry / sizing helpers (unit-testable, no side effects)
 * ------------------------------------------------------------------ */

/**
 * Size of the *encoded* image after optional downscaling to `maxWidth`.
 * Aspect ratio is preserved; the returned size always matches the PNG we started
 * from, so callers never report a stale `screencap` resolution.
 */
export function computeScaledSize(
  origW: number,
  origH: number,
  maxWidth?: number
): { width: number; height: number } {
  const w = Math.round(Number.isFinite(origW) ? origW : 0);
  const h = Math.round(Number.isFinite(origH) ? origH : 0);
  const cap = Number.isFinite(maxWidth) ? Math.floor(Number(maxWidth)) : 0;
  if (cap <= 0 || w <= 0 || h <= 0 || w <= cap) return { width: w, height: h };
  return { width: cap, height: Math.max(1, Math.round((h * cap) / w)) };
}

/**
 * Finger path for a scroll. Semantics are "which part of the content you want to
 * see", so `down` (= scroll to later content) drags the finger upwards.
 */
export function computeScrollGesture(
  direction: ScrollOptions["direction"],
  cx: number,
  cy: number,
  span: number
): { x1: number; y1: number; x2: number; y2: number } {
  const half = span / 2;
  if (direction === "down") return { x1: cx, y1: cy + half, x2: cx, y2: cy - half };
  if (direction === "up") return { x1: cx, y1: cy - half, x2: cx, y2: cy + half };
  if (direction === "right") return { x1: cx + half, y1: cy, x2: cx - half, y2: cy };
  return { x1: cx - half, y1: cy, x2: cx + half, y2: cy };
}

/* ------------------------------------------------------------------ *
 * driver
 * ------------------------------------------------------------------ */

export class AndroidDriver implements DeviceDriver {
  readonly kind = "android" as const;

  private readonly helperPort: number;
  private readonly serialOverride?: string;
  private adbMissing = false;
  private readonly states = new Map<string, SerialState>();
  private readonly modeProbe = new Map<string, { at: number; mode: Mode }>();
  /** 上一次自动重连的冷却截止时间（ms）。 */
  private relinkAfter = 0;
  /** 上一次自动重连的 tried 摘要，用在错误行里（中文可读）。 */
  private lastRelinkSummary?: string;

  constructor(opts: AndroidDriverOptions = {}) {
    this.helperPort = opts.helperPort ?? ANDROID_HELPER_PORT;
    this.serialOverride = opts.serial;
  }

  private state(serial: string): SerialState {
    let s = this.states.get(serial);
    if (!s) {
      s = { mode: "a", displayId: 0, width: 1080, height: 2400, elements: new Map(), queue: Promise.resolve() };
      this.states.set(serial, s);
    }
    return s;
  }

  /** Serialize work per device so two calls never interleave adb/HTTP state. */
  private withSerial<T>(serial: string, fn: () => Promise<T>): Promise<T> {
    const s = this.state(serial);
    const next = s.queue.then(fn, fn);
    s.queue = next.catch(() => undefined);
    return next;
  }

  /** adb path, or undefined when platform-tools is missing (kept for the device list hint). */
  private async adb(): Promise<string | undefined> {
    if (this.adbMissing) return undefined;
    try {
      return await getAdbConnector().resolveAdbPath();
    } catch (err) {
      if (err instanceof AdbNotFoundError) {
        this.adbMissing = true;
        return undefined;
      }
      throw err;
    }
  }

  /** The only way this driver talks to adb: one shared, serialised server. */
  private async adbRun(serial: string | undefined, args: string[]) {
    try {
      return await getAdbConnector().exec(args, { serial });
    } catch (err) {
      if (err instanceof AdbNotFoundError) throw new Error(err.message);
      throw err;
    }
  }

  private async adbBuffer(serial: string, args: string[]) {
    try {
      return await getAdbConnector().execBuffer(args, { serial });
    } catch (err) {
      if (err instanceof AdbNotFoundError) throw new Error(err.message);
      throw err;
    }
  }

  private async inputGate(serial: string): Promise<InputGate> {
    const result = await this.adbRun(serial, ["shell", "getprop", "persist.security.adbinput"]).catch(() => undefined);
    return parseInputGate(result?.ok ? result.stdout : undefined);
  }

  async listDevices(): Promise<DeviceInfo[]> {
    const adb = await this.adb();
    if (!adb) {
      return [
        {
          id: "android:none",
          kind: "android",
          name: "Android",
          os: "android",
          online: false,
          capabilities: [],
          details: {
            error: "adb not found",
            hint: `install platform-tools, then set ADB_PATH or put adb on PATH (looked in: ${candidateAdbPaths().slice(0, 3).join(", ")})`,
          },
        },
      ];
    }
    let res = await this.adbRun(undefined, ["devices", "-l"]);
    let devices = parseAdbDevices(res.stdout);

    // 掉线（state !== "device"）或一台在线设备都没有 → 按入口名册试**一次**重连，
    // 成功后刷新设备列表。10 s 冷却保证不会每次调用都重连。
    const needsRelink = devices.length === 0 || devices.some((d) => d.state !== "device");
    if (needsRelink && (await this.tryRelinkOnce())) {
      res = await this.adbRun(undefined, ["devices", "-l"]);
      devices = parseAdbDevices(res.stdout);
    }
    const relink = needsRelink && this.lastRelinkSummary ? `已试入口：${this.lastRelinkSummary}` : undefined;

    if (devices.length === 0) {
      return [
        {
          id: "android:none",
          kind: "android",
          name: "Android",
          os: "android",
          online: false,
          capabilities: [],
          details: {
            error: "no devices",
            hint: "enable wireless debugging and run `crossdive phone connect <ip:port>`",
            ...(relink ? { relink } : {}),
          },
        },
      ];
    }
    return Promise.all(devices.map(async (d): Promise<DeviceInfo> => {
      const inputGate = d.state === "device" ? await this.inputGate(d.serial) : undefined;
      return {
        id: `android:${d.serial}`,
        kind: "android",
        name: d.model ?? d.product ?? "Android",
        os: "android",
        online: d.state === "device",
        capabilities: !inputGate ? [] : inputGate.status === "blocked" ? ["screen", "screenshot"]
          : ["screen", "screenshot", "click", "swipe", "key", "type-ascii", "bg-display", "handoff"],
        details: {
          platform: "android", serial: d.serial, state: d.state, adb, inputGate,
          ...(d.state !== "device" && relink ? { relink } : {}),
        },
      };
    }));
  }

  /**
   * 按「入口名册 + 代价选路」重连一次：USB / 同网段 / mDNS 优先，
   * tailnet 次之，手填最后；首选 1.5 s 没回音就并发试下一条。
   * 失败只留 tried 摘要，绝不抛给调用方（设备列表仍要能返回）。
   */
  private async tryRelinkOnce(): Promise<boolean> {
    const now = Date.now();
    if (now < this.relinkAfter) return false;
    this.relinkAfter = now + RELINK_COOLDOWN_MS;
    try {
      const result = await ensurePhoneLink();
      this.lastRelinkSummary = summarizeTried(result.tried);
      return result.ok;
    } catch (err) {
      this.lastRelinkSummary = `重连尝试异常：${String((err as Error)?.message ?? err).slice(0, 160)}`;
      return false;
    }
  }

  private async firstOnlineSerial(): Promise<string> {
    const devices = await this.listDevices();
    const targets = devices.filter((d) => d.online && d.id.startsWith("android:") && d.id !== "android:none");
    if (targets.length > 1) throw new Error("有多台在线手机，请用 --device android:<serial> 指定目标。");
    const online = targets[0];
    if (!online) {
      const tried = this.lastRelinkSummary ? `\n已试入口：${this.lastRelinkSummary}` : "";
      throw new Error(
        `没有在线的 Android 设备 —— 先在手机上开「无线调试」，再运行 \`crossdive phone connect <ip:port>\`。${tried}`
      );
    }
    return String(online.details?.serial ?? online.id.replace(/^android:/, ""));
  }

  /**
   * A background display is a daemon on the phone, so a fresh CLI process must
   * discover it: probe /health once (5s cache) and flip the serial to B layer.
   */
  private async ensureMode(serial: string): Promise<Mode> {
    const st = this.state(serial);
    if (st.mode === "b") return "b";
    const cached = this.modeProbe.get(serial);
    if (cached && Date.now() - cached.at < 5000) {
      st.mode = cached.mode;
      return cached.mode;
    }
    const health = await this.helperHealth(serial);
    const mode: Mode = health?.ok ? "b" : "a";
    if (health?.ok) {
      st.displayId = health.displayId;
      if (health.width > 0 && health.height > 0) {
        st.width = health.width;
        st.height = health.height;
      }
      st.previewUrl = this.helperBrowserUrl("/stream", serial);
    }
    this.modeProbe.set(serial, { at: Date.now(), mode });
    st.mode = mode;
    return mode;
  }

  private async serialFor(deviceId?: string): Promise<string> {
    if (this.serialOverride) {
      await this.ensureMode(this.serialOverride);
      return this.serialOverride;
    }
    let serial: string;
    if (deviceId && deviceId.startsWith("android:")) {
      const candidate = deviceId.slice("android:".length);
      serial = candidate && candidate !== "none" ? candidate : await this.firstOnlineSerial();
    } else {
      serial = await this.firstOnlineSerial();
    }
    await this.ensureMode(serial);
    return serial;
  }

  async currentDisplayId(deviceId: string): Promise<number> {
    return this.state(await this.serialFor(deviceId)).displayId;
  }

  private async displayFocus(serial: string, displayId: number) {
    const result = await this.adbRun(serial, ["shell", "dumpsys", "input"]).catch(() => undefined);
    const focus = result?.ok ? virtualFocus(result.stdout, displayId) : undefined;
    if (focus !== undefined) return focus;
    const windows = await this.adbRun(serial, ["shell", "dumpsys", "window", "displays"]).catch(() => undefined);
    return windows?.ok ? virtualFocus(windows.stdout, displayId) : undefined;
  }

  /* ---------------- wireless debugging ---------------- */

  async pair(address: string, code: string): Promise<ActionResult> {
    const res = await this.adbRun(undefined, ["pair", address, code]);
    return {
      ok: res.ok && !/failed/i.test(res.stdout),
      deviceId: "android",
      action: "pair",
      message: (res.stdout || res.stderr).trim().slice(0, 300) || "adb pair finished",
    };
  }

  async connect(address: string): Promise<ActionResult> {
    const res = await this.adbRun(undefined, ["connect", address]);
    return {
      ok: res.ok && /connected/i.test(res.stdout),
      deviceId: "android",
      action: "connect",
      message: (res.stdout || res.stderr).trim().slice(0, 300),
    };
  }

  /* ---------------- A layer helpers ---------------- */

  private async screenSize(serial: string): Promise<{ width: number; height: number }> {
    const res = await this.adbRun(serial, ["shell", "wm", "size"]);
    const override = /Override size:\s*(\d+)x(\d+)/.exec(res.stdout);
    const physical = /Physical size:\s*(\d+)x(\d+)/.exec(res.stdout);
    const m = override ?? physical;
    if (m) return { width: Number(m[1]), height: Number(m[2]) };
    return { width: 1080, height: 2400 };
  }

  private async activeWindow(serial: string): Promise<string | undefined> {
    const res = await this.adbRun(serial, ["shell", "dumpsys", "window", "displays"]);
    const m = /mCurrentFocus=Window\{[^}]*?\s([\w.]+)\/([\w.$]+)\}/.exec(res.stdout);
    if (m) return `${m[1]}/${m[2]}`;
    const m2 = /mFocusedApp=.*?\s([\w.]+)\/([\w.$]+)\}/.exec(res.stdout);
    return m2 ? `${m2[1]}/${m2[2]}` : undefined;
  }

  private async dumpUiXml(serial: string): Promise<string> {
    const remote = "/sdcard/crossdive-ui.xml";
    // Android 11+ no longer prints the hierarchy to /dev/tty; dump to a file.
    const tty = await this.adbRun(serial, ["shell", "uiautomator", "dump", "/dev/tty"]);
    if (tty.stdout.includes("<?xml")) return tty.stdout.slice(tty.stdout.indexOf("<?xml"));
    await this.adbRun(serial, ["shell", "uiautomator", "dump", remote]);
    const cat = await this.adbRun(serial, ["exec-out", "cat", remote]);
    await this.adbRun(serial, ["shell", "rm", "-f", remote]);
    const xml = cat.stdout;
    const start = xml.indexOf("<?xml");
    return start >= 0 ? xml.slice(start) : "";
  }

  private async screenshotA(serial: string, maxWidth?: number): Promise<ScreenshotData> {
    const res = await this.adbBuffer(serial, ["exec-out", "screencap", "-p"]);
    if (!res.ok || res.buf.length < 100) throw new Error(`screencap failed: ${res.stderr.slice(0, 200)}`);
    const orig = readPngSize(res.buf);
    if (!orig || orig.width <= 0 || orig.height <= 0) {
      throw new Error("screencap returned a buffer without a usable PNG IHDR header");
    }
    const origW = orig.width;
    const origH = orig.height;
    const target = computeScaledSize(origW, origH, maxWidth);

    let buf = res.buf;
    let mime: ScreenshotData["mimeType"] = "image/png";
    let outW = origW;
    let outH = origH;

    // Only macOS ships `sips`; anywhere else (or when sips fails) the untouched
    // PNG goes out and the reported size stays the real physical resolution.
    if (target.width < origW && process.platform === "darwin") {
      shotSeq += 1;
      const stem = path.join(os.tmpdir(), `crossdive-android-${process.pid}-${Date.now()}-${shotSeq}`);
      const tmp = `${stem}.png`;
      const out = `${stem}-w${target.width}.jpg`;
      try {
        await fsp.writeFile(tmp, res.buf);
        // -Z would fit the *longest* edge; --resampleWidth keeps the width contract.
        const sips = await run("sips", ["--resampleWidth", String(target.width), "-s", "format", "jpeg", tmp, "--out", out]);
        if (sips.ok) {
          const scaled = await fsp.readFile(out);
          if (scaled.length > 2 && scaled[0] === 0xff && scaled[1] === 0xd8) {
            buf = scaled;
            mime = "image/jpeg";
            // Trust the bytes: sips can round the height one pixel off our formula.
            const real = readJpegSize(scaled);
            outW = real?.width ?? target.width;
            outH = real?.height ?? target.height;
          }
        }
      } catch {
        // keep the original PNG — never report a size the bytes do not have
      } finally {
        await fsp.rm(tmp, { force: true }).catch(() => undefined);
        await fsp.rm(out, { force: true }).catch(() => undefined);
      }
    }

    return {
      base64: buf.toString("base64"),
      mimeType: mime,
      width: outW,
      height: outH,
      logicalWidth: origW,
      logicalHeight: origH,
    };
  }

  /* ---------------- helper HTTP ---------------- */

  private helperUrl(p: string): string {
    return `http://127.0.0.1:${this.helperPort}${p}`;
  }

  /**
   * URL handed to a browser / iframe (the live MJPEG preview). It cannot send an
   * `Authorization` header, so the per-serial token rides in the query string.
   */
  private helperBrowserUrl(p: string, serial: string): string {
    return appendTokenParam(this.helperUrl(p), helperTokenFor(serial));
  }

  /** Every driver → helper call carries `Authorization: Bearer <token>`. */
  private async httpJson<T>(serial: string, p: string, init?: RequestInit): Promise<T> {
    const headers: Record<string, string> = {
      ...((init?.headers as Record<string, string> | undefined) ?? {}),
      ...helperAuthHeaders(helperTokenFor(serial)),
    };
    const res = await fetch(this.helperUrl(p), { ...init, headers, signal: AbortSignal.timeout(p === "/tree" ? TREE_TIMEOUT : HTTP_TIMEOUT) });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`helper ${p} returned non-JSON: ${text.slice(0, 160)}`);
    }
    if (!res.ok || (parsed as { ok?: boolean } | null)?.ok === false) {
      const reason = (parsed as { error?: unknown } | null)?.error;
      throw new Error(`helper ${p} ${res.status}: ${String(reason ?? text).slice(0, 500)}`);
    }
    return parsed as T;
  }

  async helperHealth(serial: string): Promise<HelperHealth | undefined> {
    try {
      return await this.httpJson<HelperHealth>(serial, "/health");
    } catch {
      return undefined;
    }
  }

  /* ---------------- B layer lifecycle ---------------- */

  async startBackgroundDisplay(
    deviceId: string,
    opts?: { width?: number; height?: number; dpi?: number }
  ): Promise<{ displayId: number; previewUrl: string }> {
    const serial = await this.serialFor(deviceId);
    return this.withSerial(serial, async () => {
      const st = this.state(serial);

      if ((await this.inputGate(serial)).status === "blocked") throw new Error(BLOCKED_INPUT);
      const existing = await this.helperHealth(serial);
      if (existing?.ok && existing.inputMode !== INPUT_MODE) throw new Error(OLD_HELPER);
      // A live process with displayId < 0 has no virtual display yet (helper just
      // booted, or the display was released) — fall through and build one.
      if (existing?.ok && existing.displayId > 0) {
        rememberBackground(serial, existing.displayId);
        st.mode = "b";
        st.displayId = existing.displayId;
        if (existing.width > 0 && existing.height > 0) {
          st.width = existing.width;
          st.height = existing.height;
        }
        st.previewUrl = this.helperBrowserUrl("/stream", serial);
        return { displayId: existing.displayId, previewUrl: st.previewUrl };
      }

      if (!existing?.ok) {
        const dex = findHelperDex();
        if (!dex) throw new Error("helpers/android-helper.dex is missing from the package.");

        const push = await this.adbRun(serial, ["push", dex, HELPER_REMOTE_PATH]);
        if (!push.ok) throw new Error(`adb push failed: ${push.stderr.slice(0, 200)}`);

        // The token is minted before launch: the helper rejects every request
        // (including /health) without it, so a forwarded port is useless to anyone else.
        const token = helperTokenFor(serial);
        await this.adbRun(serial, [
          "shell",
          `nohup env CLASSPATH=${HELPER_REMOTE_PATH} app_process /system/bin dev.crossdive.helper.Main --port ${this.helperPort} --token ${token} >${HELPER_LOG_PATH} 2>&1 &`,
        ]);
        await this.adbRun(serial, ["forward", `tcp:${this.helperPort}`, `tcp:${this.helperPort}`]);

        const deadline = Date.now() + HELPER_READY_TIMEOUT;
        let health: HelperHealth | undefined;
        while (Date.now() < deadline) {
          health = await this.helperHealth(serial);
          if (health?.ok) break;
          await new Promise((r) => setTimeout(r, 250));
        }
        if (health?.ok && health.inputMode !== INPUT_MODE) throw new Error(OLD_HELPER);
        if (!health?.ok) {
          const log = await this.adbRun(serial, ["shell", "cat", HELPER_LOG_PATH]);
          throw new Error(
            `background helper did not become ready in ${HELPER_READY_TIMEOUT / 1000}s. device log: ${log.stdout.slice(-400) || "(empty)"}`
          );
        }
      }

      // Re-assert the port forward: a restarted adb server forgets it.
      await this.adbRun(serial, ["forward", `tcp:${this.helperPort}`, `tcp:${this.helperPort}`]).catch(() => undefined);

      const started = await this.httpJson<{ ok: boolean; displayId: number; width: number; height: number; streamPath: string }>(
        serial,
        "/display/start",
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(opts ?? {}) }
      );
      if (started.ok !== true || !Number.isInteger(started.displayId) || started.displayId <= 0) {
        throw new Error("后台助手未返回有效虚拟屏编号，无法确认启动成功。");
      }
      rememberBackground(serial, started.displayId);
      const frameDeadline = Date.now() + 3000;
      while (Date.now() < frameDeadline) {
        const probe = (await this.helperHealth(serial).catch(() => undefined)) as
          | (AndroidHealth & { hasFrame?: boolean })
          | undefined;
        if (!probe || probe.hasFrame !== false) break;
        await new Promise((r) => setTimeout(r, 200));
      }

      st.mode = "b";
      this.modeProbe.set(serial, { at: Date.now(), mode: "b" });
      st.displayId = started.displayId;
      st.width = started.width;
      st.height = started.height;
      st.previewUrl = this.helperBrowserUrl(started.streamPath || "/stream", serial);
      return { displayId: started.displayId, previewUrl: st.previewUrl };
    });
  }

  async stopBackgroundDisplay(deviceId: string): Promise<void> {
    const serial = await this.serialFor(deviceId);
    await this.withSerial(serial, async () => {
      const st = this.state(serial);
      // Graceful first: release the virtual display, then let the process exit on
      // its own shutdown hook.
      await this.httpJson(serial, "/display/stop", { method: "POST" }).catch(() => undefined);
      await this.httpJson(serial, "/shutdown", { method: "POST" }).catch(() => undefined);
      await this.adbRun(serial, ["forward", "--remove", `tcp:${this.helperPort}`]).catch(() => undefined);
      // Then the helper's own pid file — precise, cannot hit another app_process.
      const pidRead = await this.adbRun(serial, ["shell", "cat", HELPER_PID_PATH]).catch(() => undefined);
      const pid = (pidRead?.stdout ?? "").trim();
      if (/^\d+$/.test(pid) && pid !== "0") {
        await this.adbRun(serial, ["shell", "kill", pid]).catch(() => undefined);
      }
      // Last resort only: if the process somehow outlives its pid file.
      await this.adbRun(serial, ["shell", "pkill", "-f", "dev.crossdive.helper.Main"]).catch(() => undefined);
      await fsp.rm(backgroundPath(serial), { force: true });
      st.elements.clear();
      st.mode = "a";
      this.modeProbe.set(serial, { at: Date.now(), mode: "a" });
      st.previewUrl = undefined;
      st.displayId = 0;
    });
  }

  async handoff(deviceId: string): Promise<ActionResult> {
    const serial = await this.serialFor(deviceId);
    const res = await this.httpJson<{ ok: boolean; taskId?: number }>(serial, "/handoff", { method: "POST" });
    return {
      ok: Boolean(res.ok),
      deviceId: `android:${serial}`,
      action: "handoff",
      message: res.ok
        ? "task moved to the phone's main screen — the user can take over now (payment / password entry)"
        : "handoff failed (no foreground task in the virtual display)",
      data: { taskId: res.taskId },
    };
  }

  /* ---------------- DeviceDriver ---------------- */

  async getScreenState(deviceId: string, opts?: { includeImage?: boolean; maxWidth?: number }): Promise<ScreenState> {
    const serial = await this.serialFor(deviceId);
    const st = this.state(serial);

    if (st.mode === "b") {
      st.elements.clear();
      let tree: VirtualTree;
      try {
        tree = await this.httpJson<VirtualTree>(serial, "/tree");
      } catch (err) {
        const reason = err instanceof Error && err.name === "TimeoutError"
          ? `timeout after ${TREE_TIMEOUT}ms` : err instanceof Error ? err.message : String(err);
        throw new Error(`Android /tree (display ${st.displayId}): ${reason}`);
      }
      const verified = trustedTree(tree, st) && !tree.error;
      const note = !verified
        ? `unavailable: ${tree?.error || "无法确认控件树来自当前虚拟屏，或控件坐标无效"}`
        : !tree.elements.length ? "当前虚拟屏窗口没有可用控件。" : undefined;
      const shot = verified && opts?.includeImage
        ? await this.helperScreenshot(opts.maxWidth, serial) : undefined;
      const elements = (verified ? tree.elements : []).map((el) => ({
        id: el.id,
        role: el.role,
        label: el.label,
        ...(el.value ? { value: el.value } : {}),
        x: clampNorm(el.bounds ? ((el.bounds[0] + el.bounds[2]) / 2) : 0),
        y: clampNorm(el.bounds ? ((el.bounds[1] + el.bounds[3]) / 2) : 0),
        bounds: (el.bounds ?? [0, 0, 0, 0]) as [number, number, number, number],
        clickable: el.clickable,
        focused: el.focused,
      }));
      for (const el of elements) st.elements.set(el.id, el);
      const state: ScreenState = {
        deviceId: `android:${serial}`,
        kind: "android",
        activeApp: (await this.displayFocus(serial, st.displayId)) ?? undefined,
        visibleApp: verified && typeof tree.visibleApp === "string" ? tree.visibleApp.trim() || undefined : undefined,
        width: st.width,
        height: st.height,
        elements,
        elementSummary: elements.length ? formatElementOutline(elements) : "",
        displayId: st.displayId,
        previewUrl: st.previewUrl,
        note,
      };
      if (shot) {
        state.screenshotBase64 = shot.base64;
        state.screenshotMime = shot.mimeType;
      }
      return state;
    }

    if (existsSync(backgroundPath(serial))) throw new Error(LOST_DISPLAY);
    const [{ width, height }, xml, active] = await Promise.all([
      this.screenSize(serial),
      this.dumpUiXml(serial),
      this.activeWindow(serial),
    ]);
    const elements = xmlToElements(parseUiXml(xml), width, height);
    st.width = width;
    st.height = height;
    st.elements.clear();
    for (const el of elements) st.elements.set(el.id, el);

    const state: ScreenState = {
      deviceId: `android:${serial}`,
      kind: "android",
      activeApp: active,
      windowTitle: active,
      width,
      height,
      elements,
      elementSummary: formatElementOutline(elements),
      note: elements.length === 0 ? "uiautomator returned no usable nodes (screen may be off / secure window)" : undefined,
    };
    if (opts?.includeImage) {
      const shot = await this.screenshotA(serial, opts.maxWidth);
      state.screenshotBase64 = shot.base64;
      state.screenshotMime = shot.mimeType;
    }
    return state;
  }

  private async helperScreenshot(maxWidth: number | undefined, serial: string): Promise<ScreenshotData> {
    const q = maxWidth ? `?maxWidth=${maxWidth}` : "";
    const res = await fetch(this.helperUrl(`/screenshot${q}`), {
      headers: helperAuthHeaders(helperTokenFor(serial)),
      signal: AbortSignal.timeout(HTTP_TIMEOUT),
    });
    if (!res.ok) throw new Error(`helper /screenshot ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    // The helper answers with JPEG; falling back to readPngSize alone was a silent 0.
    const measured = readJpegSize(buf) ?? readPngSize(buf);
    const w = Number(res.headers.get("x-display-width") ?? measured?.width ?? 0);
    const h = Number(res.headers.get("x-display-height") ?? measured?.height ?? 0);
    return {
      base64: buf.toString("base64"),
      mimeType: "image/jpeg",
      width: w,
      height: h,
      logicalWidth: w,
      logicalHeight: h,
    };
  }

  async takeScreenshot(deviceId: string, opts?: { maxWidth?: number }): Promise<ScreenshotData> {
    const serial = await this.serialFor(deviceId);
    const st = this.state(serial);
    if (st.mode === "b") return this.helperScreenshot(opts?.maxWidth, serial);
    if (existsSync(backgroundPath(serial))) throw new Error(LOST_DISPLAY);
    return this.screenshotA(serial, opts?.maxWidth);
  }

  /** The helper binds a capture to a display and increments the id only on a real frame. */
  private async inputFrame(serial: string, displayId: number, after?: number): Promise<Frame> {
    const query = after === undefined ? "" : `?afterFrame=${after}`;
    const response = await fetch(this.helperUrl(`/screenshot${query}`), {
      headers: helperAuthHeaders(helperTokenFor(serial)), signal: AbortSignal.timeout(HTTP_TIMEOUT),
    });
    const id = Number(response.headers.get("x-frame-id") ?? NaN);
    if (!response.ok || !Number.isSafeInteger(id) || id < 0 || Number(response.headers.get("x-display-id")) !== displayId) {
      throw new Error(`无法取得目标虚拟屏 ${displayId} 的有效帧（HTTP ${response.status}）`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!readJpegSize(bytes) && !readPngSize(bytes)) throw new Error("助手返回了无效的截图数据");
    return { id, bytes };
  }

  private async sendInput(serial: string, action: string, steps: Gesture[]): Promise<ActionResult> {
    const st = this.state(serial);
    const target = st.displayId;
    const deviceId = `android:${serial}`;
    const failed = (message: string, verification = "rejected"): ActionResult =>
      ({ ok: false, deviceId, action, message, data: { verification, displayId: target } });
    return this.withSerial(serial, async () => {
      let verification = "adb-accepted";
      let submitted = false;
      try {
        for (const step of steps) {
          if ((await this.inputGate(serial)).status === "blocked") return failed(BLOCKED_INPUT);
          if (st.displayId !== target) return failed("操作目标已变化，请重新读取屏幕。", "unavailable");
          if (st.mode === "a") {
            // A helper started in another process, or an unhealthy forward, must not turn a
            // background gesture into a real tap on the user's main screen.
            try {
              await this.httpJson(serial, "/health");
              return failed("检测到后台助手，请重新读取目标虚拟屏。", "unavailable");
            } catch (err) {
              if ((err as {cause?: {code?: string}})?.cause?.code !== "ECONNREFUSED") {
                return failed(`无法确认后台助手状态，未触碰主屏。${(err as Error).message}`, "unavailable");
              }
            }
            if (existsSync(backgroundPath(serial))) return failed(LOST_DISPLAY, "unavailable");
            const res = await this.adbRun(serial, ["shell", "input", ...step.adb]);
            const log = `${res.stderr}\n${res.stdout}`.trim();
            if (!res.ok || /SecurityException|Permission Denial|permission denied|INJECT_EVENTS|Error:|exception occurred/i.test(log)) {
              return failed(log.slice(0, 500) || `adb input 失败（${res.code}）`);
            }
            continue;
          }
          const health = await this.httpJson<HelperHealth>(serial, "/health");
          if (!health.ok || target <= 0 || health.displayId !== target || health.width !== st.width || health.height !== st.height) {
            return failed("虚拟屏已变化或不可用，请重新读取，未触碰主屏。", "unavailable");
          }
          if (health.inputMode !== INPUT_MODE) return failed(OLD_HELPER);
          const focusBefore = await this.displayFocus(serial, target);
          const before = await this.inputFrame(serial, target);
          submitted = true;
          const reply = await this.httpJson<{ok: boolean; inputMode?: string}>(serial, step.route, {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(step.body),
          });
          if (reply?.ok !== true || reply.inputMode !== INPUT_MODE) {
            return failed("后台助手没有返回同步输入确认，请核对当前画面，勿重复操作。", "unavailable");
          }
          const after = await this.inputFrame(serial, target, before.id);
          if (after.id < before.id) return failed("虚拟屏帧序列已重置，无法确认操作。", "unavailable");
          if (after.id > before.id && !before.bytes.equals(after.bytes)) {
            verification = "frame-changed";
          } else {
            const focusAfter = await this.displayFocus(serial, target);
            // The two Android dumps can spell the same activity as app/.Main or app/app.Main.
            const fullName = (name: string | null) => name?.replace(/^([\w.]+)\/\./, "$1/$1.");
            if (focusBefore === undefined || focusAfter === undefined || fullName(focusBefore) === fullName(focusAfter)) {
              return failed("InputDispatcher 已接受输入，但未观察到同屏画面或焦点变化。效果未确认，请核对后再操作，不要自动重试。", "unchanged");
            }
            verification = "focus-changed";
          }
        }
        const message = verification === "frame-changed" ? "输入已派发，目标虚拟屏画面有变化。"
          : verification === "focus-changed" ? "输入已派发，目标虚拟屏焦点已变化。" : "ADB 已接受输入，请回读核对操作结果。";
        return { ok: true, deviceId, action, message, data: { verification, displayId: target } };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const rejected = /InputDispatcher|SecurityException|permission denied|INJECT_EVENTS/i.test(reason);
        return failed(`${reason}${submitted ? " 请核对当前状态，不要自动重试。" : ""}`, rejected ? "rejected" : "unavailable");
      }
    });
  }

  async click(deviceId: string, opts: ClickOptions): Promise<ActionResult> {
    const serial = await this.serialFor(deviceId);
    const st = this.state(serial);
    const el = opts.elementId === undefined ? undefined : st.elements.get(opts.elementId);
    if (opts.elementId !== undefined && !el) {
      return { ok: false, deviceId: `android:${serial}`, action: "click", message: st.elements.size === 0
        ? "当前屏幕没有可用控件编号，请先读屏或按截图定位。" : `控件 #${opts.elementId} 不在当前快照中，请重新读屏。` };
    }
    const x = el?.x ?? opts.x, y = el?.y ?? opts.y;
    if (x === undefined || y === undefined) return { ok: false, deviceId: `android:${serial}`, action: "click", message: "click needs --id or --x/--y." };
    const px = normToPixel(clampNorm(x), st.width), py = normToPixel(clampNorm(y), st.height);
    const result = await this.sendInput(serial, "click", [{ route: "/tap", body: { x: px, y: py }, adb: ["tap", String(px), String(py)] }]);
    return { ...result, coords: { x: clampNorm(x), y: clampNorm(y), px, py } };
  }

  async typeText(deviceId: string, text: string, opts?: { pressEnter?: boolean }): Promise<ActionResult> {
    const serial = await this.serialFor(deviceId);
    if (this.state(serial).mode === "a" && !/^[\x20-\x7E]*$/.test(text)) {
      return { ok: false, deviceId: `android:${serial}`, action: "type", message: "主屏 ADB 仅支持单行 ASCII，中文输入请先启动后台虚拟屏。" };
    }
    const escaped = "'" + text.replace(/'/g, "'\\''").replace(/ /g, "%s") + "'";
    const steps: Gesture[] = [{ route: "/type", body: { text }, adb: ["text", escaped] }];
    if (opts?.pressEnter) steps.push({ route: "/key", body: { keyCode: 66 }, adb: ["keyevent", "66"] });
    return this.sendInput(serial, "type", steps);
  }

  async keyPress(deviceId: string, keys: string): Promise<ActionResult> {
    const serial = await this.serialFor(deviceId);
    const code = keyCodeFor(keys);
    if (code === undefined) return { ok: false, deviceId: `android:${serial}`, action: "key", message: `unknown key "${keys}"` };
    return this.sendInput(serial, "key", [{ route: "/key", body: { keyCode: code }, adb: ["keyevent", String(code)] }]);
  }

  private swipe(serial: string, action: string, x1: number, y1: number, x2: number, y2: number, durationMs: number) {
    return this.sendInput(serial, action, [{ route: "/swipe", body: { x1, y1, x2, y2, durationMs },
      adb: ["swipe", ...[x1, y1, x2, y2, durationMs].map(String)] }]);
  }

  async scroll(deviceId: string, opts: ScrollOptions): Promise<ActionResult> {
    const serial = await this.serialFor(deviceId);
    const { width, height } = this.state(serial);
    const span = Math.round(Math.min(width, height) * 0.18) * Math.max(1, opts.amount ?? 3);
    const { x1, y1, x2, y2 } = computeScrollGesture(opts.direction, normToPixel(opts.x ?? 500, width), normToPixel(opts.y ?? 500, height), span);
    const clampPx = (v: number, max: number) => Math.max(0, Math.min(max - 1, Math.round(v)));
    return this.swipe(serial, "scroll", clampPx(x1, width), clampPx(y1, height), clampPx(x2, width), clampPx(y2, height), 220);
  }

  async phoneAction(deviceId: string, opts: PhoneActionOptions): Promise<ActionResult> {
    const serial = await this.serialFor(deviceId);
    const st = this.state(serial);
    switch (opts.action) {
      case "start_bg_display": {
        const r = await this.startBackgroundDisplay(deviceId);
        return {
          ok: true,
          deviceId: `android:${serial}`,
          action: opts.action,
          message: `background display ${r.displayId} is live · preview: ${r.previewUrl}`,
          data: r,
        };
      }
      case "stop_bg_display":
        await this.stopBackgroundDisplay(deviceId);
        return { ok: true, deviceId: `android:${serial}`, action: opts.action, message: "background display stopped" };
      case "handoff":
        return this.handoff(deviceId);
      case "open_app": {
        if (!opts.packageName) return { ok: false, deviceId: `android:${serial}`, action: opts.action, message: "open_app needs a package name" };
        if (st.mode === "b") {
          await this.httpJson(serial, "/app/start", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ packageName: opts.packageName }),
          });
        } else {
          if (existsSync(backgroundPath(serial))) return { ok: false, deviceId: `android:${serial}`, action: opts.action, message: LOST_DISPLAY };
          const res = await this.adbRun(serial, [
            "shell", "monkey", "-p", opts.packageName, "-c", "android.intent.category.LAUNCHER", "1",
          ]);
          if (!res.ok) return { ok: false, deviceId: `android:${serial}`, action: opts.action, message: res.stderr.slice(0, 200) };
        }
        return { ok: true, deviceId: `android:${serial}`, action: opts.action, message: `opened ${opts.packageName}` };
      }
      case "back":
      case "home":
      case "recents":
        return this.keyPress(deviceId, opts.action);
      case "swipe":
      case "long_press": {
        const x = normToPixel(opts.x1 ?? 500, st.width), y = normToPixel(opts.y1 ?? 500, st.height);
        const hold = opts.action === "long_press";
        return this.swipe(serial, opts.action, x, y, hold ? x : normToPixel(opts.x2 ?? 500, st.width),
          hold ? y : normToPixel(opts.y2 ?? 500, st.height), opts.durationMs ?? (hold ? 700 : 220));
      }
      default:
        return { ok: false, deviceId: `android:${serial}`, action: opts.action, message: `unsupported phone action: ${opts.action}` };
    }
  }

  /**
   * Release in-process state only. The background display is a *daemon on the
   * phone*: it must survive this CLI invocation, otherwise `phone bg start` would
   * tear down the display it just created (and `phone bg status` could never see it).
   * Teardown is explicit: `phone bg stop` / stopBackgroundDisplay().
   */
  async dispose(): Promise<void> {
    this.states.clear();
    // Never `adb kill-server` here: the server belongs to the shared AdbConnector, and
    // killing it would drop every other host's forwards (MCP + CLI + run in parallel).
  }
}

/* ------------------------------------------------------------------ *
 * small utilities
 * ------------------------------------------------------------------ */

export function findHelperDex(): string | undefined {
  const candidates = [
    new URL("../../helpers/android-helper.dex", import.meta.url).pathname,
    new URL("../../../helpers/android-helper.dex", import.meta.url).pathname,
    path.join(process.cwd(), "helpers", "android-helper.dex"),
  ].map((p) => decodeURIComponent(p));
  return candidates.find((p) => existsSync(p));
}

function isPng(buf: Buffer): boolean {
  return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50;
}

export function readPngSize(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return undefined;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Dimensions straight out of a JPEG SOFn segment (no image decoding needed). */
export function readJpegSize(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;
  let pos = 2;
  while (pos + 9 < buf.length) {
    if (buf[pos] !== 0xff) {
      pos += 1;
      continue;
    }
    const marker = buf[pos + 1];
    if (marker === 0xff) {
      pos += 1;
      continue;
    }
    // Standalone markers carry no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    // End of image / start of scan: the frame header was already skipped over.
    if (marker === 0xd9 || marker === 0xda) return undefined;
    const len = buf.readUInt16BE(pos + 2);
    if (len < 2) return undefined;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      const height = buf.readUInt16BE(pos + 5);
      const width = buf.readUInt16BE(pos + 7);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    pos += 2 + len;
  }
  return undefined;
}
