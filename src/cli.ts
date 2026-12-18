#!/usr/bin/env node
/**
 * CrossDive CLI entry — argument parsing + command routing.
 *
 * Frozen contract: CONTRACT-CLI.md. Command names, flag names and output shapes
 * are not negotiable:
 *   - default output = compact plain text (token-cheap for host models)
 *   - `--json` on every subcommand = one single-line JSON object
 *   - exit codes: 0 ok / 1 runtime failure / 2 argument error
 *   - failures print one Chinese line + one copy-pasteable fix command
 *
 * Zero extra dependencies: the parser below is hand-written and supports
 * `--flag value`, `--flag=value`, boolean flags, `-h` / `-v`, and everything
 * after `--` as positional arguments.
 */

import { execFile } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { ActionResult, ClickOptions, DeviceDriver, DeviceKind, DeviceInfo, ScreenState } from "./contracts.js";
import { stringifyCliJson, ANDROID_HELPER_BASE, CROSSDIVE_VERSION, DEFAULT_MAX_STEPS, formatElementOutline } from "./contracts.js";
import { existingHelperToken, appendTokenParam, helperAuthHeaders, hasBackgroundTarget } from "./drivers/android.js";
import { createDriverSet, type DriverRegistry } from "./drivers/registry.js";
import { formatInitReport, HOST_KEYS, resolveHome, runInit } from "./commands/init.js";
import { findAdb, formatDoctor, runDoctor } from "./commands/doctor.js";
import { runDemo } from "./commands/demo.js";
import { runPhoneNet } from "./commands/phone-net.js";
import { formatPhoneBind, phoneBindHelp, renderQr, runPhoneBind } from "./commands/phone-bind.js";
import { discoverLocalModels, hardwareProfile, pickModel } from "./runtime/local-models.js";
import { runAppsCommand } from "./commands/apps.js";
import { runPermissionsCommand } from "./commands/permissions.js";
import { runUninstallCommand } from "./commands/uninstall.js";
import { startMcpServer } from "./mcp/server.js";
import { runAgentLoop, ScreenBindings, isActionConfirmed, type RunAgentOptions, type RunResult } from "./agent/loop.js";
import { globalStop } from "./runtime/stop.js";
import { clearScreenSnapshot, readScreenSnapshot, saveScreenSnapshot } from "./runtime/snapshot-cache.js";
import { screenFailure, screenReadStatus } from "./runtime/screen-read.js";

const execFileAsync = promisify(execFile);

/* ------------------------------------------------------------------ *
 * Errors
 * ------------------------------------------------------------------ */

/** Exit code 1 — the command ran but failed at runtime. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly fix?: string,
    readonly exitCode = 1
  ) {
    super(message);
    this.name = "CliError";
  }
}

/** Exit code 2 — the command line itself is wrong. */
export class ArgError extends Error {
  constructor(
    message: string,
    readonly fix?: string
  ) {
    super(message);
    this.name = "ArgError";
  }
}

/* ------------------------------------------------------------------ *
 * Argument parser
 * ------------------------------------------------------------------ */

export interface ParseResult {
  command?: string;
  /** Positional arguments after the command. */
  args: string[];
  flags: Record<string, string | boolean>;
  help: boolean;
  version: boolean;
}

const BOOL_FLAGS = new Set([
  "json",
  "all",
  "mcp",
  "force",
  "enter",
  "double",
  "right",
  "help",
  "version",
  "verbose",
  "offline",
  "run",
  "check",
  "dry-run",
  "no-mcp",
  "vision",
  "no-qr",
  "no-fixed-port",
]);

const VALUE_FLAGS = new Set([
  "target",
  "skills-dir",
  "device",
  "x",
  "y",
  "id",
  "name",
  "open",
  "only",
  "label",
  "amount",
  "base-url",
  "model",
  "max-steps",
  "hold",
  "lang",
  "max-sec",
  "silence-ms",
  "asr-url",
  "asr-model",
  "asr-key-file",
  "wav",
  "prefer",
  "port",
  "wait",
]);

/** `--image [<path>]`: bare `--image` means "driver decides the path". */
const OPTIONAL_VALUE_FLAGS = new Set(["image"]);

export function parseArgv(argv: string[]): ParseResult {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  let help = false;
  let version = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];

    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === "-h") {
      help = true;
      continue;
    }
    if (token === "-v") {
      version = true;
      continue;
    }
    if (token === "-") {
      positionals.push(token);
      continue;
    }

    if (token.startsWith("--")) {
      const body = token.slice(2);
      if (!body) throw new ArgError("参数错误：`--` 后应直接跟位置参数", "crossdive --help");
      const eq = body.indexOf("=");
      const name = (eq >= 0 ? body.slice(0, eq) : body).toLowerCase();
      const inline = eq >= 0 ? body.slice(eq + 1) : undefined;

      if (name === "help") {
        help = true;
        continue;
      }
      if (name === "version") {
        version = true;
        continue;
      }
      const known =
        BOOL_FLAGS.has(name) || VALUE_FLAGS.has(name) || OPTIONAL_VALUE_FLAGS.has(name);
      if (!known) throw new ArgError(`参数错误：未知参数 --${name}`, "crossdive --help");

      if (inline !== undefined) {
        if (BOOL_FLAGS.has(name) && inline !== "true" && inline !== "false") {
          throw new ArgError(`参数错误：--${name} 是开关，不接受值 "${inline}"`, `crossdive --${name}`);
        }
        flags[name] = inline;
        continue;
      }
      if (BOOL_FLAGS.has(name)) {
        flags[name] = true;
        continue;
      }
      if (OPTIONAL_VALUE_FLAGS.has(name)) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[name] = next;
          i++;
        } else {
          flags[name] = true;
        }
        continue;
      }
      // required value
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new ArgError(
          `参数错误：--${name} 缺少值`,
          `crossdive ${positionals[0] ?? "<命令>"} --${name} <值>`
        );
      }
      flags[name] = next;
      i++;
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      throw new ArgError(`参数错误：未知参数 ${token}`, "crossdive --help");
    }
    positionals.push(token);
  }

  const command = positionals[0];
  return {
    command,
    args: positionals.slice(1),
    flags,
    help,
    version,
  };
}

export function flagStr(p: ParseResult, name: string): string | undefined {
  const value = p.flags[name];
  return typeof value === "string" ? value : undefined;
}

export function flagBool(p: ParseResult, name: string): boolean {
  const value = p.flags[name];
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value !== "false";
  return false;
}

function intFlag(raw: string, flag: string, min?: number, max?: number): number {
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    throw new ArgError(`参数错误：${flag} 需要整数，收到 "${raw}"`, `crossdive --help`);
  }
  if (min !== undefined && n < min) {
    throw new ArgError(`参数错误：${flag} 需 ≥ ${min}，收到 ${n}`, `crossdive --help`);
  }
  if (max !== undefined && n > max) {
    throw new ArgError(`参数错误：${flag} 需 ≤ ${max}，收到 ${n}`, `crossdive --help`);
  }
  return n;
}

function normFlag(raw: string, flag: string): number {
  return intFlag(raw, flag, 0, 1000);
}

/* ------------------------------------------------------------------ *
 * Output helpers
 * ------------------------------------------------------------------ */

function out(line = ""): void {
  process.stdout.write(line + "\n");
}

function emitJson(value: unknown): void {
  process.stdout.write(stringifyCliJson(value) + "\n");
}

function reportError(json: boolean, message: string, fix?: string): void {
  if (json) {
    emitJson(fix ? { ok: false, error: message, fix } : { ok: false, error: message });
    return;
  }
  process.stderr.write(`✕ ${message}\n`);
  if (fix) {
    process.stderr.write(`→ ${fix}\n`);
  }
}

/* ------------------------------------------------------------------ *
 * Device routing
 * ------------------------------------------------------------------ */

interface Session {
  registry: DriverRegistry;
  driver: DeviceDriver;
  deviceId: string;
  kind: DeviceKind;
}

function deviceSpec(p: ParseResult): string | undefined {
  const raw = flagStr(p, "device");
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value) {
    throw new ArgError(
      "参数错误：--device 缺少值（desktop | android | android:<serial>）",
      "crossdive screen --device desktop"
    );
  }
  if (value === "desktop" || value === "android" || (/^android:\S+$/.test(value) && value !== "android:none")) return value;
  throw new ArgError(
    `参数错误：--device 取值无效 "${value}"（只接受 desktop | android | android:<serial>）`,
    "crossdive screen --device desktop"
  );
}

/** Kind implied by a `--device` spec (`android…` → android, everything else desktop). */
function specKind(spec?: string): DeviceKind {
  return (spec ?? "").trim().toLowerCase().startsWith("android") ? "android" : "desktop";
}

