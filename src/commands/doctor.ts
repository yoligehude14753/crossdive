/**
 * `crossdive doctor` — 4 required health checks + 2 optional probes.
 *
 * Contract (CONTRACT-CLI.md, frozen):
 *   crossdive doctor [--json]  ->  { ok, exitCode, checks: [{ id, title, ok, detail, fix? }] }
 *
 * Checks
 *   1. desktop — platform support + a desktop driver registered in
 *      `createDriverSet()`; on macOS also `clang --version` (the native helper is ObjC)
 *      plus all four TCC permissions (accessibility / screenRecording /
 *      microphone / speechRecognition). Only the first two are REQUIRED.
 *   2. android — adb location (ADB_PATH / PATH / 3 platform defaults),
 *      `adb devices -l` and a read-only input gate check per online serial.
 *      The headless helper at 127.0.0.1:27190/health is reported separately in
 *      `detail`; it gates the virtual display, not ADB itself.
 *   3. model   — first reachable OpenAI-compatible endpoint among the three
 *      documented ports (2 s timeout each).
 *   4. skills  — report each selected host profile's SKILL.md separately.
 *   5. voice   — OPTIONAL (`optional: true`): only ✓ when the ASR probe can
 *      really transcribe. A CLI on PATH without a model is a degraded ○.
 *   6. connectivity — OPTIONAL: local IPv4 vs the phone's `ip route` source
 *      address (/24 compare) + tailscale / adb-over-ssh fallback wording.
 *
 * Exit codes (parent process contract, wired in cli.ts):
 *   0  all required checks green
 *   2  a REQUIRED macOS permission is missing (macos-mcp-server convention)
 *   1  any other required failure
 *
 * Every failing check carries one copy-pasteable fix command.
 */

import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { DeviceDriver, PermissionsResult } from "../contracts.js";
import { ANDROID_HELPER_BASE, CROSSDIVE_VERSION } from "../contracts.js";
import { createDriverSet, type DriverRegistry } from "../drivers/registry.js";
import { existingHelperToken, helperAuthHeaders, parseInputGate, type InputGate } from "../drivers/android.js";
import { hostRootExists, resolveHome, skillHostsFor, skillPathFor, tildePath } from "./init.js";

const execFileAsync = promisify(execFile);

export interface DoctorCheck {
  id: "desktop" | "android" | "model" | "skills" | "voice" | "connectivity" | (string & {});
  title: string;
  ok: boolean;
  detail: string;
  fix?: string;
  /** Informational only — excluded from `report.ok` and from the pass count. */
  optional?: boolean;
  /** This failure is a missing REQUIRED permission ⇒ exit code 2, not 1. */
  blocksWithExit2?: boolean;
  devices?: { serial: string; state: string; inputGate?: InputGate }[];
  profiles?: { key: string; host: string; path: string; installed: boolean }[];
}

export interface DoctorReport {
  ok: boolean;
  /** Process exit code the CLI must propagate: 0 green / 2 missing required TCC / 1 anything else. */
  exitCode?: number;
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  /** Per-probe network timeout (default 2000 ms). */
  timeoutMs?: number;
  /** Override HOME for the skills check. */
  home?: string;
  /** Limit Skill diagnosis to this host's own profiles. */
  target?: string;
  /** Inject read-only ADB responses for the Android check. */
  adbQuery?: (args: string[]) => Promise<string>;
  /** Skip the network probes (unit tests / offline runs). */
  offline?: boolean;
  /** Inject a desktop driver instead of building the platform set (tests). */
  desktopDriver?: DeviceDriver;
  /** Override `process.platform` for the desktop check (tests). */
  platform?: NodeJS.Platform;
  /** Inject the ASR probe (tests); defaults to `probeAsr` from src/runtime/asr.ts. */
  probeAsr?: (opts?: {
    asrUrl?: string;
    asrKeyFile?: string;
    native?: unknown;
  }) => Promise<AsrProbeOutcome>;
  /** Override the local IPv4 list for the connectivity probe (tests). */
  localIps?: string[];
  /** Skip the adb route probe and use this phone address (tests). */
  phoneIp?: string;
  /** Override `adb [-s SERIAL] shell ip route` for the connectivity probe (tests). */
  adbRoute?: (adbPath: string, serial: string) => Promise<string>;
}

