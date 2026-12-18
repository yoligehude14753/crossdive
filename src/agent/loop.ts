/**
 * CrossDive — Strata / OpenAI-compatible local agent loop.
 *
 * Design goals:
 *  - zero extra dependencies: plain `fetch` + OpenAI tool-calling;
 *  - endpoint auto-discovery with a fixed fallback order;
 *  - KV-cache friendly context: keep ALL text history, keep only the latest
 *    screenshots (older frames collapse into a placeholder string);
 *  - control tree first, pixels only when the tree is empty or requested;
 *  - EmergencyStop (Esc×2) + LoopGuard (3 identical actions) + maxSteps.
 */
import { DEFAULT_MAX_STEPS, clampNorm } from "../contracts.js";
import type { ActionResult, DeviceDriver, ScreenState, ScrollOptions } from "../contracts.js";
import { DriverRegistry, createDriverSet } from "../drivers/registry.js";
import {
  discoverLocalModels,
  flattenModels,
  kindForEndpoint,
  looksLikeVisionModel,
  pickModel,
  probeLocalEndpoint,
  sameModelId,
} from "../runtime/local-models.js";
import type { LocalModel } from "../runtime/local-models.js";
import { screenReadStatus } from "../runtime/screen-read.js";
import { SNAPSHOT_TTL_MS } from "../runtime/snapshot-cache.js";
import { EmergencyStop, LoopGuard, globalStop } from "../runtime/stop.js";

export interface RunAgentOptions {
  goal: string;
  baseUrl?: string;
  model?: string;
  maxSteps?: number;
  /** Injected driver; when absent the loop resolves one through the registry. */
  driver?: DeviceDriver;
  /** Shared registry — the caller owns it, so the loop never disposes it. */
  registry?: DriverRegistry;
  /**
   * Factory used when neither `registry` nor `driver` is passed. Whatever it
   * returns is owned by the loop and disposed in `finally` (tests inject a spy).
   */
  createRegistry?: () => Promise<DriverRegistry>;
  deviceId?: string;
  /**
   * Only accept a model that can see the screen. Without a vision-capable
   * model on the machine the run still happens: images are replaced by a text
   * note and the agent works off the control tree.
   */
  needVision?: boolean;
  /** Tie-break among discovered models: `largest` params (default) or `fastest` (smallest window). */
  prefer?: "largest" | "fastest";
  /** Print the loop transcript to stderr. */
  verbose?: boolean;
}

export interface RunStep {
  index: number;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  message: string;
}

export interface RunResult {
  ok: boolean;
  goal: string;
  steps: RunStep[];
  stoppedReason?: "completed" | "emergency_stop" | "loop_guard" | "max_steps" | "error";
  finalAnswer?: string;
  error?: string;
}

/* ------------------------------------------------------------------ *
 * OpenAI chat payload types (only what this loop needs)
 * ------------------------------------------------------------------ */

export type ChatPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ChatPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export const SCREENSHOT_OMITTED = "[screenshot omitted to preserve KV cache]";

/**
 * Image sliding window: every text turn survives (prefix/KV cache stays warm),
 * only the newest `keep` screenshots remain, older ones become a placeholder.
 */
export function pruneScreenshots(messages: ChatMessage[], keep = 2): ChatMessage[] {
  const keepN = Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : 2;
  const slots: Array<[number, number]> = [];
  messages.forEach((msg, mi) => {
    if (!Array.isArray(msg.content)) return;
    msg.content.forEach((part, pi) => {
      if (part && part.type === "image_url") slots.push([mi, pi]);
    });
  });
  const dropped = new Set(
    slots.slice(0, Math.max(0, slots.length - keepN)).map(([mi, pi]) => `${mi}:${pi}`)
  );
  return messages.map((msg, mi) => {
    if (!Array.isArray(msg.content)) return { ...msg };
    return {
      ...msg,
      content: msg.content.map((part, pi) =>
        dropped.has(`${mi}:${pi}`) ? ({ type: "text", text: SCREENSHOT_OMITTED } as ChatPart) : part
      ),
    };
  });
}

/* ------------------------------------------------------------------ *
 * Endpoint discovery
 * ------------------------------------------------------------------ */

const FALLBACK_BASE_URLS = ["http://127.0.0.1:8080/v1", "http://127.0.0.1:18099/v1", "http://127.0.0.1:11434/v1"];
const ENV_KEYS = ["CROSSDIVE_BASE_URL", "STRATA_BASE_URL", "OPENAI_BASE_URL"] as const;