async function openSession(spec?: string): Promise<Session> {
  const raw = (spec ?? "").trim();
  const kind: DeviceKind = raw.startsWith("android") ? "android" : "desktop";
  const registry = voiceHooks.createRegistry ? await voiceHooks.createRegistry() : await createDriverSet();
  const driver = registry.resolve(kind === "android" ? "android" : "desktop");
  if (!driver || driver.kind !== kind) {
    await registry.dispose().catch(() => {});
    throw new CliError(
      kind === "android"
        ? "没有可用的 Android 驱动，该命令暂不可用"
        : `当前平台（${process.env.CROSSDIVE_PLATFORM ?? process.platform}）没有可用的桌面驱动，该命令暂不可用`,
      "crossdive doctor"
    );
  }

  let deviceId = raw;
  if (kind === "android") {
    if (!raw.includes(":")) {
      const devices = await driver.listDevices().catch(() => [] as DeviceInfo[]);
      const online = devices.filter(d => d.kind === "android" && d.online && d.id !== "android:none");
      if (online.length > 1) {
        await registry.dispose().catch(() => {});
        throw new CliError("有多台在线手机，请用 --device android:<serial> 指定目标。", "crossdive devices --json");
      }
      const target = online[0];
      if (!target) {
        await registry.dispose().catch(() => {});
        throw new CliError(
          "没有在线的 Android 设备（adb 未发现可用设备）",
          "crossdive phone connect 192.168.1.10:5555"
        );
      }
      deviceId = target.id;
    }
  } else {
    // Device enumeration would start the helper before the actual read.
    deviceId = driver.deviceId ?? driver.kind;
  }

  return { registry, driver, deviceId, kind };
}

async function prepareInput({ kind, deviceId, driver }: Session, elementId?: number) {
  const state = readScreenSnapshot(kind, deviceId);
  const fix = `crossdive screen --device ${kind === "desktop" ? "desktop" : deviceId} --json`;
  if (!state) throw new CliError("目标设备没有有效的读屏快照，可能已过期。请重新读屏。", fix);
  if (elementId !== undefined && !state.elements.length) throw new CliError("上次读屏的控件树为空，无法按编号点击。", fix);
  if (elementId !== undefined && !state.elements.some(el => el.id === elementId)) {
    throw new CliError(`上次 screen 快照里找不到元素 #${elementId}`, fix);
  }
  const bindings = new ScreenBindings();
  bindings.restore(state, state.savedAt);
  try {
    return await bindings.beforeInput(driver, deviceId, elementId);
  } catch (error) {
    clearScreenSnapshot(kind, deviceId);
    throw new CliError(`未执行输入，请重新核对目标。${error instanceof Error ? error.message : String(error)}`, fix);
  }
}

function reportAction(result: ActionResult, json: boolean): number {
  const confirmed = isActionConfirmed(result);
  if (!confirmed && result.ok) result = { ...result, ok: false, message: `${result.message} 效果未确认，请读屏核对，不要重复操作。` };
  if (json) emitJson(result);
  else printAction(result);
  return confirmed ? 0 : 1;
}

function printAction(result: ActionResult): void {
  out(`${result.ok ? "✓" : "✕"} ${result.action} · ${result.deviceId} · ${result.message}`);
  if (result.coords) out(`  坐标 (${result.coords.x},${result.coords.y}) → px (${result.coords.px},${result.coords.py})`);
}

/* ------------------------------------------------------------------ *
 * Commands
 * ------------------------------------------------------------------ */

async function cmdInit(p: ParseResult, json: boolean): Promise<number> {
  positionalNone(p, "init", "crossdive init --target codex");
  const targetRaw = flagStr(p, "target");
  const targets = targetRaw?.split(",").map((t) => t.trim());
  if (targets?.includes("")) {
    throw new ArgError("参数错误：--target 不能为空", "crossdive init --target codex");
  }
  const result = runInit({
    targets,
    all: flagBool(p, "all"),
    mcp: flagBool(p, "mcp"),
    noMcp: flagBool(p, "no-mcp"),
    force: flagBool(p, "force"),
  });
  if (result.invalidTargets.length > 0) {
    throw new ArgError(
      `参数错误：--target 取值无效 ${result.invalidTargets.join(",")}（可用: ${HOST_KEYS.join(",")}）`,
      `crossdive init --target ${HOST_KEYS.join(",")}`
    );
  }
  if (json) emitJson(result);
  else out(formatInitReport(result));
  return result.ok ? 0 : 1;
}

async function cmdDoctor(p: ParseResult, json: boolean): Promise<number> {
  const target = flagStr(p, "target")?.trim();
  if (target === "") throw new ArgError("参数错误：--target 不能为空");
  const report = await runDoctor({ offline: flagBool(p, "offline"), home: resolveHome(), target });
  if (json) emitJson(report);
  else out(formatDoctor(report));
  // 0 = all good, 2 = a required permission is missing, 1 = anything else.
  return typeof (report as { exitCode?: number }).exitCode === "number"
    ? (report as { exitCode: number }).exitCode
    : report.ok
      ? 0
      : 1;
}

async function cmdDemo(p: ParseResult, json: boolean): Promise<number> {
  const result = await runDemo({
    home: resolveHome(),
    log: json ? () => {} : undefined,
  });
  if (json) emitJson(result);
  return 0;
}

/* ---------------- onboarding: apps / permissions / uninstall ---------------- */

/** At most one positional; anything more is an argument error (exit 2). */
function positionalAtMostOne(p: ParseResult, command: string, example: string): string | undefined {
  if (p.args.length > 1) {
    throw new ArgError(
      `参数错误：${command} 最多接受 1 个位置参数，收到 ${p.args.length} 个（${p.args.join(" ")}）`,
      example
    );
  }
  return p.args[0];
}

function positionalNone(p: ParseResult, command: string, example: string): void {
  if (p.args.length > 0) {
    throw new ArgError(
      `参数错误：${command} 不接受位置参数，收到 ${p.args.join(" ")}`,
      example
    );
  }
}

async function cmdApps(p: ParseResult, json: boolean): Promise<number> {
  const name = positionalAtMostOne(p, "apps", "crossdive apps wechat") ?? flagStr(p, "name");
  try {
    return await runAppsCommand({ json, name });
  } catch (err) {
    throw new CliError(
      `读取 App 手册失败：${err instanceof Error ? err.message : String(err)}`,
      "crossdive apps"
    );
  }
}

async function cmdPermissions(p: ParseResult, json: boolean): Promise<number> {
  positionalNone(p, "permissions", "crossdive permissions --check");
  const open = flagStr(p, "open");
  if (open !== undefined && !open.trim()) {
    throw new ArgError(
      "参数错误：--open 缺少权限 id（如 accessibility）",
      "crossdive permissions --open accessibility"
    );
  }
  try {
    return await runPermissionsCommand({
      json, open: open?.trim(), only: flagStr(p, "only")?.trim(), check: flagBool(p, "check"),
    });
  } catch (err) {
    throw new CliError(
      `权限引导暂不可用：${err instanceof Error ? err.message : String(err)}`,
      "crossdive doctor"
    );
  }
}

async function cmdUninstall(p: ParseResult, json: boolean): Promise<number> {
  positionalNone(p, "uninstall", "crossdive uninstall --dry-run");
  try {
    return await runUninstallCommand({ json, dryRun: flagBool(p, "dry-run") });
  } catch (err) {
    throw new CliError(
      `卸载暂不可用：${err instanceof Error ? err.message : String(err)}`,
      "crossdive uninstall --dry-run"
    );
  }
}

async function cmdDevices(p: ParseResult, json: boolean): Promise<number> {
  const registry = await createDriverSet();
  try {
    if (!registry.get("desktop") && !registry.get("android")) {
      throw new CliError(
        `当前平台（${process.env.CROSSDIVE_PLATFORM ?? process.platform}）没有可用的桌面驱动，暂无设备可列`,
        "crossdive doctor"
      );
    }
    const devices = await registry.listDevices();
    const anyOnline = devices.some((d) => d.online);
    if (json) {
      emitJson({ ok: anyOnline, devices });
    } else {
      out(`devices: ${devices.length}`);
      for (const d of devices) {
        const size = d.width && d.height ? ` · ${d.width}x${d.height}` : "";
        const caps = d.capabilities.length > 0 ? ` · ${d.capabilities.join(",")}` : "";
        out(`${d.id} · ${d.kind} · ${d.os} · ${d.online ? "online" : "offline"} · ${d.name}${size}${caps}`);
      }
      if (!anyOnline) {
        out("→ 没有在线设备：先给 macOS 授权（辅助功能/录屏），或 crossdive phone connect <ip:port>。");
      }
    }
    return anyOnline ? 0 : 1;
  } finally {
    await registry.dispose().catch(() => {});
  }
}

/** Bare `--image`: a fresh temp JPEG the caller can open straight away. */
export function bareImagePath(): string {
  return path.join(os.tmpdir(), `crossdive-screen-${Date.now()}.jpg`);
}

