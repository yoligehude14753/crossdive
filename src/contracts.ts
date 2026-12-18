/**
 * CrossDive — frozen cross-worker contracts.
 *
 * EVERY worker imports types from here and MUST NOT change this file.
 * Coordinates are ALWAYS normalized to the integer range [0, 1000] on both axes
 * for desktops and Android alike, so a model can reason in one coordinate space.
 */

/* ------------------------------------------------------------------ *
 * Core device / UI model
 * ------------------------------------------------------------------ */

export type DeviceKind = "desktop" | "android";

export interface DeviceInfo {
  /** "desktop" | "desktop:macos" | "android:<serial>" */
  id: string;
  kind: DeviceKind;
  name: string;
  /** "macos" | "windows" | "linux" | "android" */
  os: string;
  width?: number;
  height?: number;
  online: boolean;
  capabilities: string[];
  details?: Record<string, unknown>;
}

export interface UIElement {
  id: number;
  role: string;
  label: string;
  value?: string;
  /** Normalized center x in [0, 1000] */
  x: number;
  /** Normalized center y in [0, 1000] */
  y: number;
  /** Normalized bounding box [left, top, right, bottom] in [0, 1000] */
  bounds: [number, number, number, number];
  clickable?: boolean;
  focused?: boolean;
}

export interface ScreenshotData {
  base64: string;
  mimeType: "image/jpeg" | "image/png";
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
}

export interface ScreenState {
  deviceId: string;
  kind: DeviceKind;
  activeApp?: string;
  /** Top visible application on a verified virtual display, independent of input focus. */
  visibleApp?: string;
  windowTitle?: string;
  /** Opaque identity of the focused control in this observation. Never a text value. */
  focusId?: string;
  width: number;
  height: number;
  elements: UIElement[];
  /** Pre-formatted compact numbered outline (token-cheap default output). */
  elementSummary: string;
  screenshotPath?: string;
  screenshotBase64?: string;
  screenshotMime?: "image/jpeg" | "image/png";
  displayId?: number;
  /** Live MJPEG preview URL for the Android background virtual display. */
  previewUrl?: string;
  note?: string;
}

export interface ClickOptions {
  /** Normalized x in [0, 1000]; ignored when elementId is given. */
  x?: number;
  /** Normalized y in [0, 1000]; ignored when elementId is given. */
  y?: number;
  /** Element id from the most recent getScreenState() call. */
  elementId?: number;
  button?: "left" | "right" | "middle";
  double?: boolean;
  /** Short human label shown next to the overlay ripple. */
  label?: string;
}

export interface ScrollOptions {
  direction: "up" | "down" | "left" | "right";
  amount?: number;
  /** Optional normalized coordinates [0, 1000]; defaults to center. */
  x?: number;
  y?: number;
}

export interface PhoneActionOptions {
  action:
    | "swipe"
    | "back"
    | "home"
    | "recents"
    | "open_app"
    | "long_press"
    | "start_bg_display"
    | "stop_bg_display"
    | "handoff";
  packageName?: string;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  durationMs?: number;
  label?: string;
}

export interface ActionResult {
  ok: boolean;
  deviceId: string;
  action: string;
  message: string;
  coords?: { x: number; y: number; px: number; py: number };
  data?: Record<string, unknown>;
}

export interface OverlayStatus {
  visible: boolean;
  text: string;
  subtext?: string;
}

/**
 * Every driver implements this. `createDriverSet()` registers them;
 * CLI / MCP / loop only ever talk to this interface.
 */
export interface DeviceDriver {
  readonly kind: DeviceKind;
  /** Stable identifier for a single desktop target. Reading it must not start a helper. */
  readonly deviceId?: string;
  listDevices(): Promise<DeviceInfo[]>;
  getScreenState(
    deviceId: string,
    opts?: { includeImage?: boolean; maxWidth?: number; displayId?: number }
  ): Promise<ScreenState>;
  takeScreenshot(
    deviceId: string,
    opts?: { maxWidth?: number; displayId?: number }
  ): Promise<ScreenshotData>;
  click(deviceId: string, opts: ClickOptions): Promise<ActionResult>;
  typeText(deviceId: string, text: string, opts?: { pressEnter?: boolean }): Promise<ActionResult>;
  keyPress(deviceId: string, keys: string): Promise<ActionResult>;
  scroll(deviceId: string, opts: ScrollOptions): Promise<ActionResult>;
  phoneAction?(deviceId: string, opts: PhoneActionOptions): Promise<ActionResult>;

  /** Desktop-only overlay controls. */
  showOverlayStatus?(status: OverlayStatus): Promise<void>;
  flashOverlayClick?(xNorm: number, yNorm: number, label?: string): Promise<void>;
  hideOverlay?(): Promise<void>;

  /** Android-only background virtual display lifecycle. */
  startBackgroundDisplay?(
    deviceId: string,
    opts?: { width?: number; height?: number; dpi?: number }
  ): Promise<{ displayId: number; previewUrl: string }>;
  stopBackgroundDisplay?(deviceId: string): Promise<void>;
  handoff?(deviceId: string): Promise<ActionResult>;

  dispose?(): Promise<void>;
}

/* ------------------------------------------------------------------ *
 * Coordination helpers (pure functions — shared by all workers)
 * ------------------------------------------------------------------ */