export function normalizeBaseUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  if (/\/v\d+$/i.test(trimmed)) return trimmed;
  if (/\/v\d+\//i.test(trimmed)) return trimmed.replace(/\/(chat\/completions|models)\/?$/i, "");
  return `${trimmed}/v1`;
}

/** Probe order: explicit flag → env → local fallbacks. Deduplicated. */
export function candidateBaseUrls(baseUrl?: string): string[] {
  const out: string[] = [];
  const push = (raw?: string) => {
    const url = normalizeBaseUrl(raw);
    if (url && !out.includes(url)) out.push(url);
  };
  push(baseUrl);
  for (const key of ENV_KEYS) push(process.env[key]);
  for (const url of FALLBACK_BASE_URLS) push(url);
  return out;
}

async function httpJson(url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const raw = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${raw.slice(0, 160)}`);
    return raw ? JSON.parse(raw) : {};
  } finally {
    clearTimeout(timer);
  }
}

interface Endpoint {
  baseUrl: string;
  models: string[];
  /** The same models with capability fields (empty on the bare-port fallback). */
  parsed: LocalModel[];
}

/** Per-probe limit for `/v1/models`: a local runtime answers in ms or is not there. */
const MODEL_PROBE_TIMEOUT_MS = 800;

function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "::ffff:127.0.0.1";
  } catch {
    return false;
  }
}

/** Reachability only: ids, or `undefined` when the endpoint did not answer. */
async function rawModelIds(baseUrl: string, timeoutMs = 2000): Promise<string[] | undefined> {
  try {
    const data = (await httpJson(`${baseUrl}/models`, { headers: { accept: "application/json" } }, timeoutMs)) as {
      data?: Array<{ id?: string } | string>;
    };
    return (data?.data ?? [])
      .map((m) => (typeof m === "string" ? m : m?.id))
      .filter((id): id is string => typeof id === "string" && id.length > 0);
  } catch {
    return undefined;
  }
}

/**
 * Endpoint resolution, in this order:
 *   ① explicit `baseUrl` → `CROSSDIVE_/STRATA_/OPENAI_BASE_URL`: ask that
 *      endpoint's `/v1/models` and read capability from the same payload;
 *   ② `discoverLocalModels()` over every known local runtime (LM Studio,
 *      Ollama, llama.cpp/Strata, vLLM, the personal tunnel) and take the
 *      `pickModel` winner;
 *   ③ the old fixed ports, bare `/models` — only so a runtime that answers
 *      with an empty or odd payload still reports as reachable instead of
 *      "nothing is running".
 */
async function discoverEndpoint(opts: RunAgentOptions): Promise<Endpoint> {
  const tried: string[] = [];
  const fallbacks = new Set(FALLBACK_BASE_URLS.map((url) => normalizeBaseUrl(url)));
  const preferred = candidateBaseUrls(opts.baseUrl).filter((url) => !fallbacks.has(url));

  for (const baseUrl of preferred) {
    tried.push(baseUrl);
    const probe = await probeLocalEndpoint(baseUrl, kindForEndpoint(baseUrl), { timeoutMs: MODEL_PROBE_TIMEOUT_MS });
    if (!probe?.models.length) continue;
    return { baseUrl, models: probe.models.map((m) => m.id), parsed: probe.models };
  }

  const probes = await discoverLocalModels({ extraEndpoints: preferred.filter(isLoopbackUrl) });
  const chosen = pickModel(flattenModels(probes), { needVision: opts.needVision, prefer: opts.prefer });
  if (chosen) {
    const group = probes.find((probe) => probe.endpoint === chosen.endpoint);
    const models = group?.models ?? [chosen];
    return { baseUrl: chosen.endpoint, models: models.map((m) => m.id), parsed: models };
  }

  for (const baseUrl of FALLBACK_BASE_URLS) {
    const normalized = normalizeBaseUrl(baseUrl) as string;
    if (tried.includes(normalized)) continue;
    tried.push(normalized);
    const models = await rawModelIds(normalized);
    if (models) return { baseUrl: normalized, models, parsed: [] };
  }
  throw new Error(`no local OpenAI-compatible endpoint answered /models (tried: ${tried.join(", ")}) — start Strata/ollama or pass --base-url`);
}

/* ------------------------------------------------------------------ *
 * Runtime stop wiring
 * ------------------------------------------------------------------ */

let activeStop: EmergencyStop = globalStop;

/** Inject a stop instance (tests / embedding). Pass null to fall back to the process singleton. */
export function setAgentStop(stop: EmergencyStop | null): void {
  activeStop = stop ?? globalStop;
}

/* ------------------------------------------------------------------ *
 * Tool schema handed to the model (kept tiny on purpose)
 * ------------------------------------------------------------------ */

/** Shared `device` property: every device-bound tool can address PC or phone. */
const DEVICE_PROPERTY = {
  type: "string",
  description: "desktop (default) | android | android:<serial>",
};

const MODEL_TOOLS = [
  {
    type: "function",
    function: {
      name: "get_devices",
      description: "List the devices CrossDive can drive (desktop + Android) with their ids. Call this first when the target is ambiguous.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_screen_state",
      description: "Read the numbered control tree of the current screen. include_image=true only when the tree is empty or pixels are required.",
      parameters: { type: "object", properties: { device: DEVICE_PROPERTY, include_image: { type: "boolean" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "take_screenshot",
      description: "Capture the screen as an image when the control tree is useless.",
      parameters: { type: "object", properties: { device: DEVICE_PROPERTY } },
    },
  },
  {
    type: "function",
    function: {
      name: "click",
      description: "Click a control by element_id (preferred) or normalized 0-1000 coordinates.",
      parameters: {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          element_id: { type: "integer" },
          x: { type: "number" },
          y: { type: "number" },
          button: { type: "string", enum: ["left", "right", "middle"] },
          double: { type: "boolean" },
          label: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "type_text",
      description: "Type text into the focused field; press_enter submits.",
      parameters: {
        type: "object",
        properties: { device: DEVICE_PROPERTY, text: { type: "string" }, press_enter: { type: "boolean" } },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "key_press",
      description: "Press a key or combo such as enter, esc, ctrl+c, alt+tab.",
      parameters: { type: "object", properties: { device: DEVICE_PROPERTY, keys: { type: "string" } }, required: ["keys"] },
    },
  },
  {
    type: "function",
    function: {
      name: "scroll",
      description: "Scroll at a normalized point (default center).",
      parameters: {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          direction: { type: "string", enum: ["up", "down", "left", "right"] },
          amount: { type: "integer" },
          x: { type: "number" },
          y: { type: "number" },
        },
        required: ["direction"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "phone_action",
      description: "Android-only actions: back, home, recents, open_app, swipe, bg_start, bg_stop, handoff. Defaults to the phone.",
      parameters: {
        type: "object",
        properties: { device: DEVICE_PROPERTY, action: { type: "string" }, params: { type: "object" } },
        required: ["action"],
      },
    },
  },
];

const SYSTEM_PROMPT = [
  "You are CrossDive, a local GUI agent driving a real device (desktop or Android emulated screen).",
  "All coordinates are normalized integers 0-1000. Prefer element_id over raw x/y.",
  "One tool call per turn. Inspect the control tree before acting; ask for a screenshot only when the tree is empty or ambiguous.",
  "After each action the refreshed control tree is appended to the conversation.",
  "When the goal is achieved, reply with plain text and no tool call — that ends the run.",
].join(" ");

const IMAGE_HINT = "screenshot attached";
/** Sent instead of pixels when the model cannot see them (W6/L1). */
const TEXT_ONLY_NOTE =
  "[no screenshot: the selected model has no vision capability — work from the control tree above. If the tree is empty, say what is missing and stop.]";

function dataUrl(base64: string, mime: string): string {
  return `data:${mime};base64,${base64}`;
}

function screenText(state: ScreenState | undefined, label: string): string {
  if (!state) return `${label}: (screen unreadable)`;
  const head = `${label}: ${state.deviceId} · ${state.windowTitle ?? state.activeApp ?? state.kind} · ${state.width}x${state.height}` +
    (state.visibleApp ? ` · visibleApp=${state.visibleApp}` : "");
  return `${head}\n${state.elementSummary}`;
}

interface ToolOutcome {
  ok: boolean;
  message: string;
  text: string;
  image?: string;
  /** Short device tag, so RunResult.steps records which device was hit. */
  label?: string;
}

/** Everything a tool call needs to be routed to the right device. */
interface ToolContext {
  registry: DriverRegistry;
  /** Device the run started on; used when the model omits `device`. */
  fallback: DeviceDriver;
  defaultDeviceId: string;
  /** Whether the model can take images. When false no pixels are ever captured. */
  vision: boolean;
  screens: ScreenBindings;
  /** Where the most recent tool call landed (drives the refreshed screen). */
  last?: { driver: DeviceDriver; deviceId: string };
}

function deviceTag(deviceId: string): string {
  if (!deviceId) return "device";
  if (deviceId.startsWith("android")) return "android";
  if (deviceId.startsWith("desktop")) return "desktop";
  return deviceId;
}

/** Overlay-friendly label: "Desktop · macos" / "Android · emulator-5554". */
function deviceLabel(deviceId: string): string {
  if (deviceId.startsWith("android")) {
    const serial = deviceId.slice("android".length).replace(/^:/, "");
    return serial ? `Android · ${serial}` : "Android";
  }
  if (deviceId.startsWith("desktop")) {
    const os = deviceId.slice("desktop".length).replace(/^:/, "");
    return os ? `Desktop · ${os}` : "Desktop";
  }
  return deviceId || "Desktop";
}

/** Both live frontends must resolve a concrete target before looking up any control. */
export async function resolveDevice(registry: DriverRegistry, spec = "desktop") {
  const raw = spec.trim();
  const kind = raw.startsWith("android") ? "android" : "desktop";
  if (!/^(?:desktop|android)(?::[^\s]+)?$/.test(raw) || raw === "android:none") throw new Error(`Invalid device "${raw}"`);
  const driver = registry.get(kind);
  if (!driver) throw new Error(`No ${kind} driver registered for "${raw}"`);
  if (kind === "android" && raw !== kind) return { driver, deviceId: raw };
  const listed = (await driver.listDevices()).filter(d => d.kind === kind);
  const devices = listed.filter(d => d.online && d.id !== "android:none");
  if (kind === "desktop" && listed.length === 1 && !devices.length) {
    const details = listed[0].details;
    throw new Error(String(details?.reason ?? details?.error ?? "Desktop is offline"));
  }
  if (devices.length !== 1 || (raw !== kind && raw !== devices[0].id)) {
    throw new Error(devices.length > 1 ? "Multiple devices online. Specify android:<serial>." : `No online device for ${raw}`);
  }
  return { driver, deviceId: devices[0].id };
}

type TargetDriver = DeviceDriver & {
  expectWindow?(windowId: string, windowTitle?: string, focusId?: string): void;
  currentDisplayId?(deviceId: string): Promise<number>;
};
type ObservedScreen = ScreenState & { windowId?: string };

/** Per-session identities. Never copy a control id from another device or a failed read. */
export class ScreenBindings {
  private readonly seen = new Map<string, { state: ObservedScreen; time: number }>();

  forget(id: string) {
    this.seen.delete(id);
    if (id === "desktop" || id === "android") {
      for (const key of this.seen.keys()) if (key.startsWith(`${id}:`)) this.seen.delete(key);
    }
  }

  restore(state: ObservedScreen, time: number): void {
    this.forget(state.deviceId);
    const status = screenReadStatus(state);
    if (!Number.isFinite(time) || time > Date.now() || status === "permission-denied" || status === "unavailable") return;
    this.seen.set(state.deviceId, { state: { ...state, screenshotBase64: undefined }, time });
  }

  async read(driver: DeviceDriver, id: string, opts: { includeImage: boolean; maxWidth?: number } = { includeImage: false }) {
    this.forget(id);
    const state = await driver.getScreenState(id, opts);
    if (state.deviceId !== id || state.kind !== driver.kind) throw new Error(`Screen does not belong to ${id}`);
    const status = screenReadStatus(state);
    if (status === "permission-denied" || status === "unavailable") {
      throw new Error(state.note?.startsWith(status) ? state.note : `${status}: ${state.note ?? id}`);
    }
    this.restore(state, Date.now());
    return state;
  }

  async beforeInput(driver: TargetDriver, id: string, elementId?: number) {
    const last = this.seen.get(id);
    if (!last || last.state.kind !== driver.kind || Date.now() - last.time > SNAPSHOT_TTL_MS) throw new Error(`Read ${id} with get_screen_state before input`);
    const { state } = last;
    if (driver.currentDisplayId && (await driver.currentDisplayId(id)) !== (state.displayId ?? 0)) {
      throw new Error("Android display changed. Read the target again.");
    }
    const control = state.elements.find(el => el.id === elementId);
    if (elementId != null) {
      if (!control) throw new Error(`No control #${elementId} on ${id}. Read the target again.`);
      // A driver may retain its own element table after the UI has redrawn.
      const fresh: ObservedScreen = await this.read(driver, id);
      const current = fresh.elements.find(el => el.id === elementId);
      if (!current || fresh.displayId !== state.displayId || fresh.windowId !== state.windowId ||
          fresh.windowTitle !== state.windowTitle || fresh.activeApp !== state.activeApp ||
          fresh.visibleApp !== state.visibleApp || fresh.width !== state.width ||
          fresh.height !== state.height || current.label !== control.label || current.role !== control.role ||
          current.x !== control.x || current.y !== control.y || current.bounds.some((n, i) => n !== control.bounds[i])) {
        this.forget(id);
        throw new Error(`Control #${elementId} changed. Read the target again.`);
      }
    }
    if (driver.expectWindow) {
      if (!state.windowId) throw new Error("Missing foreground window identity. Read the target again.");
      driver.expectWindow(state.windowId, state.windowTitle, state.focusId);
    }
    return control;
  }
}

