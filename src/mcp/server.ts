/**
 * CrossDive — thin MCP stdio adapter.
 *
 * stdout is the JSON-RPC channel: log through console.error only.
 * Device access always goes through src/drivers/registry.ts (the single seam).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { CROSSDIVE_VERSION, clampNorm } from "../contracts.js";
import type { ActionResult, DeviceDriver, PhoneActionOptions, ScreenState } from "../contracts.js";
import { DriverRegistry, createDriverSet } from "../drivers/registry.js";
import { checkAction, resolveDevice, ScreenBindings } from "../agent/loop.js";
import { screenFailure, screenReadStatus } from "../runtime/screen-read.js";

export interface McpServerOptions {
  /** Defaults to stdio transport. */
  stdio?: boolean;
}

export const TOOL_NAMES = [
  "get_devices",
  "get_screen_state",
  "take_screenshot",
  "click",
  "type_text",
  "key_press",
  "scroll",
  "phone_action",
  "listen_voice",
] as const;

/* ------------------------------------------------------------------ *
 * Voice (duck-typed: V1/V2 add these to the desktop drivers, and they are
 * deliberately NOT part of contracts.ts)
 * ------------------------------------------------------------------ */

interface VoiceRecordResult {
  ok: boolean;
  path?: string;
  durationMs?: number;
  reason?: string;
  code?: string;
  message?: string;
}

interface VoiceListenResult {
  ok: boolean;
  text?: string;
  onDevice?: boolean;
  code?: string;
  message?: string;
}

interface VoiceDriver extends DeviceDriver {
  recordVoice?(opts?: { outPath?: string; maxSec?: number; silenceMs?: number }): Promise<VoiceRecordResult>;
  listenVoice?(opts?: { lang?: string; maxSec?: number; onPartial?: (t: string) => void }): Promise<VoiceListenResult>;
}

interface AsrTranscribeResult {
  ok: boolean;
  text: string;
  backend: string;
  source?: string;
  error?: { kind: string; message: string };
}

interface AsrTranscribeOptions {
  wavPath: string;
  language?: string;
  asrUrl?: string;
  asrModel?: string;
  asrKeyFile?: string;
  native?: unknown;
}

/**
 * `src/runtime/asr.ts` is a parallel worker's file: import by URL so a missing
 * module is a readable tool error instead of a compile-time TS2307.
 */
async function loadAsr(): Promise<{ transcribe?: (o: AsrTranscribeOptions) => Promise<AsrTranscribeResult> } | undefined> {
  for (const rel of ["../runtime/asr.js", "../runtime/asr.ts"]) {
    try {
      const spec = new URL(rel, import.meta.url).href;
      const mod = (await import(spec)) as { transcribe?: (o: AsrTranscribeOptions) => Promise<AsrTranscribeResult> };
      if (mod && typeof mod.transcribe === "function") return mod;
    } catch {
      /* not generated yet — try the next candidate */
    }
  }
  return undefined;
}

const ASR_HINT = "export CROSSDIVE_ASR_URL=http://127.0.0.1:8000/v1  # or `crossdive doctor`";