export function clampNorm(v: number): number {
  if (!Number.isFinite(v)) return 500;
  return Math.max(0, Math.min(1000, Math.round(v)));
}

export function normToPixel(norm: number, size: number): number {
  const clamped = Math.max(0, Math.min(1000, norm));
  return Math.max(0, Math.min(Math.max(0, size - 1), Math.round((clamped / 1000) * size)));
}

export function pixelToNorm(px: number, size: number): number {
  if (size <= 0) return 0;
  return clampNorm((px / size) * 1000);
}

export function normBoxToElement(
  left: number,
  top: number,
  right: number,
  bottom: number,
  screenWidth: number,
  screenHeight: number
): { x: number; y: number; bounds: [number, number, number, number] } {
  const l = pixelToNorm(left, screenWidth);
  const t = pixelToNorm(top, screenHeight);
  const r = pixelToNorm(right, screenWidth);
  const b = pixelToNorm(bottom, screenHeight);
  return {
    x: clampNorm((l + r) / 2),
    y: clampNorm((t + b) / 2),
    bounds: [l, t, r, b],
  };
}

export function formatElementOutline(elements: UIElement[], maxItems = 80): string {
  if (elements.length === 0) {
    return "(no accessibility elements detected — use screenshot coordinates)";
  }
  return elements
    .slice(0, maxItems)
    .map((el) => {
      const val = el.value && el.value !== el.label ? ` val="${el.value.slice(0, 40)}"` : "";
      return `[${el.id}] ${el.role} "${el.label.slice(0, 60)}"${val} @(${el.x},${el.y})`;
    })
    .join("\n");
}

/* ------------------------------------------------------------------ *
 * Desktop helper stdio protocol (macOS Swift / Windows PowerShell helper)
 * JSON-lines over stdin/stdout. One request per line, one response per line.
 * ------------------------------------------------------------------ */

export type DesktopHelperCommand =
  | "ping"
  | "permissions"
  | "screen"
  | "screenshot"
  | "click"
  | "move"
  | "drag"
  | "scroll"
  | "type"
  | "key"
  | "windows"
  | "focus"
  | "overlay_status"
  | "overlay_flash"
  | "overlay_hide"
  | "shutdown";

export interface DesktopHelperRequest {
  id: string;
  cmd: DesktopHelperCommand;
  params?: Record<string, unknown>;
}

export interface DesktopHelperResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  code?: string;
}

/** Unsolicited event line pushed by a helper (no `id`). */
export interface DesktopHelperEvent {
  event: "emergency_stop" | "log" | "ready";
  reason?: string;
  detail?: string;
}

export interface PermissionsResult {
  accessibility: boolean;
  screenRecording: boolean;
  /** macOS only; undefined on platforms that do not gate the microphone. */
  microphone?: boolean;
  /** macOS only; drives the on-device SFSpeechRecognizer path. */
  speechRecognition?: boolean;
  /** One-line copy-pasteable fix commands, per missing permission. */
  hints?: string[];
}

/* ------------------------------------------------------------------ *
 * Android headless helper HTTP protocol (helpers/android-helper.dex)
 * Bound to 127.0.0.1:27190 through `adb forward`.
 * ------------------------------------------------------------------ */

export const ANDROID_HELPER_PORT = 27190;
export const ANDROID_HELPER_BASE = `http://127.0.0.1:${ANDROID_HELPER_PORT}`;

export interface AndroidHealth {
  ok: boolean;
  version: string;
  displayId: number;
  width: number;
  height: number;
  apiLevel: number;
}

export interface AndroidDisplayStartRequest {
  width?: number;
  height?: number;
  dpi?: number;
}

export interface AndroidDisplayStartResponse {
  ok: boolean;
  displayId: number;
  width: number;
  height: number;
  streamPath: string;
}

export interface AndroidTreeElement {
  id: number;
  role: string;
  label: string;
  value?: string;
  bounds: [number, number, number, number];
  clickable?: boolean;
  focused?: boolean;
}

export interface AndroidTreeResponse {
  ok: boolean;
  supported: boolean;
  displayId: number;
  visibleApp?: string;
  elements: AndroidTreeElement[];
}

export interface AndroidTapRequest {
  x: number;
  y: number;
}
export interface AndroidSwipeRequest {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  durationMs?: number;
}
export interface AndroidKeyRequest {
  keyCode: number;
}
export interface AndroidTypeRequest {
  text: string;
}
export interface AndroidAppStartRequest {
  packageName: string;
}
export interface AndroidHandoffResponse {
  ok: boolean;
  taskId?: number;
}

/* ------------------------------------------------------------------ *
 * Version / limits shared by every worker
 * ------------------------------------------------------------------ */

/** Keep Windows CLI JSON lossless through legacy PowerShell code pages.
 * Escape UTF-16 code units so non-BMP characters round-trip as surrogate pairs. */
export function stringifyCliJson(value: unknown, platform: NodeJS.Platform = process.platform): string {
  const json = JSON.stringify(value);
  return platform === "win32"
    ? json.replace(/[^\x00-\x7f]/g, ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"))
    : json;
}

export const CROSSDIVE_VERSION = "0.1.1";
export const DEFAULT_MAX_WIDTH = 1280;
export const DEFAULT_JPEG_QUALITY = 0.72;
export const ANDROID_STREAM_FPS = 10;
export const DEFAULT_MAX_STEPS = 25;