export function isActionConfirmed(result: ActionResult): boolean {
  const status = result.data?.verification;
  return result.ok === true && (status === undefined || status === "frame-changed" || status === "focus-changed" || status === "content-changed");
}

export function checkAction(result: ActionResult): ActionResult {
  const status = result.data?.verification;
  if (!isActionConfirmed(result)) {
    throw new Error(`${result.message}${status ? ` (${status})` : ""}. Verify the current screen. Do not replay this action.`);
  }
  return result;
}

async function executeTool(
  ctx: ToolContext,
  name: string,
  args: Record<string, unknown>,
  maxWidth?: number
): Promise<ToolOutcome> {
  const num = (k: string) => (typeof args[k] === "number" ? (args[k] as number) : undefined);
  const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : undefined);
  try {
    if (name === "get_devices") {
      const devices = await ctx.registry.listDevices();
      const body =
        devices.length === 0
          ? "no devices registered — run `crossdive doctor`"
          : devices
              .map(
                (d) =>
                  `${d.id} · ${d.os} · ${d.online ? "online" : "offline"} · ${d.width ?? "?"}x${d.height ?? "?"} · ${d.capabilities.join(",") || "-"}`
              )
              .join("\n");
      return { ok: true, label: "devices", message: `${devices.length} device(s)`, text: body };
    }

    // phone_action is Android-only: default it to the phone even on a desktop run.
    const requested = str("device") ?? (name === "phone_action" && ctx.fallback.kind !== "android" ? "android" : ctx.defaultDeviceId);
    const { driver, deviceId } = requested === ctx.defaultDeviceId
      ? { driver: ctx.fallback, deviceId: requested } : await resolveDevice(ctx.registry, requested);
    if (name === "phone_action" && driver.kind !== "android") throw new Error("phone_action requires Android");
    if (["click", "key_press", "type_text", "scroll"].includes(name) ||
        (name === "phone_action" && !["bg_start", "bg_stop", "open_app", "handoff"].includes(str("action") ?? ""))) {
      await ctx.screens.beforeInput(driver, deviceId, name === "click" ? num("element_id") : undefined);
    }
    const label = deviceTag(deviceId);
    ctx.last = { driver, deviceId };

    switch (name) {
      case "get_screen_state":
      case "take_screenshot": {
        const isShot = name === "take_screenshot";
        // Token saver (P0-3③): pixels only when explicitly requested, when the
        // control tree is empty, or when the tool IS take_screenshot — and
        // never for a text-only model (W6/L1: vision is a capability, not an
        // assumption; a 7B text model must not be handed a JPEG it cannot see).
        const wantImage = ctx.vision && (isShot || Boolean(args.include_image));
        const state = await ctx.screens.read(driver, deviceId, { includeImage: wantImage, maxWidth });
        const body = screenText(state, "screen");
        let b64 = state.screenshotBase64;
        let mime = state.screenshotMime ?? "image/jpeg";
        if (ctx.vision && !b64 && (isShot || state.elements.length === 0)) {
          const shot = await driver.takeScreenshot(deviceId, { maxWidth, displayId: state.displayId });
          b64 = shot.base64;
          mime = shot.mimeType;
        }
        if (!b64) {
          const why = ctx.vision ? "" : " · text-only model (no image sent)";
          return { ok: true, label, message: `screen read (no image) · ${state.elements.length} elements${why}`, text: body };
        }
        return {
          ok: true,
          label,
          message: `screen ${state.width}x${state.height} · ${state.elements.length} elements · image`,
          text: body,
          image: dataUrl(b64, mime),
        };
      }
      case "click": {
        const elementId = num("element_id");
        const x = num("x");
        const y = num("y");
        if (elementId == null && (x == null || y == null)) {
          return { ok: false, label, message: "click needs element_id or x/y", text: "ERROR click needs element_id or x/y" };
        }
        const res = checkAction(await driver.click(deviceId, {
          elementId,
          x: elementId == null && x != null ? clampNorm(x) : undefined,
          y: elementId == null && y != null ? clampNorm(y) : undefined,
          button: (str("button") as "left" | "right" | "middle" | undefined) ?? "left",
          double: Boolean(args.double),
          label: str("label"),
        }));
        const where = res.coords ? `@(${res.coords.x},${res.coords.y})` : `element #${elementId}`;
        return {
          ok: res.ok,
          label,
          message: res.message,
          text: `${res.ok ? "ok" : "failed"} click ${where} · ${res.message}`,
        };
      }
      case "type_text": {
        const body = str("text") ?? "";
        if (!body) return { ok: false, label, message: "text required", text: "ERROR text required" };
        const res = checkAction(await driver.typeText(deviceId, body, { pressEnter: Boolean(args.press_enter) }));
        return { ok: res.ok, label, message: res.message, text: `${res.ok ? "ok" : "failed"} type_text · ${res.message}` };
      }
      case "key_press": {
        const keys = str("keys") ?? "";
        if (!keys) return { ok: false, label, message: "keys required", text: "ERROR keys required" };
        const res = checkAction(await driver.keyPress(deviceId, keys));
        return {
          ok: res.ok,
          label,
          message: res.message,
          text: `${res.ok ? "ok" : "failed"} key_press ${keys} · ${res.message}`,
        };
      }
      case "scroll": {
        const direction = (str("direction") ?? "down") as ScrollOptions["direction"];
        const res = checkAction(await driver.scroll(deviceId, {
          direction,
          amount: num("amount"),
          x: num("x") != null ? clampNorm(num("x") as number) : undefined,
          y: num("y") != null ? clampNorm(num("y") as number) : undefined,
        }));
        return {
          ok: res.ok,
          label,
          message: res.message,
          text: `${res.ok ? "ok" : "failed"} scroll ${direction} · ${res.message}`,
        };
      }
      case "phone_action": {
        const action = str("action") ?? "";
        const params = (args.params ?? {}) as Record<string, unknown>;
        if (action === "bg_start") {
          if (!driver.startBackgroundDisplay) {
            return { ok: false, label, message: "no background display support", text: "ERROR no background display" };
          }
          const r = await driver.startBackgroundDisplay(deviceId, {});
          return {
            ok: true,
            label,
            message: `bg display ${r.displayId}`,
            text: `ok bg display ${r.displayId}`,
          };
        }
        if (action === "bg_stop") {
          if (!driver.stopBackgroundDisplay) {
            return { ok: false, label, message: "no background display support", text: "ERROR no background display" };
          }
          await driver.stopBackgroundDisplay(deviceId);
          return { ok: true, label, message: "bg display stopped", text: "ok bg display stopped" };
        }
        if (action === "handoff" && driver.handoff) {
          const r = checkAction(await driver.handoff(deviceId));
          return { ok: r.ok, label, message: r.message, text: `${r.ok ? "ok" : "failed"} handoff · ${r.message}` };
        }
        if (!driver.phoneAction) {
          return { ok: false, label, message: "no phoneAction support", text: "ERROR driver has no phoneAction" };
        }
        const r = checkAction(await driver.phoneAction(deviceId, {
          action: action as "swipe" | "back" | "home" | "recents" | "open_app" | "long_press",
          packageName: typeof params.package === "string" ? params.package : str("package"),
          x1: typeof params.x1 === "number" ? params.x1 : undefined,
          y1: typeof params.y1 === "number" ? params.y1 : undefined,
          x2: typeof params.x2 === "number" ? params.x2 : undefined,
          y2: typeof params.y2 === "number" ? params.y2 : undefined,
          durationMs: typeof params.durationMs === "number" ? params.durationMs : undefined,
        }));
        return { ok: r.ok, label, message: r.message, text: `${r.ok ? "ok" : "failed"} phone ${action} · ${r.message}` };
      }
      default:
        return { ok: false, label, message: `unknown tool ${name}`, text: `ERROR unknown tool "${name}"` };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, message, text: `ERROR ${message}` };
  }
}