/**
 * Materialize the inline JPEG of a screen state on disk and record it in
 * `state.screenshotPath` so both the text output and `--json` report it.
 */
export function writeBareImage(state: ScreenState): string | undefined {
  if (!state.screenshotBase64) return undefined;
  const file = bareImagePath();
  writeFileSync(file, Buffer.from(state.screenshotBase64, "base64"));
  state.screenshotPath = file;
  return file;
}

async function cmdScreen(p: ParseResult, json: boolean): Promise<number> {
  const spec = deviceSpec(p);
  const wantImage = Object.prototype.hasOwnProperty.call(p.flags, "image");
  const imageTarget = flagStr(p, "image");
  let session: Session | undefined;
  try {
    session = await openSession(spec);
    clearScreenSnapshot(session.kind, session.deviceId);
    const state: ScreenState = await session.driver.getScreenState(session.deviceId, {
      includeImage: wantImage,
    });
    if (state.deviceId !== session.deviceId || state.kind !== session.kind) {
      throw new CliError("读屏结果与目标设备不一致，已丢弃。", "crossdive devices --json");
    }
    const readStatus = screenReadStatus(state);
    const blocked = readStatus === "permission-denied" || readStatus === "unavailable";

    if (wantImage && imageTarget && imageTarget !== "-" && state.screenshotBase64) {
      writeFileSync(imageTarget, Buffer.from(state.screenshotBase64, "base64"));
      state.screenshotPath = imageTarget;
    }

    // P1-4: bare `--image` (no path) still has to land somewhere on disk.
    if (wantImage && imageTarget === undefined && state.screenshotBase64) {
      try {
        writeBareImage(state);
      } catch {
        /* 落盘失败不影响控件树输出 */
      }
    }

    if (!blocked) saveScreenSnapshot(session.kind, session.deviceId, state);

    if (json) {
      const payload: ScreenState = { ...state };
      if (!(wantImage && imageTarget === "-")) delete payload.screenshotBase64;
      emitJson({ ...payload, readStatus });
      return blocked ? 1 : 0;
    }

    out(
      `${state.deviceId} · ${state.windowTitle ?? state.activeApp ?? "-"} · ${state.width}x${state.height}`
    );
    if (state.visibleApp) out(`visibleApp: ${state.visibleApp}`);
    const summary = state.elementSummary?.trim();
    out(summary && summary.length > 0 ? summary : formatElementOutline(state.elements));
    if (state.screenshotPath) out(`screenshot: ${state.screenshotPath}`);
    if (state.previewUrl) out(`preview: ${state.previewUrl}`);
    if (state.note) out(`note: ${state.note}`);
    if (wantImage && imageTarget === "-" && state.screenshotBase64) {
      out(state.screenshotBase64);
    } else if (wantImage && !state.screenshotBase64 && !state.screenshotPath) {
      out("note: 本次未返回截图数据（驱动可能未实现 includeImage）");
    }
    return blocked ? 1 : 0;
  } catch (err) {
    if (!json) throw err;
    const error = err instanceof Error ? err.message : String(err);
    const readStatus = screenFailure(error);
    const fix = (err instanceof CliError ? err.fix : undefined) ??
      (readStatus === "permission-denied" && specKind(spec) !== "android"
        ? "crossdive permissions --check --only accessibility --json"
        : specKind(spec) === "desktop"
          ? "crossdive doctor"
          : "crossdive devices --json");
    emitJson({ ok: false, readStatus, error, fix });
    return 1;
  } finally {
    await session?.registry.dispose().catch(() => {});
  }
}

async function cmdClick(p: ParseResult, json: boolean): Promise<number> {
  const spec = deviceSpec(p);
  const opts: ClickOptions = {};
  const idRaw = flagStr(p, "id");
  const xRaw = flagStr(p, "x");
  const yRaw = flagStr(p, "y");

  const elementId = idRaw === undefined ? undefined : intFlag(idRaw, "--id", 0);
  if ((xRaw === undefined) !== (yRaw === undefined)) {
    throw new ArgError("参数错误：--x 与 --y 必须同时给出", "crossdive click --x 500 --y 500");
  }
  if (xRaw !== undefined && yRaw !== undefined) {
    opts.x = normFlag(xRaw, "--x");
    opts.y = normFlag(yRaw, "--y");
  }
  if (elementId === undefined && (opts.x === undefined || opts.y === undefined)) {
    throw new ArgError(
      "参数错误：需要 --id，或成对的 --x/--y（归一化 0-1000）",
      "crossdive click --x 500 --y 500"
    );
  }
  if (flagBool(p, "double")) opts.double = true;
  if (flagBool(p, "right")) opts.button = "right";
  const label = flagStr(p, "label");
  if (label) opts.label = label;

  if (elementId !== undefined && xRaw !== undefined) throw new ArgError("--id 与 --x/--y 不能同时使用");

  const session = await openSession(spec);
  try {
    const hit = await prepareInput(session, elementId);
    if (hit) {
      opts.elementId = elementId;
      if (!opts.label && hit.label) opts.label = hit.label;
    }
    const result = await session.driver.click(session.deviceId, opts);
    const exitCode = reportAction(result, json);
    // P0-2: a one-shot CLI process exits instantly; wait long enough for the
    // 0.42s click-through ripple to be visible (`--hold 0` skips the wait).
    if (session.kind === "desktop" && exitCode === 0) {
      await holdOverlay(flagStr(p, "hold"), 0.55);
    }
    return exitCode;
  } finally {
    await session.registry.dispose().catch(() => {});
  }
}

async function cmdType(p: ParseResult, json: boolean): Promise<number> {
  const spec = deviceSpec(p);
  const text = p.args.join(" ");
  if (!text) {
    throw new ArgError('参数错误：需要输入文本', 'crossdive type "hello 世界"');
  }
  const session = await openSession(spec);
  try {
    await prepareInput(session);
    const result = await session.driver.typeText(session.deviceId, text, {
      pressEnter: flagBool(p, "enter"),
    });
    return reportAction(result, json);
  } finally {
    await session.registry.dispose().catch(() => {});
  }
}

async function cmdKey(p: ParseResult, json: boolean): Promise<number> {
  const spec = deviceSpec(p);
  const keys = p.args.join(" ").trim();
  if (!keys) {
    throw new ArgError("参数错误：需要按键组合，如 ctrl+c / alt+tab / enter", "crossdive key ctrl+c");
  }
  const session = await openSession(spec);
  try {
    await prepareInput(session);
    return reportAction(await session.driver.keyPress(session.deviceId, keys), json);
  } finally {
    await session.registry.dispose().catch(() => {});
  }
}

const SCROLL_DIRECTIONS = new Set(["up", "down", "left", "right"]);

async function cmdScroll(p: ParseResult, json: boolean): Promise<number> {
  const spec = deviceSpec(p);
  const direction = (p.args[0] ?? "").toLowerCase();
  if (!SCROLL_DIRECTIONS.has(direction)) {
    throw new ArgError(
      `参数错误：方向需为 up|down|left|right，收到 "${p.args[0] ?? ""}"`,
      "crossdive scroll down --amount 3"
    );
  }
  const amountRaw = flagStr(p, "amount");
  const xRaw = flagStr(p, "x");
  const yRaw = flagStr(p, "y");
  const scrollOpts = {
    direction: direction as "up" | "down" | "left" | "right",
    amount: amountRaw === undefined ? undefined : intFlag(amountRaw, "--amount", 1, 50),
    x: xRaw === undefined ? undefined : normFlag(xRaw, "--x"),
    y: yRaw === undefined ? undefined : normFlag(yRaw, "--y"),
  };
  const session = await openSession(spec);
  try {
    await prepareInput(session);
    return reportAction(await session.driver.scroll(session.deviceId, scrollOpts), json);
  } finally {
    await session.registry.dispose().catch(() => {});
  }
}

/** Keep the overlay on screen for a moment: a one-shot CLI process would otherwise
 *  exit before anyone sees the pill / ripple. `--hold 0` disables the wait. */
async function holdOverlay(raw: string | undefined, fallbackSeconds: number): Promise<void> {
  const seconds = raw === undefined ? fallbackSeconds : Number(raw);
  const ms = Number.isFinite(seconds) ? Math.max(0, seconds) * 1000 : fallbackSeconds * 1000;
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
}