/** Shape of `probeAsr()` in src/runtime/asr.ts (parallel worker's contract). */
export interface AsrProbeOutcome {
  available: boolean;
  backend?: string;
  source?: string;
  detail?: string;
}

/* ------------------------------------------------------------------ *
 * Runner
 * ------------------------------------------------------------------ */

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const timeoutMs = opts.timeoutMs ?? 2000;
  const checks: DoctorCheck[] = [];
  checks.push(await checkDesktop(opts));
  checks.push(await checkAndroid(timeoutMs, opts));
  checks.push(await checkModel(timeoutMs, opts.offline));
  checks.push(checkSkills(opts.home, opts.target));
  checks.push(await checkVoice(opts));
  checks.push(await checkConnectivity(timeoutMs, opts));
  // The optional probes never change the verdict: only the required four count.
  const required = checks.filter((c) => !c.optional);
  const ok = required.every((c) => c.ok);
  const exitCode = ok ? 0 : checks.some((c) => c.blocksWithExit2) ? 2 : 1;
  return { ok, exitCode, checks };
}

/** Compact one-liner summary used by `crossdive demo`. */
export function formatDoctorCompact(report: DoctorReport): string {
  const parts = report.checks.map((c) => `${c.title} ${c.ok ? "✓" : c.optional ? "○" : "✕"}`);
  const required = report.checks.filter((c) => !c.optional);
  const passed = required.filter((c) => c.ok).length;
  return `体检 ${passed}/${required.length} 通过 · ${parts.join(" · ")}`;
}

/** Full human report. */
export function formatDoctor(report: DoctorReport): string {
  const lines: string[] = [];
  const required = report.checks.filter((c) => !c.optional);
  const passed = required.filter((c) => c.ok).length;
  lines.push(`CrossDive 体检 · v${CROSSDIVE_VERSION} · ${process.platform}/${process.arch}`);
  for (const c of report.checks) {
    lines.push(`${c.ok ? "✓" : c.optional ? "○" : "✕"} ${c.title} · ${c.detail}`);
    // `fix` on an ok:true item is advisory (e.g. an optional permission), not a failure.
    if (c.fix) lines.push(`  → ${c.fix}`);
  }
  const tail = report.ok
    ? ""
    : report.exitCode === 2
      ? "（必需权限缺失 → 退出码 2；按上面的 → 逐条授权后重开宿主 App，再跑 crossdive doctor）"
      : "（按上面的 → 修复后重跑 crossdive doctor）";
  lines.push(`结论: ${passed}/${required.length} 通过${tail}`);
  return lines.join("\n");
}

/* ------------------------------------------------------------------ *
 * 1. desktop
 * ------------------------------------------------------------------ */

/** Copy-pasteable fallback when a driver reports missing permissions with no hint. */
export const MACOS_PRIVACY_PANE =
  'open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"';

/**
 * The five TCC panes CrossDive ever needs. Order is the guiding order:
 * accessibility → screen recording → (input monitoring) → microphone → speech.
 */
export const MACOS_DEEPLINKS = {
  accessibility: MACOS_PRIVACY_PANE,
  screenRecording:
    'open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"',
  inputMonitoring:
    'open "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent"',
  microphone: 'open "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"',
  speech:
    'open "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition"',
} as const;

/** Optional driver capability (macOS): ask the native helper for live TCC state. */
interface PermissionAwareDriver {
  checkPermissions?: () => Promise<PermissionsResult>;
}