/* ------------------------------------------------------------------ *
 * Chat call
 * ------------------------------------------------------------------ */

interface ChatChoiceMessage {
  content?: string | null;
  tool_calls?: ToolCall[];
}

async function chatCompletion(
  endpoint: Endpoint,
  model: string,
  messages: ChatMessage[],
  timeoutMs = 180_000
): Promise<ChatChoiceMessage> {
  const thinkingRaw = process.env.CROSSDIVE_ENABLE_THINKING;
  const thinking = thinkingRaw === undefined || thinkingRaw === "" ? undefined : !/^(0|false|off|no)$/i.test(thinkingRaw);
  const body = {
    model,
    messages,
    tools: MODEL_TOOLS,
    tool_choice: "auto",
    temperature: 0.2,
    stream: false,
    ...(thinking === undefined ? {} : { enable_thinking: thinking }),
  };
  const data = (await httpJson(
    `${endpoint.baseUrl}/chat/completions`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    timeoutMs
  )) as { choices?: Array<{ message?: ChatChoiceMessage }> };
  const message = data?.choices?.[0]?.message;
  if (!message) throw new Error("malformed chat/completions response (no choices[0].message)");
  return message;
}

/* ------------------------------------------------------------------ *
 * Main loop
 * ------------------------------------------------------------------ */