export interface CrossDiveMcpServer {
  server: McpServer;
  registry: DriverRegistry;
  toolNames: string[];
  /** Direct in-process invoke (tests / Strata bridge). */
  callTool(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
}

/**
 * `CROSSDIVE_MCP_FLASH=1` is an escape hatch for legacy desktop drivers that do
 * not flash on their own. MacOsDriver.click / WindowsDriver.click already flash
 * internally, so leaving this off (the default) avoids the double blink (P1-1①).
 */
const MCP_FLASH = /^(1|true|on|yes)$/i.test(process.env.CROSSDIVE_MCP_FLASH ?? "");
const DEVICE_HELP = "desktop (default) | android | android:<serial>";

const text = (body: string): CallToolResult => ({ content: [{ type: "text", text: body }] });
const fail = (message: string): CallToolResult => ({ content: [{ type: "text", text: `ERROR ${message}` }], isError: true });
const okText = (result: ActionResult): string => `ok · ${checkAction(result).message}`;

function summary(s: ScreenState): string {
  const head = `${s.deviceId} · ${s.windowTitle ?? s.activeApp ?? s.kind} · ${s.width}x${s.height}`;
  const extra = [s.visibleApp ? `visibleApp=${s.visibleApp}` : "", s.displayId != null ? `display=${s.displayId}` : "", s.previewUrl ? `preview=${s.previewUrl}` : "", s.note ?? ""]
    .filter(Boolean)
    .join(" · ");
  return [head, extra, s.elementSummary].filter(Boolean).join("\n");
}

/** Build the server + tool table. Pass a registry to bypass platform wiring. */
export function buildServer(registry: DriverRegistry = new DriverRegistry()): CrossDiveMcpServer {
  const server = new McpServer({ name: "crossdive", version: CROSSDIVE_VERSION });
  const screens = new ScreenBindings();
  const toolNames: string[] = [];
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<CallToolResult>>();

  const status = async (driver: DeviceDriver, line: string): Promise<void> => {
    if (driver.kind !== "desktop" || !driver.showOverlayStatus) return;
    try {
      await driver.showOverlayStatus({ visible: true, text: line, subtext: "Esc×2 stop" });
    } catch {
      /* overlay is cosmetic */
    }
  };
  const flash = async (driver: DeviceDriver, x: number, y: number, label?: string): Promise<void> => {
    // Drivers that own a ripple already flashed inside click() — never add a second one.
    if (!MCP_FLASH || driver.kind !== "desktop" || driver.flashOverlayClick) return;
    try {
      await driver.showOverlayStatus?.({ visible: true, text: label ?? `Click ${x},${y}` });
    } catch {
      /* overlay is cosmetic */
    }
  };

  function tool<A>(name: string, description: string, shape: Record<string, z.ZodTypeAny>, body: (args: A) => Promise<CallToolResult>): void {
    toolNames.push(name);
    const run = async (raw: unknown): Promise<CallToolResult> => {
      try {
        return await body((raw ?? {}) as A);
      } catch (err) {
        const device = (raw as { device?: string })?.device;
        screens.forget(device?.trim() || (name === "phone_action" ? "android" : "desktop"));
        return fail(err instanceof Error ? err.message : String(err));
      }
    };
    handlers.set(name, run);
    server.registerTool(name, { description, inputSchema: shape }, run);
  }

  const DEVICE = z.string().optional().describe(DEVICE_HELP);

  tool("get_devices", "List desktop + Android devices CrossDive can drive.", {}, async () => {
    const devices = await registry.listDevices();
    if (devices.length === 0) return text("no devices registered — run `crossdive doctor`");
    return text(devices.map((d) => `${d.id} · ${d.os} · ${d.online ? "online" : "offline"} · ${d.width ?? "?"}x${d.height ?? "?"} · ${d.capabilities.join(",") || "-"}`).join("\n"));
  });

  tool<{ device?: string; include_image?: boolean }>(
    "get_screen_state",
    "Read numbered window controls. Only readStatus=readable verifies a window read. include_image=false by default.",
    { device: DEVICE, include_image: z.boolean().optional().describe("attach a scaled JPEG (costs tokens)") },
    async ({ device, include_image }) => {
      let deviceId = device?.trim() ?? "desktop";
      try {
        const target = await resolveDevice(registry, deviceId);
        const { driver } = target;
        deviceId = target.deviceId;
        const state = await screens.read(driver, deviceId, { includeImage: Boolean(include_image) });
        const readStatus = screenReadStatus(state);
        const out = text(`readStatus=${readStatus}\n${summary(state)}`);
        out.structuredContent = { readStatus, deviceId, displayId: state.displayId, visibleApp: state.visibleApp, windowId: (state as ScreenState & { windowId?: string }).windowId };
        if (include_image) {
          const shot = state.screenshotBase64
            ? { base64: state.screenshotBase64, mimeType: state.screenshotMime ?? "image/jpeg" }
            : await driver.takeScreenshot(deviceId, { displayId: state.displayId });
          out.content.push({ type: "image", data: shot.base64, mimeType: shot.mimeType });
        }
        return out;
      } catch (err) {
        screens.forget(deviceId);
        const error = err instanceof Error ? err.message : String(err);
        const readStatus = screenFailure(error);
        return { ...fail(`readStatus=${readStatus} · ${error}`), structuredContent: { readStatus } };
      }
    }
  );

  tool<{ device?: string }>("take_screenshot", "Capture a scaled screenshot of the device screen.", { device: DEVICE }, async ({ device }) => {
    const { driver, deviceId } = await resolveDevice(registry, device);
    const shot = await driver.takeScreenshot(deviceId);
    return {
      content: [
        { type: "text", text: `${driver.kind} · ${shot.width}x${shot.height} · ${shot.mimeType}` },
        { type: "image", data: shot.base64, mimeType: shot.mimeType },
      ],
    };
  });

  tool<{ device?: string; element_id?: number; x?: number; y?: number; button?: "left" | "right" | "middle"; double?: boolean; label?: string }>(
    "click",
    "Read this device with get_screen_state first. Click a current element id or normalized (0-1000) coordinate. Do not replay failed clicks.",
    {
      device: DEVICE,
      element_id: z.number().int().positive().optional().describe("id from get_screen_state"),
      x: z.number().min(0).max(1000).optional().describe("normalized 0-1000"),
      y: z.number().min(0).max(1000).optional().describe("normalized 0-1000"),
      button: z.enum(["left", "right", "middle"]).optional(),
      double: z.boolean().optional(),
      label: z.string().max(60).optional().describe("short intent shown in the overlay"),
    },
    async ({ device, element_id, x, y, button, double, label }) => {
      if (element_id == null && (x == null || y == null)) return fail("click needs element_id or both x and y");
      const { driver, deviceId } = await resolveDevice(registry, device);
      const el = await screens.beforeInput(driver, deviceId, element_id);
      const cx = el ? el.x : clampNorm(x!);
      const cy = el ? el.y : clampNorm(y!);
      const shown = label ?? el?.label ?? `${cx},${cy}`;
      // MacOsDriver.click / WindowsDriver.click flash the ripple and update the
      // capsule themselves — the MCP layer only fills in for legacy drivers.
      await flash(driver, cx, cy, shown);
      const res = await driver.click(deviceId, {
        elementId: element_id,
        x: element_id != null ? undefined : cx,
        y: element_id != null ? undefined : cy,
        button,
        double,
        label: shown,
      });
      return text(`${okText(res)} @(${res.coords?.x ?? cx},${res.coords?.y ?? cy})`);
    }
  );

  tool<{ device?: string; text: string; press_enter?: boolean }>(
    "type_text",
    "Type text into the focused field (CJK + emoji supported). press_enter submits.",
    { device: DEVICE, text: z.string().min(1), press_enter: z.boolean().optional() },
    async ({ device, text: body, press_enter }) => {
      const { driver, deviceId } = await resolveDevice(registry, device);
      await screens.beforeInput(driver, deviceId);
      await status(driver, `Type "${body.slice(0, 24)}"`);
      return text(okText(await driver.typeText(deviceId, body, { pressEnter: Boolean(press_enter) })));
    }
  );

  tool<{ device?: string; keys: string }>(
    "key_press",
    "Press a key or combo: enter, esc, ctrl+c, alt+tab, cmd+shift+4.",
    { device: DEVICE, keys: z.string().min(1) },
    async ({ device, keys }) => {
      const { driver, deviceId } = await resolveDevice(registry, device);
      await screens.beforeInput(driver, deviceId);
      await status(driver, `Key ${keys}`);
      return text(okText(await driver.keyPress(deviceId, keys)));
    }
  );

  tool<{ device?: string; direction: "up" | "down" | "left" | "right"; amount?: number; x?: number; y?: number }>(
    "scroll",
    "Scroll at a normalized point (default center).",
    {
      device: DEVICE,
      direction: z.enum(["up", "down", "left", "right"]),
      amount: z.number().int().min(1).max(20).optional().describe("notches, default 3"),
      x: z.number().min(0).max(1000).optional(),
      y: z.number().min(0).max(1000).optional(),
    },
    async ({ device, direction, amount, x, y }) => {
      const { driver, deviceId } = await resolveDevice(registry, device);
      await screens.beforeInput(driver, deviceId);
      await status(driver, `Scroll ${direction}`);
      return text(okText(await driver.scroll(deviceId, { direction, amount, x, y })));
    }
  );

  tool<{ action: string; params?: Record<string, unknown>; device?: string; address?: string; code?: string }>(
    "phone_action",
    "Android: bg_start|bg_stop|handoff|open_app|swipe|back|home|recents|long_press|pair|connect. pair/connect take address (ip:port); pair also takes the 6-digit code.",
    {
      action: z.string().min(1),
      params: z.record(z.string(), z.unknown()).optional(),
      device: DEVICE,
      address: z.string().min(1).optional().describe("ip:port shown on the phone's Wireless debugging screen"),
      code: z.string().min(1).optional().describe("6-digit wireless pairing code (pair only)"),
    },
    async ({ action, params, device, address: addressArg, code: codeArg }) => {
      const p = params ?? {};
      const n = (k: string) => (typeof p[k] === "number" ? (p[k] as number) : undefined);
      const s = (k: string) => (typeof p[k] === "string" ? (p[k] as string) : undefined);

      // P1-1②: wireless debugging now works for pure-MCP clients too —
      // AndroidDriver.pair()/connect() are duck-typed, the CLI is only a fallback.
      if (action === "pair" || action === "connect") {
        const androidDriver = registry.get("android");
        const duck = androidDriver as
          | (DeviceDriver & {
              pair?: (address: string, code?: string) => Promise<ActionResult>;
              connect?: (address: string) => Promise<ActionResult>;
            })
          | undefined;
        const address = (s("address") ?? addressArg ?? "").trim();
        const code = (s("code") ?? codeArg ?? "").trim();
        const cli = `crossdive phone ${action} <ip:port>${action === "pair" ? " <code>" : ""}`;
        if (!address) return fail(`${action} needs params.address (ip:port) — ${cli}`);
        if (action === "pair") {
          if (!duck?.pair) return fail(`driver has no wireless pairing support — ${cli}`);
          if (!code) return fail(`pair needs the 6-digit params.code — ${cli}`);
          return text(okText(await duck.pair(address, code)));
        }
        if (!duck?.connect) return fail(`driver has no wireless connect support — ${cli}`);
        return text(okText(await duck.connect(address)));
      }

      const { driver, deviceId } = await resolveDevice(registry, device ?? "android");

      if (driver.kind !== "android") return fail("phone_action requires Android");
      if (["bg_start", "bg_stop", "handoff", "open_app"].includes(action)) screens.forget(deviceId);
      else await screens.beforeInput(driver, deviceId);
      if (action === "bg_start") {
        if (!driver.startBackgroundDisplay) return fail("driver has no virtual display");
        const r = await driver.startBackgroundDisplay(deviceId, { width: n("width"), height: n("height"), dpi: n("dpi") });
        return text(`bg display ${r.displayId} ready · preview ${r.previewUrl}`);
      }
      if (action === "bg_stop") {
        if (!driver.stopBackgroundDisplay) return fail("driver has no virtual display");
        await driver.stopBackgroundDisplay(deviceId);
        return text("bg display stopped");
      }
      if (action === "handoff" && driver.handoff) return text(okText(await driver.handoff(deviceId)));
      if (!driver.phoneAction) return fail("driver has no phoneAction support");
      if (!["swipe", "back", "home", "recents", "open_app", "long_press"].includes(action)) return fail(`unknown phone action "${action}"`);
      if (action === "open_app" && !s("package")) return fail("open_app needs params.package");
      if (action === "swipe" && [n("x1"), n("y1"), n("x2"), n("y2")].some((v) => v == null)) return fail("swipe needs params.x1/y1/x2/y2 (0-1000)");
      const res = await driver.phoneAction(deviceId, {
        action: action as PhoneActionOptions["action"],
        packageName: s("package"),
        x1: n("x1"),
        y1: n("y1"),
        x2: n("x2"),
        y2: n("y2"),
        durationMs: n("durationMs"),
        label: s("label"),
      });
      return text(okText(res));
    }
  );

  tool<{ lang?: string; max_sec?: number; silence_ms?: number; asr_url?: string; asr_model?: string }>(
    "listen_voice",
    "Listen to one utterance and return its transcript: native on-device speech first, else WAV record + zero-model ASR.",
    {
      lang: z.string().max(16).optional().describe("BCP-47 language, e.g. zh-CN / en-US"),
      max_sec: z.number().int().min(1).max(120).optional().describe("hard cap in seconds, default 20"),
      silence_ms: z.number().int().min(200).max(10000).optional().describe("auto-stop after this much silence, default 1500"),
      asr_url: z.string().optional().describe("OpenAI-compatible /v1/audio/transcriptions base URL"),
      asr_model: z.string().optional().describe("ASR model id, e.g. whisper-1 / qwen3-asr-1.7b"),
    },
    async ({ lang, max_sec, silence_ms, asr_url, asr_model }) => {
      const driver = registry.get("desktop");
      if (!driver) return fail("listen_voice needs the desktop driver");
      const voice = driver as VoiceDriver;
      if (!voice.listenVoice && !voice.recordVoice) {
        return fail("this platform has no microphone backend — run `crossdive doctor`");
      }
      const maxSec = max_sec ?? 20;

      // Native offline recognition is zero-config and streams partials to the overlay.
      let nativeCode: string | undefined;
      if (voice.listenVoice) {
        const native = await voice.listenVoice({ lang, maxSec });
        if (native.ok) return text((native.text ?? "").trim() || "(no speech detected)");
        nativeCode = native.code ?? "unavailable";
      }
      if (!voice.recordVoice) return fail(`speech recognition unavailable (${nativeCode}) — ${ASR_HINT}`);

      const rec = await voice.recordVoice({ maxSec, silenceMs: silence_ms ?? 1500 });
      if (!rec.ok || !rec.path) {
        return fail(`record failed (${rec.code ?? "record_failed"})${rec.message ? `: ${rec.message}` : ""}`);
      }
      const asr = await loadAsr();
      if (typeof asr?.transcribe !== "function") return fail(`ASR module unavailable — ${ASR_HINT}`);
      const res = await asr.transcribe({
        wavPath: rec.path,
        language: lang,
        asrUrl: asr_url,
        asrModel: asr_model,
        native: driver,
      });
      if (!res.ok) {
        const kind = res.error?.kind ?? "unavailable";
        return fail(`transcribe failed (${kind})${res.error?.message ? `: ${res.error.message}` : ""}`);
      }
      return text((res.text ?? "").trim() || "(no speech detected)");
    }
  );

  return {
    server,
    registry,
    toolNames,
    callTool: async (name, args = {}) => handlers.get(name)?.(args) ?? fail(`unknown tool "${name}"`),
  };
}

/** Start the stdio MCP server. Resolves once connected; runs until stdin closes. */
export async function startMcpServer(opts: McpServerOptions = {}): Promise<void> {
  if (opts.stdio === false) console.error("[crossdive] only stdio transport is supported; ignoring stdio=false");
  const registry = await createDriverSet();
  const built = buildServer(registry);
  const transport = new StdioServerTransport();
  await built.server.connect(transport);
  console.error(`[crossdive] mcp ready · ${built.toolNames.length} tools · ${built.toolNames.join(",")}`);

  // `server.close()` closes the transport, whose onclose handler calls shutdown
  // again — without this guard a pipe EOF recursed until the stack blew up.
  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      await built.server.close();
    } catch {
      /* already closed */
    }
    try {
      await registry.dispose();
    } catch {
      /* best effort */
    }
  };
  // A client that closes the pipe must take the platform helpers down with it,
  // otherwise the spawned helper keeps this process (and itself) alive forever.
  transport.onclose = () => void shutdown().then(() => process.exit(0));
  // stdin end can arrive while a tool call is still running (scripted clients) —
  // give in-flight work a moment before tearing the helpers down.
  process.stdin.once("end", () => {
    setTimeout(() => void shutdown().then(() => process.exit(0)), 1500);
  });
  process.once("SIGINT", () => void shutdown().then(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().then(() => process.exit(0)));
}