async function checkDesktop(opts: DoctorOptions = {}): Promise<DoctorCheck> {
  const platform = opts.platform ?? process.platform;
  const supported = platform === "darwin" || platform === "win32" || platform === "linux";
  if (!supported) {
    return {
      id: "desktop",
      title: "桌面驱动",
      ok: false,
      detail: `当前平台 ${platform} 无桌面驱动实现`,
      fix: `# 在 macOS/Windows/Linux 上运行: crossdive doctor`,
    };
  }

  let hasDriver = false;
  let driverError = "";
  let driver: DeviceDriver | undefined;
  let ownedRegistry: DriverRegistry | undefined;
  try {
    if (opts.desktopDriver) {
      driver = opts.desktopDriver;
      hasDriver = true;
    } else {
      ownedRegistry = await createDriverSet(
        opts.platform ? { platform: opts.platform } : {}
      );
      driver = ownedRegistry.get("desktop");
      hasDriver = !!driver;
    }
  } catch (err) {
    driverError = err instanceof Error ? err.message : String(err);
  }

  let swift = "";
  if (platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("clang", ["--version"], { timeout: 5000 });
      const first = stdout.split("\n")[0]?.trim() ?? "";
      swift = first.replace(/^Apple\s+/, "");
    } catch {
      swift = "clang 不可用";
    }
  }

  // P0-4: macOS needs Accessibility (element tree + click) and Screen Recording
  // (screenshot) as hard requirements, plus Microphone and Speech Recognition for
  // `voice`. Ask the driver for live state — never assume it is granted.
  let perms: PermissionsResult | undefined;
  let permError = "";
  if (platform === "darwin" && driver) {
    const probe = (driver as DeviceDriver & PermissionAwareDriver).checkPermissions;
    if (typeof probe === "function") {
      try {
        perms = await probe.call(driver);
      } catch (err) {
        permError = err instanceof Error ? err.message : String(err);
      }
    } else {
      permError = "驱动未提供 checkPermissions()";
    }
  }
  const missingRequired: string[] = [];
  const missingOptional: string[] = [];
  if (perms) {
    if (!perms.accessibility) missingRequired.push("辅助功能 Accessibility");
    if (!perms.screenRecording) missingRequired.push("录屏 Screen Recording");
    if (perms.microphone === false) missingOptional.push("麦克风 Microphone");
    if (perms.speechRecognition === false) missingOptional.push("语音识别 Speech Recognition");
  }
  const permsOk = missingRequired.length === 0;

  const detailBits: string[] = [platform];
  detailBits.push(hasDriver ? "驱动已注册" : "驱动未注册");
  if (perms) {
    detailBits.push(`辅助功能 ${perms.accessibility ? "✓" : "✗"}`);
    detailBits.push(`录屏 ${perms.screenRecording ? "✓" : "✗"}`);
    detailBits.push(`麦克风 ${triState(perms.microphone)}`);
    // Missing speech recognition degrades `voice` only — never the desktop item.
    detailBits.push(
      perms.speechRecognition === false
        ? "语音识别 ✕（voice 不可用）"
        : `语音识别 ${triState(perms.speechRecognition)}`
    );
    if (!permsOk) detailBits.push(`缺少：${missingRequired.join("、")}`);
    if (missingOptional.length > 0) detailBits.push(`可选缺失：${missingOptional.join("、")}`);
  }
  if (permError) detailBits.push(`权限探测失败: ${permError}`);
  if (swift) detailBits.push(swift);
  if (driverError) detailBits.push(`registry 错误: ${driverError}`);

  // The permission probe starts the native helper on macOS — always tear our own
  // driver down again, or the spawned helper keeps this one-shot CLI alive.
  if (ownedRegistry) await ownedRegistry.dispose().catch(() => {});

  const clangOk = platform !== "darwin" || swift !== "clang 不可用";
  const ok = hasDriver && permsOk && !permError && clangOk;
  // An optional-permission gap keeps ok:true but still carries a deep link.
  const optionalHint =
    missingOptional.includes("语音识别 Speech Recognition")
      ? MACOS_DEEPLINKS.speech
      : missingOptional.length > 0
        ? MACOS_DEEPLINKS.microphone
        : undefined;
  const fix = ok
    ? optionalHint
    : !hasDriver
      ? "npm i -g crossdive@latest   # 重装以安装本平台的桌面驱动"
      : !permsOk
        ? (perms?.hints?.[0] ?? MACOS_PRIVACY_PANE)
        : permError
          ? MACOS_PRIVACY_PANE
          : swift === "clang 不可用"
            ? "xcode-select --install"
            : undefined;

  return {
    id: "desktop",
    title: "桌面驱动",
    ok,
    detail: detailBits.join(" · "),
    fix,
    blocksWithExit2: platform === "darwin" && !permsOk,
  };
}