export async function runAgentLoop(opts: RunAgentOptions): Promise<RunResult> {
  const goal = opts.goal;
  const steps: RunStep[] = [];
  const log = (line: string) => {
    if (opts.verbose) console.error(`[crossdive] ${line}`);
  };
  const finish = (result: Omit<RunResult, "goal" | "steps">): RunResult => ({ goal, steps, ...result });
  const unsubscribers: Array<() => void> = [];
  /** Registry this run owns (and must therefore dispose); caller-supplied ones are never touched. */
  let ownedRegistry: DriverRegistry | undefined;
  /** Desktop overlay teardown, wired once the driver set is known. */
  let hideOverlay: (() => Promise<void>) | undefined;

  try {
    const endpoint = await discoverEndpoint(opts);
    const model = opts.model ?? endpoint.models[0];
    if (!model) throw new Error(`endpoint ${endpoint.baseUrl} exposes no models — load a model or pass --model`);
    // Capability comes from the probe when it covered this model, else from the
    // name heuristic — never from "it usually works".
    const capability = endpoint.parsed.find((m) => sameModelId(m.id, model));
    const vision = capability?.vision ?? looksLikeVisionModel(model);
    log(
      `endpoint ${endpoint.baseUrl} · model ${model} · vision ${vision ? "yes" : "no"}` +
        (capability?.visionSource ? ` (${capability.visionSource})` : " (name heuristic)") +
        (capability?.contextLength ? ` · ctx ${capability.contextLength}` : "")
    );
    if (opts.needVision && !vision) {
      log(`needVision was set but no vision-capable model is available — continuing text-only`);
    }

    // P0-3①: hold the driver set ourselves so `finally` can always dispose it.
    let registry: DriverRegistry;
    if (opts.registry) {
      registry = opts.registry;
    } else if (opts.createRegistry) {
      registry = ownedRegistry = await opts.createRegistry();
    } else if (!opts.driver) {
      registry = ownedRegistry = await createDriverSet();
    } else {
      // Wrap the injected driver so routing + overlay lookups still resolve.
      // Neither the wrapper nor the caller's driver may be disposed by this loop.
      const local = new DriverRegistry();
      local.register(opts.driver, opts.driver.kind === "android" ? "android" : "desktop", 10);
      registry = local;
    }

    const { driver, deviceId } = await resolveDevice(registry, opts.deviceId ?? opts.driver?.kind ?? "desktop");

    // P0-3④: drive the desktop overlay capsule from the loop itself.
    const desktopDriver = registry.get("desktop") ?? (driver.kind === "desktop" ? driver : undefined);
    const showTurn = async (text: string): Promise<void> => {
      const target = desktopDriver ?? registry.get("desktop");
      if (!target?.showOverlayStatus) return;
      try {
        await target.showOverlayStatus({ visible: true, text });
      } catch {
        /* overlay is cosmetic */
      }
    };
    hideOverlay = async (): Promise<void> => {
      try {
        await (desktopDriver ?? registry.get("desktop"))?.hideOverlay?.();
      } catch {
        /* overlay is cosmetic */
      }
    };
    const ctx: ToolContext = { registry, fallback: driver, defaultDeviceId: deviceId, vision, screens: new ScreenBindings() };

    const stop = activeStop;
    let stopReason = "";
    if (stop.isAborted) return finish({ ok: false, stoppedReason: "emergency_stop", error: `stopped: ${stop.abortReason}` });
    unsubscribers.push(stop.onAbort((reason) => {
      stopReason = reason;
    }));

    const guard = new LoopGuard(3);
    const maxSteps = Math.max(1, Math.floor(opts.maxSteps ?? DEFAULT_MAX_STEPS));

    const first = await ctx.screens.read(driver, deviceId);
    const initial: ChatPart[] = [
      { type: "text", text: `Goal: ${goal}\nDevice: ${deviceId} (${driver.kind})\n\n${screenText(first, "initial screen")}` },
    ];
    if (first && first.elements.length === 0) {
      if (!vision) {
        // Capturing would be wasted work: the model cannot read the pixels.
        initial.push({ type: "text", text: TEXT_ONLY_NOTE });
      } else {
        const shot = await driver.takeScreenshot(deviceId, { displayId: first.displayId });
        initial.push({ type: "text", text: IMAGE_HINT });
        initial.push({ type: "image_url", image_url: { url: dataUrl(shot.base64, shot.mimeType) } });
      }
    }
    const messages: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }, { role: "user", content: initial }];

    while (steps.length < maxSteps) {
      if (stop.isAborted || stopReason) {
        return finish({ ok: false, stoppedReason: "emergency_stop", error: `stopped: ${stop.abortReason || stopReason}` });
      }
      const turn = steps.length + 1;
      log(`turn ${turn}/${maxSteps}`);
      await showTurn(`CrossDive · turn ${turn}/${maxSteps} · ${deviceLabel(deviceId)}`);
      const reply = await chatCompletion(endpoint, model, pruneScreenshots(messages, 2));
      const assistant: ChatMessage = { role: "assistant", content: reply.content ?? null };
      if (reply.tool_calls?.length) assistant.tool_calls = reply.tool_calls;
      messages.push(assistant);

      if (!reply.tool_calls?.length) {
        const answer = (reply.content ?? "").trim();
        log(`completed: ${answer.slice(0, 120)}`);
        return finish({ ok: true, stoppedReason: "completed", finalAnswer: answer });
      }

      let latest: ScreenState | undefined;
      for (const call of reply.tool_calls) {
        if (stop.isAborted || stopReason) {
          return finish({ ok: false, stoppedReason: "emergency_stop", error: `stopped: ${stop.abortReason || stopReason}` });
        }
        if (steps.length >= maxSteps) {
          return finish({ ok: false, stoppedReason: "max_steps", error: `hit maxSteps=${maxSteps}` });
        }
        const name = call.function?.name ?? "";
        let args: Record<string, unknown> = {};
        try {
          args = call.function?.arguments ? (JSON.parse(call.function.arguments) as Record<string, unknown>) : {};
        } catch {
          throw new Error(`Invalid arguments for ${name}`);
        }
        const signature = `${name}:${JSON.stringify(args)}`;
        if (guard.record(signature).tripped) {
          log(`loop_guard tripped on ${signature}`);
          return finish({ ok: false, stoppedReason: "loop_guard", error: `same action repeated 3x: ${signature}` });
        }

        const outcome = await executeTool(ctx, name, args);
        steps.push({
          index: steps.length + 1,
          tool: name,
          args,
          ok: outcome.ok,
          message: `[${outcome.label ?? deviceTag(deviceId)}] ${outcome.message}`,
        });
        log(`step ${steps.length} ${name} -> ${outcome.ok ? "ok" : "fail"} ${outcome.message}`);
        if (!outcome.ok) return finish({ ok: false, stoppedReason: "error", error: outcome.message });
        messages.push({ role: "tool", tool_call_id: call.id, name, content: outcome.text });
        if (outcome.image && vision) {
          messages.push({
            role: "user",
            content: [
              { type: "text", text: `[after ${name}]` },
              { type: "image_url", image_url: { url: outcome.image } },
            ],
          });
        } else if (outcome.image) {
          // Defensive: executeTool already refuses to capture for a text-only
          // model, so an image here would mean a driver forced one.
          messages.push({
            role: "user",
            content: `[after ${name}] image dropped: ${model} has no vision — see the control tree above`,
          });
        }
        if (stop.isAborted || stopReason) {
          return finish({ ok: false, stoppedReason: "emergency_stop", error: `stopped: ${stop.abortReason || stopReason}` });
        }
        // Refresh from the device the action actually hit (cross-device runs).
        latest = await ctx.screens.read(ctx.last?.driver ?? driver, ctx.last?.deviceId ?? deviceId);
      }

      const refreshed = latest;
      messages.push({ role: "user", content: `[refreshed screen after step ${steps.length}]\n${screenText(refreshed, "screen")}` });
      await hideOverlay?.();
    }

    return finish({ ok: false, stoppedReason: "max_steps", error: `hit maxSteps=${maxSteps}` });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`error: ${message}`);
    return finish({ ok: false, stoppedReason: "error", error: message });
  } finally {
    for (const off of unsubscribers) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    // Unconditional teardown (P0-3①/④): a leaked desktop helper keeps the
    // process alive, and a stranded overlay capsule sits on top of the screen.
    await hideOverlay?.();
    if (ownedRegistry) {
      try {
        await ownedRegistry.dispose();
      } catch {
        /* best-effort teardown */
      }
    }
  }
}