async function cmdOverlay(p: ParseResult, json: boolean): Promise<number> {
  const action = (p.args[0] ?? "").toLowerCase();
  if (!["status", "flash", "hide"].includes(action)) {
    throw new ArgError(
      `参数错误：overlay 需要 status|flash|hide，收到 "${p.args[0] ?? ""}"`,
      "crossdive overlay status"
    );
  }
  const registry = await createDriverSet();
  const driver = registry.get("desktop") ?? registry.resolve("desktop");
  try {
    if (!driver || driver.kind !== "desktop") {
      throw new CliError(
        `当前平台（${process.env.CROSSDIVE_PLATFORM ?? process.platform}）没有可用的桌面驱动，Overlay 暂不可用`,
        "crossdive doctor"
      );
    }
    if (action === "status" && !driver.showOverlayStatus) {
      throw new CliError("该桌面驱动未实现 showOverlayStatus", "crossdive doctor");
    }
    if (action === "flash" && !driver.flashOverlayClick) {
      throw new CliError("该桌面驱动未实现 flashOverlayClick", "crossdive doctor");
    }
    if (action === "hide" && !driver.hideOverlay) {
      throw new CliError("该桌面驱动未实现 hideOverlay", "crossdive doctor");
    }
    if (action === "status") {
      const text = p.args[1] ?? "CrossDive · 就绪";
      await driver.showOverlayStatus?.({ visible: true, text, subtext: "Esc×2 急停" });
      if (json) emitJson({ ok: true, action: "overlay_status", text });
      else out(`✓ overlay status · ${text}（Esc×2 急停）`);
      await holdOverlay(flagStr(p, "hold"), 2.5);
      return 0;
    }
    if (action === "flash") {
      const xRaw = flagStr(p, "x");
      const yRaw = flagStr(p, "y");
      const x = xRaw === undefined ? 500 : normFlag(xRaw, "--x");
      const y = yRaw === undefined ? 500 : normFlag(yRaw, "--y");
      const label = flagStr(p, "label") ?? "CrossDive";
      await driver.flashOverlayClick?.(x, y, label);
      if (json) emitJson({ ok: true, action: "overlay_flash", x, y, label });
      else out(`✓ overlay flash @(${x},${y}) · ${label}`);
      await holdOverlay(flagStr(p, "hold"), 0.8);
      return 0;
    }
    await driver.hideOverlay?.();
    if (json) emitJson({ ok: true, action: "overlay_hide" });
    else out("✓ overlay hide · 已收起");
    return 0;
  } finally {
    await registry.dispose().catch(() => {});
  }
}

/* ---------------- phone ---------------- */

function adbPathOrThrow(): string {
  const loc = findAdb();
  if (loc.path) return loc.path;
  throw new CliError(
    "未找到 adb（ADB_PATH / PATH / 默认安装路径都未命中）",
    process.platform === "darwin"
      ? 'export PATH="$HOME/Library/Android/sdk/platform-tools:$PATH"'
      : process.platform === "win32"
        ? 'setx PATH "%LOCALAPPDATA%\\Android\\Sdk\\platform-tools;%PATH%"'
        : 'export PATH="$HOME/Android/Sdk/platform-tools:$PATH"'
  );
}

async function runAdb(args: string[], label: string): Promise<string> {
  const adb = adbPathOrThrow();
  try {
    const { stdout, stderr } = await execFileAsync(adb, args, {
      timeout: 30000,
      maxBuffer: 1 << 20,
    });
    const text = `${stdout}\n${stderr}`.trim();
    return text;
  } catch (err) {
    const detail = err as { stderr?: string; stdout?: string; message?: string };
    const raw = (detail.stderr || detail.stdout || detail.message || "").trim();
    const lastLine = raw.split(/\r?\n/).filter(Boolean).pop() ?? "adb 执行失败";
    throw new CliError(`${label}失败：${lastLine}`, `${adb} devices -l`);
  }
}

async function requireAndroidSession(p: ParseResult): Promise<Session> {
  const spec = deviceSpec(p) ?? "android";
  if (spec === "desktop") throw new ArgError("手机命令只能选用 android 或 android:<serial>");
  return openSession(spec);
}

/** `adb connect/pair` exits 0 even on "failed to connect" — scan the text. */
function assertAdbResultOk(text: string, label: string, fix: string): void {
  if (/failed to (connect|pair)|cannot connect|unable to connect|error:/i.test(text)) {
    const lastLine = text.split(/\r?\n/).filter(Boolean).pop() ?? "adb 返回失败";
    throw new CliError(`${label}失败：${lastLine}`, fix);
  }
}

async function cmdPhone(p: ParseResult, json: boolean): Promise<number> {
  const sub = (p.args[0] ?? "").toLowerCase();
  const rest = p.args.slice(1);

  if (sub === "pair") {
    const [target, code] = rest;
    if (!target || !code) {
      throw new ArgError(
        "参数错误：phone pair 需要 <ip:port> 和 <code>",
        "crossdive phone pair 192.168.1.10:37521 123456"
      );
    }
    const text = await runAdb(["pair", target, code], "无线调试配对");
    assertAdbResultOk(text, "无线调试配对", `crossdive phone pair ${target} <code>`);
    if (json) emitJson({ ok: true, action: "phone_pair", target, output: text });
    else out(`✓ phone pair · ${target} · ${text.split(/\r?\n/).pop() ?? "ok"}`);
    return 0;
  }

  if (sub === "connect") {
    const target = rest[0];
    if (!target) {
      throw new ArgError(
        "参数错误：phone connect 需要 <ip:port>",
        "crossdive phone connect 192.168.1.10:5555"
      );
    }
    const text = await runAdb(["connect", target], "无线调试连接");
    assertAdbResultOk(text, "无线调试连接", `crossdive phone connect ${target}`);
    if (json) emitJson({ ok: true, action: "phone_connect", target, output: text });
    else out(`✓ phone connect · ${target} · ${text.split(/\r?\n/).pop() ?? "ok"}`);
    return 0;
  }

  if (sub === "bind") {
    const result = await runPhoneBind({
      port: flagStr(p, "port"),
      fixedPort: !flagBool(p, "no-fixed-port"),
      waitSec: flagStr(p, "wait") ? intFlag(flagStr(p, "wait")!, "--wait", 0, 600) : 1,
      noQr: flagBool(p, "no-qr"),
      json,
    });
    if (json) {
      emitJson(result);
    } else {
      out(formatPhoneBind(result));
      if (result.qr && !flagBool(p, "no-qr")) {
        const rendered = await renderQr(result.qr);
        if (rendered) out(rendered);
      }
    }
    return result.ok ? 0 : 1;
  }

  if (sub === "net") {
    const result = await runPhoneNet();
    if (json) emitJson(result.report);
    else out(result.text);
    return result.report.ok ? 0 : 1;
  }

  if (sub === "bg") {
    const action = (rest[0] ?? "").toLowerCase();
    if (!["start", "stop", "handoff", "status"].includes(action)) {
      throw new ArgError(
        `参数错误：phone bg 需要 start|stop|handoff|status，收到 "${rest[0] ?? ""}"`,
        "crossdive phone bg status"
      );
    }
    const session = await requireAndroidSession(p);
    try {
      const driver = session.driver;
      if (action === "status") {
        const serial = session.deviceId.slice("android:".length);
        const health = await fetchHealth(serial);
        if (json) emitJson({ ...health, deviceId: session.deviceId });
        else if (!health.ok) process.stderr.write(`✕ ${health.error}\n`);
        else if (!health.running) out("当前设备未启动后台屏");
        else out(`helper 在线 · v${health.json?.version} · display ${health.json?.displayId}\npreviewUrl: ${health.previewUrl}`);
        return health.ok ? 0 : 1;
      }
      clearScreenSnapshot(session.kind, session.deviceId);
      if (action === "start") {
        if (!driver.startBackgroundDisplay) {
          throw new CliError("Android 驱动未实现 startBackgroundDisplay", "crossdive doctor");
        }
        const res = await driver.startBackgroundDisplay(session.deviceId);
        if (json) emitJson({ ok: true, ...res });
        else {
          out(`previewUrl: ${res.previewUrl}`);
          out(`displayId: ${res.displayId}`);
        }
        return 0;
      }
      if (action === "stop") {
        if (!driver.stopBackgroundDisplay) {
          throw new CliError("Android 驱动未实现 stopBackgroundDisplay", "crossdive doctor");
        }
        await driver.stopBackgroundDisplay(session.deviceId);
        if (json) emitJson({ ok: true, action: "bg_stop" });
        else out("✓ phone bg stop · 虚拟屏已停止");
        return 0;
      }
      if (!driver.handoff) {
        throw new CliError("Android 驱动未实现 handoff", "crossdive doctor");
      }
      const res = await driver.handoff(session.deviceId);
      if (json) emitJson(res);
      else printAction(res);
      return res.ok ? 0 : 1;
    } finally {
      await session.registry.dispose().catch(() => {});
    }
  }

  if (sub === "app") {
    const pkg = rest[0];
    if (!pkg) {
      throw new ArgError("参数错误：phone app 需要 <package>", "crossdive phone app com.android.settings");
    }
    return phoneActionCall(p, { action: "open_app", packageName: pkg }, json, "phone app");
  }

  if (sub === "swipe") {
    const nums = rest.slice(0, 4).map((v, i) => normFlag(v, `swipe 参数 ${i + 1}`));
    if (rest.length !== 4) {
      throw new ArgError(
        "参数错误：phone swipe 需要 <x1> <y1> <x2> <y2>（归一化 0-1000）",
        "crossdive phone swipe 500 700 500 300"
      );
    }
    return phoneActionCall(p,
      { action: "swipe", x1: nums[0], y1: nums[1], x2: nums[2], y2: nums[3] },
      json,
      "phone swipe"
    );
  }

  if (sub === "back" || sub === "home") {
    return phoneActionCall(p, { action: sub }, json, `phone ${sub}`);
  }

  throw new ArgError(
    `参数错误：未知 phone 子命令 "${sub || ""}"（pair|connect|bg|app|swipe|back|home）`,
    "crossdive phone bg status"
  );
}