/* ------------------------------------------------------------------ *
 * 2. android
 * ------------------------------------------------------------------ */

export interface AdbLocation {
  path?: string;
  source: "ADB_PATH" | "PATH" | "default-path" | "not-found";
}

export interface AdbDevice {
  serial: string;
  state: string;
  model?: string;
  raw: string;
}

/** adb lookup order: `ADB_PATH` → `PATH` → three platform default installs. */
export function findAdb(env: NodeJS.ProcessEnv = process.env): AdbLocation {
  const explicit = (env.ADB_PATH ?? "").trim();
  if (explicit && existsSync(explicit)) return { path: explicit, source: "ADB_PATH" };

  const exe = process.platform === "win32" ? "adb.exe" : "adb";
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (existsSync(candidate)) return { path: candidate, source: "PATH" };
  }

  const home = resolveHome(env);
  const defaults: string[] =
    process.platform === "darwin"
      ? [path.join(home, "Library", "Android", "sdk", "platform-tools", exe)]
      : process.platform === "win32"
        ? [
            path.join(
              env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"),
              "Android",
              "Sdk",
              "platform-tools",
              exe
            ),
          ]
        : [
            path.join(home, "Android", "Sdk", "platform-tools", exe),
            "/usr/lib/android-sdk/platform-tools/adb",
            "/usr/bin/adb",
          ];
  for (const candidate of defaults) {
    if (existsSync(candidate)) return { path: candidate, source: "default-path" };
  }
  return { source: "not-found" };
}

/**
 * Parse `adb devices -l`. Serials may contain spaces and parentheses
 * (`adb-01234567-demo (2)._adb-tls-connect._tcp`), so the raw line is split
 * on the *first* state keyword rather than whitespace.
 */
export function parseAdbDevices(stdout: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    if (/^List of devices/i.test(text) || text.startsWith("*")) continue;
    const m = text.match(
      /^(.+?)\s+(device|offline|unauthorized|no permissions|bootloader|recovery|sideload)\b(.*)$/
    );
    if (!m) continue;
    devices.push({
      serial: m[1].trim(),
      state: m[2],
      model: /model:(\S+)/.exec(m[3])?.[1],
      raw: text,
    });
  }
  return devices;
}

/** Always argv arrays — never a shell string — so space-containing serials survive. */
export async function readAdbDevices(
  adbPath: string,
  timeoutMs = 5000
): Promise<{ devices: AdbDevice[]; raw: string }> {
  const { stdout } = await execFileAsync(adbPath, ["devices", "-l"], {
    timeout: timeoutMs,
    maxBuffer: 1 << 20,
  });
  return { devices: parseAdbDevices(stdout), raw: stdout.trim() };
}

async function checkAndroid(timeoutMs: number, opts: DoctorOptions): Promise<DoctorCheck> {
  const loc = opts.adbQuery ? { path: "adb", source: "fixture" } : findAdb();
  const fixPath =
    process.platform === "darwin"
      ? 'export PATH="$HOME/Library/Android/sdk/platform-tools:$PATH"'
      : process.platform === "win32"
        ? 'setx PATH "%LOCALAPPDATA%\\Android\\Sdk\\platform-tools;%PATH%"'
        : 'export PATH="$HOME/Android/Sdk/platform-tools:$PATH"';

  if (!loc.path) {
    return {
      id: "android",
      title: "ADB + 设备",
      ok: false,
      detail: "未找到 adb（ADB_PATH / PATH / 默认安装路径均未命中）",
      fix: fixPath,
    };
  }

  const adbPath = loc.path;
  const query = opts.adbQuery ?? (async (args: string[]) =>
    (await execFileAsync(adbPath, args, { timeout: Math.max(5000, timeoutMs), maxBuffer: 1 << 20 })).stdout);
  let devices: AdbDevice[] = [];
  let adbError = "";
  try {
    devices = parseAdbDevices(await query(["devices", "-l"]));
  } catch (err) {
    adbError = err instanceof Error ? err.message : String(err);
  }

  const rows = await Promise.all(devices.map(async ({ serial, state }) => {
    const inputGate = state === "device"
      ? parseInputGate(await query(["-s", serial, "shell", "getprop", "persist.security.adbinput"]).catch(() => undefined))
      : undefined;
    return { serial, state, inputGate };
  }));
  const online = rows.filter((d) => d.state === "device");
  const blocked = online.find((d) => d.inputGate?.status === "blocked");
  const token = online.length === 1 && !opts.offline ? existingHelperToken(online[0].serial) : undefined;
  const health = token ? await probeJson(`${ANDROID_HELPER_BASE}/health`, timeoutMs, helperAuthHeaders(token)) : undefined;

  const bits: string[] = [`adb=${tildePath(loc.path, resolveHome())}（${loc.source}）`];
  if (adbError) bits.push(`adb 调用失败: ${adbError}`);
  bits.push(devices.length === 0 ? "无已连接设备" : `${devices.length} 台设备（在线 ${online.length}）`);
  for (const { serial, state, inputGate } of rows) {
    const status = !inputGate ? state : inputGate.status === "unknown" ? "unknown（模拟输入未验证）"
      : inputGate.status === "blocked" ? "blocked（模拟输入被禁止）" : "enabled（厂商输入开关已开启）";
    bits.push(`serial=${truncate(serial, 48)} ${status}`);
  }
  if (health) bits.push(health.ok
    ? `本机 helper 端口在线 · display=${health.displayId ?? "?"}`
    : "helper 未响应（后台屏可按需启动）");

  const ok = !adbError && online.length > 0 && online.every((d) => d.inputGate?.status === "enabled");
  const fix = blocked?.inputGate?.note ?? (online.length > 0
    ? "crossdive devices --json  # 未知开关需按对应设备的实际输入结果判断"
    : devices.length || adbError ? "adb devices -l  # 检查 USB 调试授权和连接状态"
    : "crossdive phone connect <IP:PORT>  # 或先配对、通过 USB 连接");

  return {
    id: "android",
    title: "ADB + 输入权限",
    devices: rows,
    ok,
    detail: bits.join(" · "),
    fix: ok ? undefined : fix,
  };
}

/* ------------------------------------------------------------------ *
 * 3. local model endpoint
 * ------------------------------------------------------------------ */

export const MODEL_ENDPOINTS = [
  "http://127.0.0.1:8080",
  "http://127.0.0.1:18099",
  "http://127.0.0.1:11434",
] as const;

interface ProbeResult {
  ok: boolean;
  status?: number;
  model?: string;
  /** `displayId` reported by the Android helper `/health` payload. */
  displayId?: number;
  error?: string;
}

async function probeJson(
  url: string,
  timeoutMs: number,
  headers: Record<string, string> = {}
): Promise<ProbeResult> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json", ...headers },
    });
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    const body = (await res.json()) as Record<string, unknown>;
    const data = Array.isArray(body.data) ? (body.data as Array<Record<string, unknown>>) : [];
    const model =
      (typeof data[0]?.id === "string" ? (data[0].id as string) : undefined) ??
      (Array.isArray(body.models)
        ? ((body.models as Array<Record<string, unknown>>)[0]?.name as string | undefined)
        : undefined);
    const displayId = typeof body.displayId === "number" ? body.displayId : undefined;
    return { ok: true, status: res.status, model, displayId };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function checkModel(timeoutMs: number, offline = false): Promise<DoctorCheck> {
  if (offline) {
    return {
      id: "model",
      title: "本地模型端点",
      ok: false,
      detail: "已跳过网络探测（--offline 内部选项）",
      fix: "crossdive doctor",
    };
  }
  const tried: string[] = [];
  for (const base of MODEL_ENDPOINTS) {
    const url = `${base}/v1/models`;
    const result = await probeJson(url, timeoutMs);
    if (result.ok) {
      return {
        id: "model",
        title: "本地模型端点",
        ok: true,
        detail: `${url} 可用 · 首个模型 ${result.model ?? "（未命名）"}`,
      };
    }
    tried.push(`${base.replace("http://127.0.0.1:", ":")}(${result.error ?? "失败"})`);
  }
  return {
    id: "model",
    title: "本地模型端点",
    ok: false,
    detail: `三个端点均无响应 ${tried.join(" ")}`,
    fix: "strata launch --family qwen4 --model compact --vision gpu --yes --no-tui  # 或 ollama serve",
  };
}