async function phoneActionCall(
  p: ParseResult,
  payload: Parameters<NonNullable<DeviceDriver["phoneAction"]>>[1],
  json: boolean,
  label: string
): Promise<number> {
  const session = await requireAndroidSession(p);
  try {
    const driver = session.driver;
    if (!driver.phoneAction) {
      throw new CliError("当前 Android 驱动不支持该 phone 动作", "crossdive doctor");
    }
    if (payload.action === "open_app") clearScreenSnapshot(session.kind, session.deviceId);
    else await prepareInput(session);
    return reportAction(await driver.phoneAction(session.deviceId, payload), json);
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(`${label} 执行失败：${err instanceof Error ? err.message : String(err)}`, "crossdive doctor");
  } finally {
    await session.registry.dispose().catch(() => {});
  }
}

async function fetchHealth(serial: string, timeoutMs = 2000) {
  const token = existingHelperToken(serial);
  const stopped = { ok: true, running: false } as const;
  const lost = { ok: false, running: false, error: "已记录的后台屏失联，请核对目标设备和 ADB 转发。" } as const;
  const expected = hasBackgroundTarget(serial);
  if (!token) return expected ? lost : stopped;
  try {
    const res = await fetch(`${ANDROID_HELPER_BASE}/health`, {
      signal: AbortSignal.timeout(timeoutMs), headers: helperAuthHeaders(token), redirect: "error",
    });
    if (!res.ok) throw new Error(`后台屏状态查询失败 HTTP ${res.status}`);
    const data = await res.json() as { ok?: boolean; displayId: number; version: string };
    if (data?.ok !== true || !Number.isInteger(data.displayId) || typeof data.version !== "string") {
      throw new Error("后台屏状态响应无效");
    }
    if (data.displayId <= 0) return expected ? lost : stopped;
    return { ok: true, running: true, json: data, previewUrl: appendTokenParam(`${ANDROID_HELPER_BASE}/stream`, token) } as const;
  } catch (err) {
    if ((err as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED") return expected ? lost : stopped;
    return { ok: false, running: false, error: err instanceof Error ? err.message : String(err) } as const;
  }
}

/* ---------------- voice ---------------- */

/**
 * Voice surface: V1/V2 add `recordVoice` / `listenVoice` to the desktop
 * drivers as OPTIONAL methods. They are deliberately NOT in contracts.ts, so
 * every call site has to duck-type them (CLI, MCP server, doctor).
 */
export interface VoiceRecordOptions {
  outPath?: string;
  maxSec?: number;
  silenceMs?: number;
}

export interface VoiceRecordResult {
  ok: boolean;
  path?: string;
  durationMs?: number;
  reason?: string;
  code?: string;
  message?: string;
}

export interface VoiceListenOptions {
  lang?: string;
  maxSec?: number;
  onPartial?: (t: string) => void;
}

export interface VoiceListenResult {
  ok: boolean;
  text?: string;
  onDevice?: boolean;
  code?: string;
  message?: string;
}

export interface VoiceDriver extends DeviceDriver {
  recordVoice?(opts?: VoiceRecordOptions): Promise<VoiceRecordResult>;
  listenVoice?(opts?: VoiceListenOptions): Promise<VoiceListenResult>;
}

export interface AsrTranscribeOptions {
  wavPath: string;
  language?: string;
  asrUrl?: string;
  asrModel?: string;
  asrKeyFile?: string;
  native?: unknown;
}

export interface AsrTranscribeResult {
  ok: boolean;
  text: string;
  backend: string;
  source?: string;
  error?: { kind: string; message: string };
}

interface AsrModule {
  transcribe?: (opts: AsrTranscribeOptions) => Promise<AsrTranscribeResult>;
  probeAsr?: (opts?: {
    asrUrl?: string;
    asrKeyFile?: string;
    native?: unknown;
  }) => Promise<{ available: boolean; backend?: string; source?: string; detail?: string }>;
}

/**
 * ASR client. Imported statically: `./runtime/asr.js` resolves to the `.ts` under
 * tsx and to the compiled `.js` in `dist/`, so a plain import is both correct and
 * what `npm test` exercises. (A URL-based dynamic import silently resolved to
 * nothing under tsx, which made `crossdive voice` report the module as missing.)
 */
import * as asrModule from "./runtime/asr.js";

export async function loadAsrModule(): Promise<AsrModule | undefined> {
  return typeof asrModule.transcribe === "function" ? (asrModule as AsrModule) : undefined;
}

/** Test-only seam: replaces the platform registry, the ASR client and the loop. */
export interface VoiceTestHooks {
  driver?: DeviceDriver;
  createRegistry?: () => Promise<DriverRegistry>;
  transcribe?: (opts: AsrTranscribeOptions) => Promise<AsrTranscribeResult>;
  runAgent?: (opts: RunAgentOptions) => Promise<RunResult>;
}

let voiceHooks: VoiceTestHooks = {};

/** Internal injection point for `tests/voice-cli.test.ts` — never used at runtime. */
export function setVoiceTestHooks(hooks: VoiceTestHooks | null): void {
  voiceHooks = hooks ?? {};
}

/** Thrown when `globalStop` (Esc×2) fires mid recording / transcription. */
class VoiceAbort extends Error {
  constructor() {
    super("voice aborted");
    this.name = "VoiceAbort";
  }
}

interface AbortGate {
  guard<T>(p: Promise<T>): Promise<T>;
  abortReason(): string | undefined;
  dispose(): void;
}

function armAbortGate(): AbortGate {
  let reject: ((err: unknown) => void) | undefined;
  let reason: string | undefined;
  const gate = new Promise<never>((_, rej) => {
    reject = rej;
  });
  gate.catch(() => {
    /* the race below surfaces the abort — this just silences the unused branch */
  });
  const off = globalStop.onAbort((why) => {
    reason = why;
    reject?.(new VoiceAbort());
  });
  return {
    guard<T>(p: Promise<T>): Promise<T> {
      return Promise.race([p, gate]) as Promise<T>;
    },
    abortReason: () => reason ?? (globalStop.isAborted ? globalStop.abortReason : undefined),
    dispose: off,
  };
}

const ASR_FIX =
  "export CROSSDIVE_ASR_URL=http://127.0.0.1:8000/v1  # 任意 OpenAI 兼容 /v1/audio/transcriptions 网关；本机离线也可 pip install mlx-whisper";

function recordUnsupportedError(platform: string): CliError {
  const fix =
    platform === "linux"
      ? "sudo apt install -y pulseaudio-utils alsa-utils ffmpeg   # 录音需要 parecord / arecord / ffmpeg 之一"
      : platform === "darwin"
        ? "npm i -g crossdive@latest   # 原生录音 helper（AVFoundation）缺失；再给终端麦克风权限"
        : platform === "win32"
          ? "npm i -g crossdive@latest   # PowerShell 录音 helper（winmm）缺失，重装后重试"
          : "crossdive doctor";
  return new CliError(`当前平台（${platform}）不支持录音`, fix);
}

interface VoiceCapture {
  text: string;
  backend: string;
  durationMs?: number;
  path?: string;
  onDevice?: boolean;
}

async function acquireVoiceDriver(): Promise<{ driver: VoiceDriver | undefined; dispose: () => Promise<void> }> {
  if (voiceHooks.driver) {
    return { driver: voiceHooks.driver as VoiceDriver, dispose: async () => {} };
  }
  const registry = voiceHooks.createRegistry ? await voiceHooks.createRegistry() : await createDriverSet();
  return {
    driver: registry.get("desktop") as VoiceDriver | undefined,
    dispose: () => registry.dispose().catch(() => {}),
  };
}

async function runTranscribe(opts: AsrTranscribeOptions): Promise<AsrTranscribeResult> {
  if (voiceHooks.transcribe) return voiceHooks.transcribe(opts);
  const mod = await loadAsrModule();
  if (typeof mod?.transcribe !== "function") {
    throw new CliError("语音转写模块不可用（src/runtime/asr.ts 尚未生成）", ASR_FIX);
  }
  return mod.transcribe(opts);
}

/**
 * Native offline speech first (streaming partials straight onto the overlay),
 * then WAV record + zero-model ASR as the fallback — exactly the order the
 * plan asks for, so macOS users get a zero-config path and everyone else gets
 * the gateway path.
 */
async function captureVoice(p: ParseResult): Promise<VoiceCapture> {
  const platform = process.env.CROSSDIVE_PLATFORM ?? process.platform;
  const lang = flagStr(p, "lang");
  if (lang !== undefined && !/^[a-z]{2}(-[A-Za-z]{2})?$/.test(lang.trim())) {
    throw new ArgError(
      `参数错误：--lang 取值无效 "${lang}"（如 zh-CN / en-US）`,
      "crossdive voice --lang zh-CN"
    );
  }
  const maxSecRaw = flagStr(p, "max-sec");
  const maxSec = maxSecRaw === undefined ? 20 : intFlag(maxSecRaw, "--max-sec", 1, 120);
  const silenceRaw = flagStr(p, "silence-ms");
  const silenceMs = silenceRaw === undefined ? 1500 : intFlag(silenceRaw, "--silence-ms", 200, 10000);
  const asrUrl = flagStr(p, "asr-url") ?? process.env.CROSSDIVE_ASR_URL;
  const asrModel = flagStr(p, "asr-model") ?? process.env.CROSSDIVE_ASR_MODEL;
  const asrKeyFile = flagStr(p, "asr-key-file") ?? process.env.CROSSDIVE_ASR_KEY_FILE;

  const wavFlag = flagStr(p, "wav");
  if (wavFlag) {
    const wavPath = path.resolve(wavFlag);
    if (!existsSync(wavPath)) {
      throw new CliError(
        `找不到 WAV 文件：${wavPath}`,
        "crossdive voice --wav /path/to/audio.wav"
      );
    }
    const asr = await runTranscribe({ wavPath, language: lang, asrUrl, asrModel, asrKeyFile });
    if (!asr?.ok) {
      const kind = asr?.error?.kind ?? "unavailable";
      // Already ordered, capped and shortened by the ASR router — print verbatim.
      const message = asr?.error?.message ?? "转写失败";
      throw new CliError(`转写失败（${kind}）：${message}`, ASR_FIX);
    }
    return { text: (asr.text ?? "").trim(), backend: asr.backend || "asr", path: wavPath };
  }

  globalStop.reset();
  const gate = armAbortGate();
  const { driver, dispose } = await acquireVoiceDriver();
  try {
    if (!driver || driver.kind !== "desktop") {
      throw new CliError(
        `当前平台（${platform}）没有可用的桌面驱动，语音不可用`,
        "crossdive doctor"
      );
    }
    if (!driver.listenVoice && !driver.recordVoice) throw recordUnsupportedError(platform);

    let nativeCode: string | undefined;
    let nativeMessage: string | undefined;
    if (driver.listenVoice) {
      const res = await gate.guard(driver.listenVoice({ lang, maxSec }));
      if (res?.ok) {
        return {
          text: (res.text ?? "").trim(),
          backend: res.onDevice ? "native-ondevice" : "native",
          onDevice: Boolean(res.onDevice),
        };
      }
      nativeCode = res?.code;
      nativeMessage = res?.message;
    }

    if (!driver.recordVoice) {
      throw new CliError(
        `语音识别不可用（${nativeCode ?? "unavailable"}）${nativeMessage ? `：${nativeMessage}` : ""}`,
        ASR_FIX
      );
    }

    const rec = await gate.guard(driver.recordVoice({ maxSec, silenceMs }));
    if (!rec?.ok || !rec.path) {
      const code = rec?.code ?? "record_failed";
      const msg = rec?.message ?? rec?.reason ?? "录音失败";
      if (code === "no_microphone" || /microphone|麦克风/i.test(msg)) {
        throw new CliError(
          "没有可用的麦克风",
          platform === "darwin"
            ? 'open "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"'
            : "crossdive doctor"
        );
      }
      throw new CliError(`录音失败（${code}）：${msg}`, "crossdive doctor");
    }

    const asr = await gate.guard(
      runTranscribe({
        wavPath: rec.path,
        language: lang,
        asrUrl,
        asrModel,
        asrKeyFile,
        native: driver,
      })
    );
    if (!asr?.ok) {
      const kind = asr?.error?.kind ?? "unavailable";
      // Already ordered, capped and shortened by the ASR router — print verbatim.
      const message = asr?.error?.message ?? "转写失败";
      throw new CliError(`转写失败（${kind}）：${message}`, ASR_FIX);
    }
    return {
      text: (asr.text ?? "").trim(),
      backend: asr.backend || "asr",
      durationMs: rec.durationMs,
      path: rec.path,
    };
  } finally {
    gate.dispose();
    await dispose();
  }
}

/** `crossdive models` — what local runtimes are up and which model we would use. */
async function cmdModels(p: ParseResult, json: boolean): Promise<number> {
  const needVision = flagBool(p, "vision");
  const prefer = (flagStr(p, "prefer") ?? "largest") as "largest" | "fastest";
  const probes = await discoverLocalModels();
  const models = probes.flatMap((probe) => probe.models);
  const chosen = pickModel(models, { needVision, prefer });
  const hw = await hardwareProfile();

  if (json) {
    emitJson({ ok: models.length > 0, hardware: hw, probes, models, chosen });
    return models.length > 0 ? 0 : 1;
  }
  if (models.length === 0) {
    out("没有发现可用的本地模型端点（1234 LM Studio / 11434 Ollama / 8080 llama.cpp / 8000 vLLM / 18099 Strata）");
    out(`→ 硬件：${hw.totalRamGb} GB · ${hw.chip} · ${hw.gpu} · 建议 ${hw.recommendedModel}`);
    return 1;
  }
  out(`endpoint                  | model                              | ctx     | vision`);
  for (const m of models) {
    const ctx = m.contextLength ? `${Math.round(m.contextLength / 1024)}k`.padEnd(7) : "?".padEnd(7);
    out(`${m.endpoint.padEnd(25)} | ${m.id.slice(0, 34).padEnd(34)} | ${ctx} | ${m.vision ? "yes" : "no"}`);
  }
  out(`共 ${models.length} 个模型 · 默认选用：${chosen ? chosen.id : "（没有满足条件的）"}`);
  out(`硬件：${hw.totalRamGb} GB · ${hw.chip} · ${hw.gpu} · 建议 ${hw.recommendedModel}`);
  return 0;
}

async function cmdVoice(p: ParseResult, json: boolean): Promise<number> {
  const withRun = flagBool(p, "run");
  let capture: VoiceCapture;
  try {
    capture = await captureVoice(p);
  } catch (err) {
    if (err instanceof VoiceAbort) {
      out("已按 Esc×2 中止");
      return 130;
    }
    throw err;
  }

  const durationMs = capture.durationMs ?? null;
  const wavPath = capture.path ?? null;

  if (!capture.text) {
    if (json) {
      emitJson({
        ok: false,
        text: "",
        backend: capture.backend,
        durationMs,
        path: wavPath,
        error: "没有听到语音",
      });
    } else {
      out("（没有听到语音）");
    }
    return 1;
  }

  if (!withRun) {
    if (json) {
      emitJson({ ok: true, text: capture.text, backend: capture.backend, durationMs, path: wavPath });
    } else {
      out(capture.text);
    }
    return 0;
  }

  const maxStepsRaw = flagStr(p, "max-steps");
  const maxSteps =
    maxStepsRaw === undefined ? DEFAULT_MAX_STEPS : intFlag(maxStepsRaw, "--max-steps", 1, 100);
  const runOpts: RunAgentOptions = {
    goal: capture.text,
    deviceId: deviceSpec(p),
    baseUrl: flagStr(p, "base-url"),
    model: flagStr(p, "model"),
    maxSteps,
  };
  const result = await (voiceHooks.runAgent ?? runAgentLoop)(runOpts);

  if (json) {
    emitJson({
      ok: result.ok,
      text: capture.text,
      backend: capture.backend,
      durationMs,
      path: wavPath,
      run: result,
    });
  } else {
    out(capture.text);
    out(`结果: ${result.ok ? "成功" : "失败"}`);
    out(`目标: ${result.goal}`);
    out(`步数: ${result.steps.length}/${maxSteps}`);
    if (result.stoppedReason) out(`停止: ${result.stoppedReason}`);
    if (result.finalAnswer) out(`回答: ${result.finalAnswer}`);
    if (result.error) out(`错误: ${result.error}`);
  }
  return result.ok ? 0 : 1;
}

/* ---------------- mcp / run ---------------- */

async function cmdMcp(_p: ParseResult, _json: boolean): Promise<number> {
  try {
    await startMcpServer();
    return 0;
  } catch (err) {
    throw new CliError(
      `MCP Server 启动失败：${err instanceof Error ? err.message : String(err)}`,
      "crossdive doctor"
    );
  }
}

/* ---------------- run: translate loop errors into Chinese + one fix ---------------- */

/** Endpoint the loop tries first when `--base-url` is absent (loop.ts fallback order). */
const RUN_DEFAULT_BASE_URL = "http://127.0.0.1:8080/v1";

export interface RunFailureHint {
  /** One readable Chinese line. */
  message: string;
  /** One copy-pasteable fix command. */
  fix: string;
}

function quoteGoal(goal: string): string {
  return `"${goal.replace(/["\\]/g, "\\$&")}"`;
}

/**
 * `src/agent/loop.ts` throws English errors; CONTRACT-CLI.md forbids leaking them.
 * Every branch below returns exactly one hint + one fix (审计 #14 / P1-8).
 */
export function translateRunFailure(
  result: RunResult,
  ctx: { goal: string; baseUrl?: string; maxSteps: number }
): RunFailureHint {
  const raw = (result.error ?? "").trim();
  const base = (ctx.baseUrl ?? RUN_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const goal = quoteGoal(ctx.goal);

  if (/hit maxSteps=(\d+)/.test(raw) || result.stoppedReason === "max_steps") {
    const steps = Number(/hit maxSteps=(\d+)/.exec(raw)?.[1] ?? ctx.maxSteps);
    return {
      message: `步数用满（${steps} 步）仍未完成目标`,
      fix: `crossdive run ${goal} --max-steps ${Math.min(100, Math.max(steps * 2, 30))}`,
    };
  }
  if (result.stoppedReason === "loop_guard" && !raw) {
    return {
      message: "连续 3 次相同动作被判成死循环，已停手",
      fix: `crossdive run ${goal} --verbose`,
    };
  }
  if (result.stoppedReason === "emergency_stop" || /emergency|abort/i.test(raw)) {
    return {
      message: "被用户急停（Esc×2）打断，未继续执行",
      fix: `crossdive run ${goal}`,
    };
  }
  if (/no local OpenAI-compatible endpoint answered/i.test(raw)) {
    return {
      message: "连不上任何本地模型端点（8080 / 18099 / 11434 都没应答）",
      fix: `curl -s ${base}/models   # 返回模型列表才算通；否则加 --base-url 指到你自己的端点`,
    };
  }
  if (/exposes no models/i.test(raw)) {
    return {
      message: `端点可用但没有加载模型：${base}`,
      fix: `crossdive run ${goal} --model <模型名>   # 模型名从 curl -s ${base}/models 里取`,
    };
  }
  if (/HTTP\s+401|HTTP\s+403|unauthorized|forbidden/i.test(raw)) {
    return {
      message: `端点拒绝认证（401/403）：${base}`,
      fix: `curl -s -H "Authorization: Bearer $KEY" ${base}/models   # 通了再传 --base-url ${base}`,
    };
  }
  if (/^-?HTTP\s+\d{3}|HTTP\s+5\d{2}/i.test(raw)) {
    return {
      message: `端点返回错误状态：${raw.split(":")[0]}`,
      fix: `curl -s ${base}/models   # 先确认端点健康，再 crossdive doctor`,
    };
  }
  if (/fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|timed out|network/i.test(raw)) {
    return {
      message: `端点连接中断：${base}`,
      fix: `curl -s ${base}/models   # 换端口或加 --base-url 指向可用端点`,
    };
  }
  if (/no \w+ driver registered/i.test(raw)) {
    return {
      message: "缺少设备驱动（桌面或 Android 都不可用）",
      fix: "crossdive doctor",
    };
  }
  if (/malformed chat\/completions/i.test(raw)) {
    return {
      message: `端点返回的不是 OpenAI 兼容响应：${base}`,
      fix: `curl -s ${base}/chat/completions -H 'content-type: application/json' -d '{"model":"x","messages":[]}'`,
    };
  }
  return {
    message: raw ? `运行失败：${raw}` : "运行失败（未返回原因）",
    fix: `crossdive run ${goal} --verbose   # 看完整回合日志；仍失败再 crossdive doctor`,
  };
}

async function cmdRun(p: ParseResult, json: boolean): Promise<number> {
  const goal = p.args.join(" ").trim();
  if (!goal) {
    throw new ArgError(
      '参数错误：需要目标描述',
      'crossdive run "打开浏览器搜索今天的天气"'
    );
  }
  const maxStepsRaw = flagStr(p, "max-steps");
  const maxSteps =
    maxStepsRaw === undefined ? DEFAULT_MAX_STEPS : intFlag(maxStepsRaw, "--max-steps", 1, 100);
  const result = await runAgentLoop({
    goal,
    deviceId: deviceSpec(p),
    baseUrl: flagStr(p, "base-url"),
    model: flagStr(p, "model"),
    maxSteps,
    verbose: flagBool(p, "verbose"),
  });
  const hint = result.ok
    ? undefined
    : translateRunFailure(result, { goal, baseUrl: flagStr(p, "base-url"), maxSteps });
  if (json) {
    emitJson(hint ? { ...result, hint: hint.message, fix: hint.fix } : result);
  } else {
    out(`结果: ${result.ok ? "成功" : "失败"}`);
    out(`目标: ${result.goal}`);
    out(`步数: ${result.steps.length}/${maxSteps}`);
    if (result.stoppedReason) out(`停止: ${result.stoppedReason}`);
    if (result.finalAnswer) out(`回答: ${result.finalAnswer}`);
    if (hint) {
      out(`错误: ${hint.message}`);
      out(`→ ${hint.fix}`);
    }
  }
  return result.ok ? 0 : 1;
}

/* ------------------------------------------------------------------ *
 * Usage
 * ------------------------------------------------------------------ */

export const USAGE = `crossdive v${CROSSDIVE_VERSION} — 跨端 GUI Agent（桌面 + Android），零编译依赖

用法: crossdive <命令> [参数] [--json]

  init [--all] [--target <name> | --skills-dir <绝对目录>] [--mcp] [--no-mcp] [--force]
        --skills-dir 直接指定宿主扫描的 skills 目录，只安装该目录中的 Skill 和共享启动器
        默认安装 Skill 和本机启动器。--target 只配置指定宿主（${HOST_KEYS.join("/")}）
        --mcp 额外注册 MCP，claude-desktop 只用 MCP。--no-mcp 禁止写入 MCP 配置
  doctor [--target <name> | --skills-dir <绝对目录>] [--json]
        体检 4 项必需：桌面驱动/权限、ADB+设备+虚拟屏、本地模型端点、已装宿主 Skill
        + 可选若干（语音/ASR、互通/LAN），不影响 ok / 退出码；
        demo 打印的「体检 N/4」只数那 4 项必需项，两处口径一致
  demo  3 秒真 Overlay + 只读控件树演示（绝不点击/输入）

  apps [<id>] [--json]
        列出内置 App 操作手册：id | name | platform | tree | 能做什么(opens 数量)
        apps <id> 打印该手册全文（去掉 YAML 头）；末行提示下一步
  permissions [--check] [--only <id>] [--open <id>] [--json]
        --only accessibility 检查 macOS 辅助功能或 Windows 前台窗口，--open 仅用于 macOS
  uninstall [--skills-dir <绝对目录>] [--dry-run] [--json]
        只删 crossdive 自己写过的条目（宿主 SKILL/MCP、shim、备份保留）；
        --dry-run 先看清要删什么，不动手

  devices [--json]                       列出桌面/Android 设备
  screen [--device <spec>] [--image [<path>]] [--json]
                                         读编号控件树；--image 附带缩放 JPEG（"-" = stdout base64）
  click  [--id <n>] [--x <0-1000> --y <0-1000>] [--device <spec>] [--double] [--right] [--label "<text>"]
                                          --id 从上次 screen 的磁盘快照解析；--hold <秒> 让点击波纹停留
  type   "<text>" [--enter] [--device <spec>]
  key    "<keys>" [--device <spec>]      组合键：ctrl+c / alt+tab / enter / esc
  scroll <up|down|left|right> [--amount <n>] [--x <0-1000>] [--y <0-1000>] [--device <spec>]

  phone pair <ip:port> <code>            无线调试配对（adb pair）
  phone connect <ip:port>                无线调试连接
  phone bind [--port <端口>] [--wait <秒>] [--no-qr]
                                         把手机接进同一 tailnet（扫码 → 同账号 → 本机连）
  phone net [--json]                     只读诊断：网卡 / tailscale / adb 设备地址类型 + 跨网连法
  phone bg <start|stop|handoff|status>   后台虚拟屏生命周期（start 打印 previewUrl）
  phone app <package>                    在目标屏打开 App
  swipe <x1> <y1> <x2> <y2> [--device android:<serial>]    同 phone swipe（归一化 0-1000）
  phone back | phone home                返回 / 回主屏

  overlay <status|flash|hide>            悬浮层控制（flash 接受 --x --y --label）

  models [--vision] [--prefer largest|fastest] [--json]
                                         本机有哪些本地模型（LM Studio/Ollama/llama.cpp/vLLM/隧道）
                                         + 上下文与视觉能力 + 硬件建议

  voice [--lang zh-CN|en-US] [--max-sec 20] [--silence-ms 1500]
        [--wav <file.wav>]
        [--asr-url <url>] [--asr-model <id>] [--asr-key-file <path>] [--run]
        [--device <spec>] [--base-url <url>] [--model <name>] [--max-steps 25]
                                         录一句话：原生离线识别优先，其次录音 + 零模型 ASR；
                                         默认只打印纯文本；--run 把转写文本当目标执行
  mcp                                    启动 stdio MCP Server
  run "<goal>" [--base-url <url>] [--model <name>] [--max-steps <n>]
                                         Strata 本地独立循环

--device 取值: 省略=desktop · desktop · android · android:<serial>
退出码: 0 成功 / 1 运行时失败 / 2 参数错误

命令不在 PATH 时，使用 init --json 返回的 shim.path 绝对路径。`;

/** Focused `--help` text for the onboarding commands (full USAGE stays the default). */
const COMMAND_HELP: Record<string, string> = {
  "phone bind": phoneBindHelp,
  models: `crossdive models [--vision] [--prefer largest|fastest] [--json]

  探测本机正在跑的本地模型运行时（各 800ms，没有就跳过），列出真实上下文长度
  与视觉能力，并给出这台机器的建议档位。

  --vision          只看能看图的模型
  --prefer largest  默认，选参数规模大的
  --prefer fastest  选上下文小的（首字更快）
  --json            {ok,hardware,probes,models,chosen}

示例:
  crossdive models
  crossdive models --vision --json`,
  apps: `crossdive apps [<id>] [--json]

  列出内置 App 操作手册，或打印一本手册的全文。

  无参     表格：id | name | platform | tree | 能做什么(opens 数量)，末行提示下一步
  <id>     打印该手册正文（YAML 头已去掉）；id 与 name 都认，大小写不敏感
  --json   {"ok":true,"apps":[{id,name,platform,package,tree,opens,dock,path}]}
           带 <id> 时多一个 "selected" 字段

示例:
  crossdive apps                 # 有哪些 App 手册
  crossdive apps wechat          # 微信怎么发消息 / 哪里必须交回真人
  crossdive apps --json          # 给宿主模型机器读

找不到 <id>: 退出码 1 + 「→ crossdive apps」；手册目录为空也走这条`,
  permissions: `crossdive permissions [--check] [--only <id>] [--open <id>] [--json]

  首次读取只需检查 accessibility。Windows 检查前台窗口的 UI Automation 可访问性。
  macOS 缺少权限时，按系统列出的应用授权，遵循 restartRequired 后复查。

  --check        只报每项当前状态，不打开任何设置页
  --only <id>    单独检查一项
  --open <id>    仅在 macOS 打开对应设置，与 --only 互斥
                 id: accessibility | screen-recording | microphone | speech | input-monitoring
  --json         {ok,exitCode,platform,items,notes?,error?}

示例:
  crossdive permissions --check --only accessibility --json
  crossdive permissions --open accessibility

一次只改一项；改完重跑同一条命令验收，别一次开四个`,
  uninstall: `crossdive uninstall [--skills-dir <绝对目录>] [--dry-run] [--json]
  --skills-dir 仅移除该目录中受管的 CrossDive Skill，保留共享启动器与 MCP

  只删 crossdive 自己写过的条目：宿主里的 SKILL.md / MCP 注册项 / ~/.local/bin shim。
  别人写的配置、你自己的改动、备份文件一概不动。

  --dry-run   只列要删什么 + 目标路径，不动任何文件
  --json      {"ok":true,"removed":[{"host","path","status","detail?"}]}

示例:
  crossdive uninstall --dry-run  # 先看清楚
  crossdive uninstall            # 再动手

删完重开宿主；想装回来：crossdive init --mcp`,
};

function printUsage(command?: string, json = false): void {
  const section = command ? COMMAND_HELP[command] : undefined;
  const help = section
    ? `${section}\n\n公共开关: --help 看本段 · --json 单行 JSON · --version 版本号 · 退出码 0 成功 / 1 失败 / 2 参数错误`
    : USAGE;
  if (json) emitJson({ ok: true, help });
  else out(help);
}

function printVersion(json: boolean): void {
  if (json) emitJson({ ok: true, version: CROSSDIVE_VERSION });
  else out(CROSSDIVE_VERSION);
}
/* ------------------------------------------------------------------ *
 * Router
 * ------------------------------------------------------------------ */

async function route(p: ParseResult, json: boolean): Promise<number> {
  switch (p.command) {
    case undefined:
      if (json) reportError(true, "缺少子命令", "crossdive --help");
      else printUsage();
      return 2;
    case "init":
      return cmdInit(p, json);
    case "doctor":
      return cmdDoctor(p, json);
    case "demo":
      return cmdDemo(p, json);
    case "apps":
      return cmdApps(p, json);
    case "models":
      return cmdModels(p, json);
    case "permissions":
      return cmdPermissions(p, json);
    case "uninstall":
      return cmdUninstall(p, json);
    case "devices":
      return cmdDevices(p, json);
    case "screen":
      return cmdScreen(p, json);
    case "click":
      return cmdClick(p, json);
    case "type":
      return cmdType(p, json);
    case "key":
      return cmdKey(p, json);
    case "scroll":
      return cmdScroll(p, json);
    case "swipe":
      return cmdPhone({ ...p, args: ["swipe", ...p.args] }, json);
    case "phone":
      return cmdPhone(p, json);
    case "models":
      return cmdModels(p, json);
    case "overlay":
      return cmdOverlay(p, json);
    case "voice":
      return cmdVoice(p, json);
    case "mcp":
      return cmdMcp(p, json);
    case "run":
      return cmdRun(p, json);
    case "help":
      printUsage(p.args[0], json);
      return 0;
    case "version":
      printVersion(json);
      return 0;
    default: {
      const message = `未知命令: ${p.command}`;
      if (json) emitJson({ ok: false, error: message, fix: "crossdive --help" });
      else {
        process.stderr.write(`✕ ${message}\n→ crossdive --help\n\n`);
        printUsage();
      }
      return 2;
    }
  }
}

export async function main(argv: string[]): Promise<number> {
  const jsonRequested =
    argv.includes("--json") || argv.some((a) => a === "--json=true");
  try {
    const parsed = parseArgv(argv);
    if (parsed.version) {
      printVersion(jsonRequested);
      return 0;
    }
    if (parsed.help) {
      printUsage(parsed.command, jsonRequested);
      return 0;
    }
    const directory = flagStr(parsed, "skills-dir")?.trim();
    const previous = process.env.CROSSDIVE_SKILLS_DIR;
    if (directory !== undefined && !["init", "doctor", "uninstall"].includes(parsed.command ?? "")) {
      throw new ArgError("--skills-dir 仅用于 init、doctor 和 uninstall");
    }
    if (parsed.command === "uninstall" && parsed.flags.target !== undefined) {
      throw new ArgError("uninstall 不接受 --target，请用 --skills-dir 指定要移除 Skill 的目录");
    }
    if (["init", "doctor", "uninstall"].includes(parsed.command ?? "")) {
      const selectedDir = directory ?? (previous?.trim() || undefined);
      if (selectedDir !== undefined) {
        if (!path.isAbsolute(selectedDir)) throw new ArgError("--skills-dir / CROSSDIVE_SKILLS_DIR 必须是绝对路径");
        if (parsed.flags.target !== undefined || flagBool(parsed, "all") || flagBool(parsed, "mcp")) {
          throw new ArgError("--skills-dir / CROSSDIVE_SKILLS_DIR 不能与 --target、--all 或 --mcp 同时使用");
        }
      }
    }
    if (directory === undefined) return await route(parsed, jsonRequested);
    process.env.CROSSDIVE_SKILLS_DIR = directory;
    try {
      return await route(parsed, jsonRequested);
    } finally {
      if (previous === undefined) delete process.env.CROSSDIVE_SKILLS_DIR;
      else process.env.CROSSDIVE_SKILLS_DIR = previous;
    }
  } catch (err) {
    if (err instanceof ArgError) {
      reportError(jsonRequested, err.message, err.fix);
      return 2;
    }
    if (err instanceof CliError) {
      reportError(jsonRequested, err.message, err.fix);
      return err.exitCode;
    }
    const message = err instanceof Error ? err.message : String(err);
    reportError(jsonRequested, `运行失败：${message}`, "crossdive doctor");
    return 1;
  }
}

/* ------------------------------------------------------------------ *
 * Entry
 * ------------------------------------------------------------------ */

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  process.exitCode = await main(process.argv.slice(2));
}