/* ------------------------------------------------------------------ *
 * 4. installed host skills
 * ------------------------------------------------------------------ */

function hasSkill(file: string): boolean {
  try {
    const stat = statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export function installedHosts(home = resolveHome()): string[] {
  return [...new Set(skillHostsFor(home).filter((h) => hasSkill(skillPathFor(home, h))).map((h) => h.key))];
}

function checkSkills(homeOverride?: string, target?: string): DoctorCheck {
  const home = homeOverride ? path.resolve(homeOverride) : resolveHome();
  const requested = target?.trim().toLowerCase();
  const key = requested === "antigravity" ? "agy" : requested;
  let hosts;
  try {
    hosts = skillHostsFor(home).filter((h) => key === undefined || h.key === key);
  } catch (err) {
    return { id: "skills", title: "宿主 Skill", ok: false, detail: String(err), fix: "请将 CROSSDIVE_SKILLS_DIR 设为绝对路径" };
  }
  const detected = hosts.filter((host) => hostRootExists(home, host));
  const profiles = (detected.length ? detected : hosts).map((host) => {
    const file = skillPathFor(home, host);
    return { key: host.key, host: host.name, path: file, installed: hasSkill(file) };
  });
  const installed = profiles.filter((p) => p.installed);
  const ok = installed.length > 0 && (key === undefined || installed.length === profiles.length);
  const detail = profiles.map((p) => `${p.host} ${p.installed ? "已找到" : "缺失"} ${tildePath(p.path, home)}`);
  return {
    id: "skills",
    title: "宿主 Skill",
    profiles,
    ok,
    detail: profiles.length
      ? `${installed.length}/${profiles.length} 个目录含 Skill 文件，未验证宿主加载 · ${detail.join(" · ")}`
      : `当前 Skill 搜索范围不包含目标 ${requested}`,
    fix: ok ? undefined : !profiles.length ? "crossdive init --help  # 检查目标宿主和自定义目录"
      : profiles[0]?.key === "custom" ? "crossdive init" : key ? `crossdive init --target ${key}` : "crossdive init --all",
  };
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

/** undefined = the platform/driver does not report this permission at all. */
function triState(v: boolean | undefined): string {
  return v === true ? "✓" : v === false ? "✗" : "?";
}

/* ------------------------------------------------------------------ *
 * 5. voice / ASR (OPTIONAL — never affects report.ok)
 * ------------------------------------------------------------------ */

/**
 * `src/runtime/asr.ts` belongs to a parallel worker and may not exist yet, so
 * it is imported by URL: a missing module degrades to "none" instead of a
 * compile-time TS2307 or a hard failure here.
 */
async function probeAsrModule(
  opts: DoctorOptions,
  native: DeviceDriver | undefined
): Promise<AsrProbeOutcome> {
  const args = {
    asrUrl: process.env.CROSSDIVE_ASR_URL,
    asrKeyFile: process.env.CROSSDIVE_ASR_KEY_FILE,
    native,
  };
  if (opts.probeAsr) return opts.probeAsr(args);
  for (const rel of ["../runtime/asr.js", "../runtime/asr.ts"]) {
    try {
      const spec = new URL(rel, import.meta.url).href;
      const mod = (await import(spec)) as {
        probeAsr?: (o?: typeof args) => Promise<AsrProbeOutcome>;
      };
      if (typeof mod?.probeAsr === "function") return await mod.probeAsr(args);
    } catch {
      /* not generated yet — try the next candidate */
    }
  }
  return { available: false };
}

async function checkVoice(opts: DoctorOptions): Promise<DoctorCheck> {
  let native = opts.desktopDriver;
  let owned: DriverRegistry | undefined;
  let probe: AsrProbeOutcome;
  let speechGranted: boolean | undefined;
  try {
    if (!native) {
      try {
        owned = await createDriverSet(opts.platform ? { platform: opts.platform } : {});
        native = owned.get("desktop");
      } catch {
        /* no desktop driver on this host — the native probe simply degrades */
      }
    }
    probe = await probeAsrModule(opts, native);
    // The `native` backend is SFSpeechRecognizer: it cannot transcribe without
    // the Speech Recognition TCC grant. Read it once, only when that path is hit.
    if (probe.available && probe.backend === "native" && native) {
      const probeFn = (native as DeviceDriver & PermissionAwareDriver).checkPermissions;
      if (typeof probeFn === "function") {
        try {
          const perms = await probeFn.call(native);
          speechGranted = perms.speechRecognition;
        } catch {
          /* keep undefined — treated as unverified below */
        }
      }
    }
  } catch (err) {
    probe = { available: false, detail: err instanceof Error ? err.message : String(err) };
    speechGranted = undefined;
  } finally {
    if (owned) await owned.dispose().catch(() => {});
  }

  const source = probe.source ?? probe.backend;
  const verdict = judgeVoice(probe, speechGranted);
  const head = source ?? verdict.sourceFallback;
  const detail = probe.available
    ? [head, verdict.note].filter(Boolean).join(" · ")
    : `none — set CROSSDIVE_ASR_URL${probe.detail ? `（${probe.detail}）` : ""}${verdict.note ? ` · ${verdict.note}` : ""}`;

  return {
    id: "voice",
    title: "语音/ASR（可选）",
    ok: verdict.ok,
    optional: true,
    detail,
    fix: verdict.ok
      ? undefined
      : verdict.fix ??
        "export CROSSDIVE_ASR_URL=http://127.0.0.1:8000/v1  # 任意 OpenAI 兼容网关；或 pip install mlx-whisper 用本机离线转写",
  };
}

/**
 * P0-5: `probeAsr()` alone is not proof. A `local-cli` hit with no model file, or
 * `native` without the Speech Recognition grant, renders the item as a degraded
 * ○ — never as a ✓ next to "needs model".
 */
function judgeVoice(
  probe: AsrProbeOutcome,
  speechGranted: boolean | undefined
): { ok: boolean; note: string; fix?: string; sourceFallback: string } {
  // `probeAsr()` only reports available:true when it can really transcribe, so no
  // string sniffing here — just surface whatever it says.
  if (!probe.available) {
    return {
      ok: false,
      note: probe.detail ?? "",
      fix: "crossdive voice --asr-model /path/to/ggml-model.bin   # 或 export CROSSDIVE_ASR_URL=http://127.0.0.1:8000/v1",
      sourceFallback: probe.backend ?? "ready",
    };
  }
  if (probe.backend === "native" && speechGranted === false) {
    return {
      ok: false,
      note: "原生识别缺少「语音识别」权限，不能转写 — 先授权并重开宿主",
      fix: MACOS_DEEPLINKS.speech,
      sourceFallback: "native",
    };
  }
  return { ok: true, note: probe.detail ?? "", sourceFallback: "ready" };
}

/* ------------------------------------------------------------------ *
 * 6. connectivity / LAN (OPTIONAL — never affects report.ok)
 * ------------------------------------------------------------------ */

export const SAME_WIFI_HINT =
  "同一 Wi-Fi 最省事；跨网用 tailscale 后 `crossdive phone connect <tailscale-ip>:<port>`，或 `adb over ssh`";

/** Non-internal IPv4 addresses, loopback excluded. */
export function localIPv4(): string[] {
  const out: string[] = [];
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal) out.push(a.address);
    }
  }
  return out;
}

/** `/24` (or the given prefix) network of an IPv4 address. */
export function subnetOf(ip: string, prefix = 24): string {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return "";
  const octets = prefix >= 24 ? 3 : prefix >= 16 ? 2 : prefix >= 8 ? 1 : 0;
  return `${parts.slice(0, octets).join(".")}.0/${prefix}`;
}

/** `adb shell ip route` → the phone's own source address (`src 192.168.x.y`). */
export function parseAdbRouteIp(stdout: string): string | undefined {
  const direct = /src\s+(\d{1,3}(?:\.\d{1,3}){3})/.exec(stdout);
  if (direct) return direct[1];
  const wlan = /wlan\d\s+.*?(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})/.exec(stdout);
  return wlan?.[1];
}

async function checkConnectivity(
  timeoutMs: number,
  opts: DoctorOptions
): Promise<DoctorCheck> {
  const locals = opts.localIps ?? localIPv4();
  const local = locals[0];
  const base: DoctorCheck = {
    id: "connectivity",
    title: "互通/LAN（可选）",
    ok: false,
    optional: true,
    detail: "",
  };

  if (!local) {
    return {
      ...base,
      detail: "未取到本机 IPv4（可能只有回环/蜂窝网）— 无法判断与手机是否同网段",
      fix: "检查 Wi-Fi 是否连上：networksetup -getairportnetwork en0",
    };
  }

  let phone = opts.phoneIp;
  if (!phone) {
    const loc = findAdb();
    if (!loc.path) {
      return {
        ...base,
        detail: `本机 ${local} · 未发现 adb — 连上手机后可自动比较网段`,
        fix: "export ADB_PATH=/path/to/adb   # 装 platform-tools 后重跑 crossdive doctor",
      };
    }
    let serial = "";
    try {
      const devices = (await readAdbDevices(loc.path, Math.max(5000, timeoutMs))).devices;
      serial = devices.find((d) => d.state === "device")?.serial ?? "";
    } catch {
      /* adb exists but is unhappy — the android check already reports that */
    }
    if (!serial) {
      return {
        ...base,
        detail: `本机 ${local} · 无在线 Android 设备 — 连上手机后可自动比较网段`,
        fix: `crossdive phone connect <手机IP>:5555   # 或 adb pair IP:PORT CODE 先配对；跨网用 tailscale 留同一虚拟网段`,
      };
    }

    let route = "";
    try {
      route = opts.adbRoute
        ? await opts.adbRoute(loc.path, serial)
        : (
            await execFileAsync(loc.path, ["-s", serial, "shell", "ip", "route"], {
              timeout: Math.max(3000, timeoutMs),
              maxBuffer: 1 << 18,
            })
          ).stdout;
    } catch (err) {
      route = `error:${err instanceof Error ? err.message : String(err)}`;
    }
    phone = parseAdbRouteIp(route);
  }
  if (!phone) {
    return {
      ...base,
      detail: `本机 ${local} · 手机 IP 未取到（adb shell ip route 无 src）— 若 adb 能连上，TCP 互通已成立，只是判断不了网段`,
      fix: `adb -s <serial> shell ip route   # 手工确认手机 IP；或 crossdive phone connect <tailscale-ip>:5555`,
    };
  }

  const same = subnetOf(phone) === subnetOf(local) && subnetOf(local) !== "";
  if (same) {
    return { ...base, ok: true, detail: `本机 ${local} · 手机 ${phone} · 同网段 ${subnetOf(local)} ✓` };
  }
  return {
    ...base,
    ok: false,
    detail: `本机 ${local}（${subnetOf(local)}）· 手机 ${phone}（${subnetOf(phone)}）· 不同网段 — ${SAME_WIFI_HINT}`,
    fix: "crossdive phone connect <tailscale-ip>:5555   # 两台机器都装 tailscale，或用 adb over ssh 转发 5555",
  };
}
