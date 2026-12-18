/**
 * `doctor` 权限真检 + `permissions` 顺序剧本。
 *
 * 全部注入 mock（driver / TCC 探针 / 本机 IP / 手机 IP），不依赖本机真实权限、
 * 不依赖真机 adb；网络探测用 `offline: true` 跳过。
 *
 * Run: node --import tsx --test tests/doctor-perms.test.ts
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { DeviceDriver, PermissionsResult, ScreenState } from "../src/contracts.js";
import { WindowsDriver, type WindowsAccessibility } from "../src/drivers/windows.js";
import {
  formatDoctor,
  installedHosts,
  MACOS_DEEPLINKS,
  runDoctor,
  subnetOf,
  type DoctorOptions,
} from "../src/commands/doctor.js";
import {
  collectPermissions,
  DEEPLINKS,
  formatPermissionsTable,
  OPENABLE_IDS,
  PERMISSION_ORDER,
  runPermissionsCommand,
} from "../src/commands/permissions.js";

/* ------------------------------------------------------------------ *
 * fixtures
 * ------------------------------------------------------------------ */

function mockDesktopDriver(checkPermissions?: () => Promise<PermissionsResult>): DeviceDriver {
  const driver = {
    kind: "desktop" as const,
    async listDevices() {
      return [];
    },
    async getScreenState(): Promise<ScreenState> {
      throw new Error("fixture: getScreenState 不应被 doctor 调用");
    },
    async takeScreenshot() {
      throw new Error("fixture: takeScreenshot 不应被 doctor 调用");
    },
    async click() {
      return { ok: true, deviceId: "desktop", action: "click", message: "fixture" };
    },
    async typeText() {
      return { ok: true, deviceId: "desktop", action: "type", message: "fixture" };
    },
    async keyPress() {
      return { ok: true, deviceId: "desktop", action: "key", message: "fixture" };
    },
    async scroll() {
      return { ok: true, deviceId: "desktop", action: "scroll", message: "fixture" };
    },
  } as DeviceDriver;
  if (checkPermissions) {
    (driver as DeviceDriver & { checkPermissions?: () => Promise<PermissionsResult> }).checkPermissions =
      checkPermissions;
  }
  return driver;
}

function sandboxHome(): string {
  return mkdtempSync(path.join(tmpdir(), "crossdive-doctor-perms-"));
}

const BASE: DoctorOptions = {
  offline: true,
  timeoutMs: 200,
  platform: "darwin",
  localIps: ["192.168.1.5"],
  phoneIp: "192.168.1.23",
  adbQuery: async () => "List of devices attached\n",
};

const isolatedDoctor: DoctorOptions = {
  ...BASE,
  platform: "linux",
  desktopDriver: mockDesktopDriver(),
  probeAsr: async () => ({ available: false }),
};

test("doctor: Android 每台在线手机独立检查，禁止输入不被其他设备或 helper 掩盖", async () => {
  const args: string[][] = [];
  const report = await runDoctor({
    ...isolatedDoctor, home: sandboxHome(),
    adbQuery: async (argv) => {
      args.push(argv);
      if (argv[0] === "devices") return "first device\nsecond (2) device\nthird offline\nfourth device\n";
      if (argv[1] === "fourth") throw new Error("transport failed");
      return argv[1] === "first" ? "1\n" : "0\n";
    },
  });
  assert.deepEqual(args, [["devices", "-l"], ...["first", "second (2)", "fourth"].map((serial) =>
    ["-s", serial, "shell", "getprop", "persist.security.adbinput"])]);
  const check = report.checks.find((c) => c.id === "android")!;
  assert.equal(check.ok, false);
  assert.deepEqual(check.devices?.map((d) => d.inputGate?.status), ["enabled", "blocked", undefined, "unknown"]);
  assert.match(check.detail, /second \(2\) blocked/);
  assert.match(check.fix!, /USB 调试（安全设置）/);
  assert.match(check.detail, /fourth unknown（模拟输入未验证）/);
});

test("doctor: 厂商开关未报告时不宣称输入已验证", async () => {
  for (const value of ["", "1"]) {
    const report = await runDoctor({ ...isolatedDoctor, home: sandboxHome(),
      adbQuery: async (argv) => argv[0] === "devices" ? "only device\n" : value });
    const check = report.checks.find((c) => c.id === "android")!;
    assert.equal(check.ok, value === "1");
    assert.match(check.detail, value === "1" ? /enabled/ : /未验证/);
  }
});

test("doctor: 按宿主和版本识别 Skill 文件，通用目录不能替其他宿主通过", async () => {
  const home = sandboxHome();
  const previous = process.env.CROSSDIVE_SKILLS_DIR;
  const check = async (target?: string) => (await runDoctor({ ...isolatedDoctor, home, target }))
    .checks.find((c) => c.id === "skills")!;
  const install = (dir: string) => {
    const folder = path.join(dir, "crossdive");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "SKILL.md"), "# CrossDive");
  };
  try {
    delete process.env.CROSSDIVE_SKILLS_DIR;
    install(path.join(home, ".agents", "skills"));
    assert.equal((await check("workbuddy")).ok, false);
    install(path.join(home, ".workbuddy-ai", "skills"));
    assert.equal((await check("workbuddy")).ok, true);
    mkdirSync(path.join(home, ".workbuddy"));
    const partial = await check("workbuddy");
    assert.equal(partial.ok, false);
    assert.deepEqual(partial.profiles?.map((p) => p.installed), [true, false]);
    install(path.join(home, ".workbuddy", "skills"));
    assert.equal((await check("workbuddy")).ok, true);
    assert.deepEqual(installedHosts(home), ["workbuddy", "agents"]);
    process.env.CROSSDIVE_SKILLS_DIR = path.join(home, "Custom Skills");
    assert.equal((await check()).ok, false);
    install(process.env.CROSSDIVE_SKILLS_DIR);
    const custom = await check();
    assert.equal(custom.ok, true);
    assert.match(custom.detail, /未验证宿主加载/);
    assert.deepEqual(installedHosts(home), ["custom"]);
    assert.equal((await check("workbuddy")).ok, false);
    process.env.CROSSDIVE_SKILLS_DIR = "relative";
    assert.match((await check()).detail, /绝对路径/);
  } finally {
    if (previous === undefined) delete process.env.CROSSDIVE_SKILLS_DIR;
    else process.env.CROSSDIVE_SKILLS_DIR = previous;
  }
});

/* ------------------------------------------------------------------ *
 * 1. doctor 桌面项：四项权限全并入 detail
 * ------------------------------------------------------------------ */

test("doctor: 四项权限全部进入 desktop detail（辅助功能/录屏/麦克风/语音识别）", async () => {
  const report = await runDoctor({
    ...BASE,
    home: sandboxHome(),
    desktopDriver: mockDesktopDriver(async () => ({
      accessibility: true,
      screenRecording: true,
      microphone: true,
      speechRecognition: false,
    })),
  });
  const desktop = report.checks.find((c) => c.id === "desktop")!;
  assert.equal(desktop.ok, true, "缺语音识别只降级 voice，不失败 desktop");
  assert.match(desktop.detail, /^darwin · 驱动已注册 · 辅助功能 ✓ · 录屏 ✓ · 麦克风 ✓ · 语音识别 ✕（voice 不可用）/);
  assert.match(desktop.detail, /可选缺失：语音识别 Speech Recognition/);
  assert.equal(desktop.blocksWithExit2, false);
  // 可选缺失仍给深链（advisory），且深链指向语音识别面板
  assert.equal(desktop.fix, MACOS_DEEPLINKS.speech);
  assert.match(formatDoctor(report), /语音识别 ✕（voice 不可用）/);
});

test("doctor: 驱动未报告麦克风/语音时不假装已授权（显示 ?）", async () => {
  const report = await runDoctor({
    ...BASE,
    home: sandboxHome(),
    desktopDriver: mockDesktopDriver(async () => ({ accessibility: true, screenRecording: true })),
  });
  const desktop = report.checks.find((c) => c.id === "desktop")!;
  assert.equal(desktop.ok, true);
  assert.match(desktop.detail, /麦克风 \?/);
  assert.match(desktop.detail, /语音识别 \?/);
  assert.equal(desktop.detail.includes("缺少："), false);
  assert.equal(desktop.fix, undefined, "全部必需项就绪且无可选缺失时不给 fix");
});

/* ------------------------------------------------------------------ *
 * 2. 缺必需项 → ok:false + exitCode 2
 * ------------------------------------------------------------------ */

test("doctor: 缺辅助功能 → desktop ok:false、exitCode 2、fix 是辅助功能深链", async () => {
  const report = await runDoctor({
    ...BASE,
    home: sandboxHome(),
    desktopDriver: mockDesktopDriver(async () => ({
      accessibility: false,
      screenRecording: true,
      microphone: true,
      speechRecognition: true,
    })),
  });
  const desktop = report.checks.find((c) => c.id === "desktop")!;
  assert.equal(desktop.ok, false);
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 2, "缺必需权限的约定退出码是 2");
  assert.equal(desktop.fix, MACOS_DEEPLINKS.accessibility);
  assert.match(desktop.detail, /缺少：辅助功能 Accessibility/);
  assert.match(formatDoctor(report), /退出码 2/);
});

test("doctor: 缺录屏（驱动给了 hints）→ exitCode 2，fix 用 hints[0] 的录屏深链", async () => {
  const report = await runDoctor({
    ...BASE,
    home: sandboxHome(),
    desktopDriver: mockDesktopDriver(async () => ({
      accessibility: true,
      screenRecording: false,
      hints: [MACOS_DEEPLINKS.screenRecording],
    })),
  });
  const desktop = report.checks.find((c) => c.id === "desktop")!;
  assert.equal(report.exitCode, 2);
  assert.equal(desktop.ok, false);
  assert.equal(desktop.fix, MACOS_DEEPLINKS.screenRecording);
  assert.match(desktop.detail, /缺少：录屏 Screen Recording/);
});

test("doctor: 两项必需权限都缺 → exitCode 仍是 2（不是 1）且列出两项", async () => {
  const report = await runDoctor({
    ...BASE,
    home: sandboxHome(),
    desktopDriver: mockDesktopDriver(async () => ({ accessibility: false, screenRecording: false })),
  });
  const desktop = report.checks.find((c) => c.id === "desktop")!;
  assert.equal(report.exitCode, 2);
  assert.match(desktop.detail, /缺少：辅助功能 Accessibility、录屏 Screen Recording/);
});

test("doctor: 非权限类失败（离线跳过模型探测）→ exitCode 1，不是 2", async () => {
  const report = await runDoctor({
    ...BASE,
    home: sandboxHome(),
    desktopDriver: mockDesktopDriver(async () => ({
      accessibility: true,
      screenRecording: true,
      microphone: true,
      speechRecognition: true,
    })),
  });
  // offline:true ⇒ 模型项必然失败，且没有任何权限项 blocksWithExit2
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  assert.equal(report.checks.some((c) => c.blocksWithExit2), false);
});

/* ------------------------------------------------------------------ *
 * 3. 语音项不许假绿
 * ------------------------------------------------------------------ */

test("doctor: 语音只有 CLI 没模型 → 不出现「✓ + needs model」假绿", async () => {
  // `probeAsr()` is honest now: no resolvable model means available:false with a
  // reason. Doctor must render that as a degraded ○ and surface the reason verbatim.
  const report = await runDoctor({
    ...BASE,
    home: sandboxHome(),
    desktopDriver: mockDesktopDriver(async () => ({
      accessibility: true,
      screenRecording: true,
      microphone: true,
      speechRecognition: true,
    })),
    probeAsr: async () => ({
      available: false,
      backend: "local-cli",
      source: "/opt/homebrew/bin/whisper-cli",
      detail: "whisper-cli 在 PATH 但找不到模型 —— 设 CROSSDIVE_ASR_MODEL 或 --asr-model",
    }),
  });
  const voice = report.checks.find((c) => c.id === "voice")!;
  assert.equal(voice.optional, true);
  assert.equal(voice.ok, false, "CLI 在 PATH 但无模型，不能算 ✓");
  assert.match(voice.detail, /找不到模型/);
  assert.match(voice.fix!, /--asr-model/);
  const line = formatDoctor(report).split("\n").find((l) => l.includes("语音/ASR"))!;
  assert.ok(!line.includes("✓"), `降级项不能画 ✓：${line}`);
});

test("doctor: 真网关可用 → 语音项 ✓（available + 模型/网关明确）", async () => {
  const report = await runDoctor({
    ...BASE,
    home: sandboxHome(),
    desktopDriver: mockDesktopDriver(async () => ({
      accessibility: true,
      screenRecording: true,
      microphone: true,
      speechRecognition: true,
    })),
    probeAsr: async () => ({
      available: true,
      backend: "gateway",
      source: "http://127.0.0.1:8000/v1",
      detail: "3 models, asr=whisper-1",
    }),
  });
  const voice = report.checks.find((c) => c.id === "voice")!;
  assert.equal(voice.ok, true);
  assert.match(voice.detail, /127\.0\.0\.1:8000\/v1/);
  assert.equal(voice.fix, undefined);
});

test("doctor: native 后端但语音识别权限缺失 → 语音项降级并给语音识别深链", async () => {
  const report = await runDoctor({
    ...BASE,
    home: sandboxHome(),
    desktopDriver: mockDesktopDriver(async () => ({
      accessibility: true,
      screenRecording: true,
      microphone: true,
      speechRecognition: false,
    })),
    probeAsr: async () => ({ available: true, backend: "native", detail: "driver.listenVoice()" }),
  });
  const voice = report.checks.find((c) => c.id === "voice")!;
  assert.equal(voice.ok, false);
  assert.match(voice.detail, /语音识别/);
  assert.equal(voice.fix, MACOS_DEEPLINKS.speech);
});

/* ------------------------------------------------------------------ *
 * 4. 第 6 项：互通/LAN
 * ------------------------------------------------------------------ */

test("doctor: 第 6 项 connectivity 存在、optional、排在最后，同网段 ✓", async () => {
  const report = await runDoctor({
    ...BASE,
    home: sandboxHome(),
    desktopDriver: mockDesktopDriver(async () => ({
      accessibility: true,
      screenRecording: true,
      microphone: true,
      speechRecognition: true,
    })),
  });
  const conn = report.checks.at(-1)!;
  assert.equal(conn.id, "connectivity");
  assert.equal(conn.optional, true);
  assert.equal(conn.ok, true);
  assert.match(conn.detail, /本机 192\.168\.1\.5/);
  assert.match(conn.detail, /手机 192\.168\.1\.23/);
  assert.match(conn.detail, /同网段 192\.168\.1\.0\/24/);
  assert.equal(
    report.ok,
    report.checks.filter((c) => !c.optional).every((c) => c.ok),
    "connectivity 不影响总 ok"
  );
});

test("doctor: 手机不同网段 → connectivity ○ 并给出 tailscale / adb over ssh 剧本", async () => {
  const report = await runDoctor({
    ...BASE,
    home: sandboxHome(),
    localIps: ["192.168.1.5"],
    phoneIp: "10.8.0.23",
    desktopDriver: mockDesktopDriver(async () => ({
      accessibility: true,
      screenRecording: true,
      microphone: true,
      speechRecognition: true,
    })),
  });
  const conn = report.checks.at(-1)!;
  assert.equal(conn.ok, false);
  assert.equal(conn.optional, true);
  assert.match(conn.detail, /不同网段/);
  assert.match(conn.detail, /同一 Wi-Fi 最省事/);
  assert.match(conn.detail, /tailscale/);
  assert.match(conn.detail, /adb over ssh/);
  assert.match(conn.fix!, /crossdive phone connect <tailscale-ip>/);
  // 跨网段只是可选提示：不把退出码升级为 2，也不产生 blocksWithExit2
  assert.equal(report.checks.some((c) => c.blocksWithExit2), false);
  assert.equal(report.exitCode, 1, "只剩 --offline 造成的模型项失败 ⇒ 1");
});

test("doctor: 手机 IP 未取到 → connectivity 标未验证（不假绿）", async () => {
  const report = await runDoctor({
    ...BASE,
    home: sandboxHome(),
    localIps: ["192.168.1.5"],
    phoneIp: "",
    adbRoute: async () => "",
    desktopDriver: mockDesktopDriver(async () => ({
      accessibility: true,
      screenRecording: true,
      microphone: true,
      speechRecognition: true,
    })),
  });
  const conn = report.checks.at(-1)!;
  assert.equal(conn.id, "connectivity");
  assert.equal(conn.ok, false, "拿不到手机 IP 时不得报 ✓");
  assert.match(conn.detail, /本机 192\.168\.1\.5/);
});

test("doctor: subnetOf 按 /24 归并", () => {
  assert.equal(subnetOf("192.168.1.5"), "192.168.1.0/24");
  assert.equal(subnetOf("192.168.1.200"), "192.168.1.0/24");
  assert.notEqual(subnetOf("192.168.2.5"), subnetOf("192.168.1.5"));
  assert.equal(subnetOf("not-an-ip"), "");
});

/* ------------------------------------------------------------------ *
 * 5. permissions 命令
 * ------------------------------------------------------------------ */

test("permissions --json: 固定顺序 + 深链 + 授权对象 + 生效条件", async () => {
  const lines: string[] = [];
  const code = await runPermissionsCommand({
    json: true,
    platform: "darwin",
    out: (l) => lines.push(l),
    checkPermissions: async () => ({
      accessibility: true,
      screenRecording: true,
      microphone: true,
      speechRecognition: false,
    }),
  });
  assert.equal(code, 0, "必需项 OK ⇒ exit 0");
  const report = JSON.parse(lines.join("\n"));
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.equal(report.platform, "darwin");
  assert.deepEqual(
    report.items.map((i: { id: string }) => i.id),
    ["accessibility", "screen-recording", "microphone", "speech"],
    "顺序必须是 辅助功能 → 屏幕录制 → 麦克风 → 语音识别"
  );
  assert.deepEqual(PERMISSION_ORDER, [
    "accessibility",
    "screen-recording",
    "microphone",
    "speech",
  ]);
  for (const item of report.items) {
    assert.equal(typeof item.title, "string");
    assert.equal(typeof item.ok, "boolean");
    assert.match(item.scope, /Terminal \/ iTerm/);
    assert.match(item.deeplink, /^x-apple\.systempreferences:com\.apple\.preference\.security\?Privacy_/);
    assert.match(item.fix, /^open "x-apple\.systempreferences:/);
  }
  const byId = Object.fromEntries(
    report.items.map((i: { id: string }) => [i.id, i] as const)
  ) as Record<string, { ok: boolean; restartRequired: boolean; deeplink: string }>;
  assert.equal(byId.accessibility.restartRequired, true, "辅助功能要重启进程");
  assert.equal(byId["screen-recording"].restartRequired, true, "录屏要重启进程");
  assert.equal(byId.microphone.restartRequired, false);
  assert.equal(byId.speech.restartRequired, false);
  assert.equal(byId.speech.ok, false);
  assert.match(byId.speech.deeplink, /Privacy_SpeechRecognition$/);
  assert.match(byId["screen-recording"].deeplink, /Privacy_ScreenCapture$/);
});

test("permissions --only: only the requested permission gates the result", async () => {
  const calls: string[] = [];
  for (const only of OPENABLE_IDS) {
    const lines: string[] = [];
    const code = await runPermissionsCommand({
      platform: "darwin", json: true, check: true, only, out: (s) => lines.push(s),
      checkPermissions: async (id) => {
        calls.push(String(id));
        return { accessibility: true, screenRecording: false, microphone: false, speechRecognition: false, inputMonitoring: false };
      },
    });
    const report = JSON.parse(lines.join("\n"));
    assert.equal(code, only === "accessibility" ? 0 : 2);
    assert.equal(report.ok, code === 0);
    assert.equal(report.exitCode, code);
    assert.equal(report.items.length, 1);
    assert.equal(report.items[0].id, only);
    assert.equal(report.items[0].ok, report.ok);
    const text = formatPermissionsTable(report);
    if (code === 0) assert.doesNotMatch(text, /录制|麦克风|语音|四项/);
    else assert.match(text, new RegExp(`--open ${only}`));
  }
  assert.deepEqual(calls, OPENABLE_IDS);
});

test("permissions --only: a failed or incomplete probe never requests a grant", async () => {
  for (const checkPermissions of [async () => { throw new Error("helper failed"); }, async () => ({})]) {
    const report = await collectPermissions({ platform: "darwin", only: "accessibility", checkPermissions });
    assert.equal(report.exitCode, 1);
    assert.equal(report.ok, false);
    assert.deepEqual(report.items, []);
    assert.match(report.error!, /helper failed|未报告/);
    assert.doesNotMatch(formatPermissionsTable(report), /--open/);
  }
});

test("permissions --only accessibility: Windows probes the foreground window without opening settings", async (t) => {
  let result: WindowsAccessibility = { status: "available" };
  const probe = t.mock.method(WindowsDriver.prototype, "checkPermission", async (id: string) => {
    assert.equal(id, "accessibility");
    return result;
  });
  for (const [status, expected, guidance] of [
    ["available", 0, /继续读取/],
    ["permission-denied", 2, /普通权限窗口/],
    ["unavailable", 1, /无法确认前台窗口/],
  ] as const) {
    result = status === "available" ? { status } : { status, note: `${status}: test reason` };
    const lines: string[] = [];
    const code = await runPermissionsCommand({
      platform: "win32", check: true, only: "accessibility", json: true, out: (s) => lines.push(s),
    });
    const report = JSON.parse(lines.join("\n"));
    assert.equal(code, expected);
    assert.equal(report.exitCode, expected);
    assert.equal(report.ok, expected === 0);
    assert.deepEqual(report.items, []);
    assert.deepEqual(report.windowsAccess, result);
    const text = formatPermissionsTable(report);
    assert.match(text, guidance);
    if (result.note) assert.ok(text.includes(result.note));
    assert.doesNotMatch(text, /--open|macOS|TCC|以管理员身份启动/);
  }
  assert.equal(probe.mock.callCount(), 3);
});

test("permissions --check: Windows without --only runs the same UIA probe and reports its result", async (t) => {
  let result: WindowsAccessibility = { status: "available" };
  const ids: string[] = [];
  const probe = t.mock.method(WindowsDriver.prototype, "checkPermission", async (id: string) => {
    ids.push(id);
    return result;
  });
  for (const [next, expected, guidance] of [
    [{ status: "available" }, 0, /UI Automation 前台窗口：✓ 可访问/],
    [{ status: "permission-denied", note: "denied: test" }, 2, /UI Automation 前台窗口：✕ 受限/],
    [{ status: "unavailable", reason: "session-zero", note: "unavailable: [session-zero]" }, 1, /Session 0/],
  ] as const) {
    result = next as WindowsAccessibility;
    const lines: string[] = [];
    const code = await runPermissionsCommand({
      platform: "win32", check: true, json: true, out: (s) => lines.push(s),
    });
    const report = JSON.parse(lines.join("\n"));
    assert.equal(code, expected);
    assert.equal(report.exitCode, expected);
    assert.equal(report.ok, expected === 0);
    assert.deepEqual(report.items, []);
    assert.deepEqual(report.windowsAccess, result);
    assert.match(formatPermissionsTable(report), guidance);
  }
  assert.deepEqual(ids, ["accessibility", "accessibility", "accessibility"]);
  assert.equal(probe.mock.callCount(), 3);
});

test("permissions --check: Windows reports macOS-only permissions as unverified", async (t) => {
  const probe = t.mock.method(WindowsDriver.prototype, "checkPermission", async () => {
    throw new Error("unexpected native probe");
  });
  for (const only of ["screen-recording", "microphone", "speech", "input-monitoring"] as const) {
    const lines: string[] = [];
    const code = await runPermissionsCommand({
      platform: "win32", check: true, only, json: true, out: (s) => lines.push(s),
    });
    const report = JSON.parse(lines.join("\n"));
    assert.equal(code, 1, `${only} 未验证不能是 0`);
    assert.equal(report.ok, false);
    assert.equal(report.exitCode, 1);
    assert.deepEqual(report.items, []);
    assert.match(report.error, /macOS 专属权限.*未验证/);
    assert.match(formatPermissionsTable(report), /未验证/);
    assert.doesNotMatch(formatPermissionsTable(report), /--open/);
  }
  assert.equal(probe.mock.callCount(), 0);
});

test("permissions: Windows without --check keeps explanation mode and starts no probe", async (t) => {
  const probe = t.mock.method(WindowsDriver.prototype, "checkPermission", async () => {
    throw new Error("unexpected native probe");
  });
  const lines: string[] = [];
  const code = await runPermissionsCommand({
    platform: "win32", json: true, out: (s) => lines.push(s),
  });
  const report = JSON.parse(lines.join("\n"));
  assert.equal(code, 0);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.items, []);
  assert.equal(report.windowsAccess, undefined);
  assert.match(report.notes.join("\n"), /--check --only accessibility/);
  assert.doesNotMatch(formatPermissionsTable(report), /UI Automation 前台窗口：/);
  assert.equal(probe.mock.callCount(), 0);
});

test("permissions: Windows uses the session evidence without guessing that all failures are locks", async (t) => {
  let result: WindowsAccessibility = { status: "unavailable" };
  t.mock.method(WindowsDriver.prototype, "checkPermission", async () => result);
  for (const [reason, match] of [
    ["session-zero", /Session 0.*SSH.*交互桌面/],
    ["no-user", /没有用户登录/],
    ["non-interactive", /没有可用的交互会话/],
    ["secure-desktop", /可能.*锁屏.*UAC.*唤醒并解锁/],
    ["no-window", /目标窗口还原/],
    ["foreground-changed", /前台窗口发生变化/],
    ["uia-unavailable", /无法通过 UI Automation/],
  ] as const) {
    result = { status: "unavailable", reason, note: `unavailable: [${reason}]` };
    const report = await collectPermissions({ platform: "win32", only: "accessibility" });
    assert.equal(report.exitCode, 1);
    assert.deepEqual(report.windowsAccess, result);
    const text = formatPermissionsTable(report);
    assert.match(text, match);
    if (reason !== "secure-desktop") assert.doesNotMatch(text, /锁屏|解锁|UAC/);
  }
});

test("permissions --only accessibility: a Windows helper failure is not a denied grant", async (t) => {
  t.mock.method(WindowsDriver.prototype, "checkPermission", async () => { throw new Error("helper missing"); });
  const report = await collectPermissions({ platform: "win32", only: "accessibility" });
  assert.equal(report.exitCode, 1);
  assert.equal(report.ok, false);
  assert.deepEqual(report.items, []);
  assert.equal(report.windowsAccess?.status, "unavailable");
  assert.match(report.error!, /helper missing/);
  assert.match(formatPermissionsTable(report), /helper missing/);
});

test("permissions --only: invalid, conflicting and inapplicable checks never start a probe", async (t) => {
  const probe = t.mock.method(WindowsDriver.prototype, "checkPermission", async () => { throw new Error("unexpected probe"); });
  let calls = 0;
  for (const [platform, only, open, expected] of [
    ["darwin", "", undefined, 1],
    ["darwin", "other", undefined, 1],
    ["darwin", "accessibility", "speech", 1],
    ["linux", "accessibility", undefined, 0],
    ["win32", "screen-recording", undefined, 0],
    ["win32", "accessibility", "accessibility", 1],
  ] as const) {
    const lines: string[] = [];
    const code = await runPermissionsCommand({
      platform, only, open, json: true, out: (s) => lines.push(s),
      checkPermissions: async () => { calls++; return {}; },
    });
    assert.equal(code, expected);
    assert.deepEqual(JSON.parse(lines.join("\n")).items, []);
  }
  assert.equal(calls, 0);
  assert.equal(probe.mock.callCount(), 0);
});

test("permissions --json: 缺必需项 → exitCode 2", async () => {
  const lines: string[] = [];
  const code = await runPermissionsCommand({
    json: true,
    platform: "darwin",
    out: (l) => lines.push(l),
    checkPermissions: async () => ({ accessibility: false, screenRecording: true, microphone: true }),
  });
  assert.equal(code, 2);
  const report = JSON.parse(lines.join("\n"));
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 2);
  assert.equal(report.items[0].ok, false);
});

test("permissions: 人类表格含六列且标出「重启后生效 / 授权对象」", async () => {
  const lines: string[] = [];
  await runPermissionsCommand({
    platform: "darwin",
    out: (l) => lines.push(l),
    checkPermissions: async () => ({
      accessibility: true,
      screenRecording: false,
      microphone: true,
      speechRecognition: false,
    }),
  });
  const text = lines.join("\n");
  assert.match(text, /序号\s+│ 名称\s+│ 状态\s+│ 授权对象\s+│ 生效条件\s+│ 深链/);
  assert.match(text, /需重启后生效/);
  assert.match(text, /下一次调用即生效/);
  assert.match(text, /不是 crossdive 二进制/);
  assert.match(text, /✕ 缺失/);
  assert.match(text, /✓ 已授权/);
  assert.match(
    text,
    /crossdive permissions --open screen-recording/,
    "缺必需项时给下一条可复制命令"
  );
});

test("permissions: 非 darwin 平台给 Windows UIPI / Linux Wayland 说明并 exit 0", async () => {
  const win: string[] = [];
  assert.equal(
    await runPermissionsCommand({ platform: "win32", out: (l) => win.push(l) }),
    0,
    "非 macOS 不是错误"
  );
  assert.match(win.join("\n"), /UIPI/);
  assert.match(win.join("\n"), /管理员/);

  const lin: string[] = [];
  assert.equal(await runPermissionsCommand({ platform: "linux", out: (l) => lin.push(l) }), 0);
  assert.match(lin.join("\n"), /X11/);
  assert.match(lin.join("\n"), /Wayland/);

  const report = await collectPermissions({ platform: "win32" });
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.items, []);
  assert.match(formatPermissionsTable(report), /UIPI/);
});

test("permissions --open: 非 darwin 打印说明并 exit 0；无效 id exit 1", async () => {
  let opens = 0;
  const openSettings = async () => { opens++; };
  const lines: string[] = [];
  assert.equal(
    await runPermissionsCommand({
      platform: "win32", open: "accessibility", out: (l) => lines.push(l), openSettings,
    }),
    0
  );
  assert.match(lines.join("\n"), /未打开设置/);
  assert.doesNotMatch(lines.join("\n"), /macOS|TCC|以管理员身份启动/);

  const bad: string[] = [];
  assert.equal(
    await runPermissionsCommand({
      platform: "darwin", open: "no-such-perm", out: (l) => bad.push(l), openSettings,
    }),
    1
  );
  assert.match(bad.join("\n"), /权限 id 无效/);
  assert.match(bad.join("\n"), /accessibility \| screen-recording/);
  assert.equal(opens, 0, "无效 id 或非 darwin 绝不能调用系统打开");
});

test("permissions --open --json: win32 下无效 id 必须是单行 ASCII JSON 且保留原始文本", async () => {
  const invalid = "不存在-权限🚫";
  const lines: string[] = [];
  let opens = 0;
  const code = await runPermissionsCommand({
    json: true,
    platform: "win32",
    open: invalid,
    out: (line) => lines.push(line),
    openSettings: async () => { opens++; },
  });

  assert.equal(code, 1);
  assert.equal(opens, 0, "无效 id 不得触发系统打开");
  assert.equal(lines.length, 1, "JSON 模式只允许一行输出");
  const line = lines[0];
  assert.doesNotMatch(line, /[\r\n]/, "JSON 必须单行");
  assert.match(line, /^[\x20-\x7e]+$/, "win32 JSON 必须是 ASCII，避免旧代码页损坏");
  const report = JSON.parse(line);
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  assert.equal(report.platform, "win32");
  assert.ok(
    typeof report.error === "string" && report.error.includes(invalid),
    "解析后的 error 必须保留原始 id（中文 + emoji）"
  );
});

test("permissions --open --json darwin accessibility: opened true、notes、单条 JSON 且只用注入的打开器", async () => {
  const calls: string[] = [];
  const lines: string[] = [];
  const code = await runPermissionsCommand({
    json: true,
    platform: "darwin",
    open: "accessibility",
    out: (line) => lines.push(line),
    openSettings: async (url) => { calls.push(url); },
  });

  assert.equal(code, 0);
  assert.equal(lines.length, 1, "JSON 模式必须恰好一条 JSON");
  const report = JSON.parse(lines[0]);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.equal(report.opened, true);
  assert.ok(Array.isArray(report.notes) && report.notes.length > 0, "成功结果必须带 notes");
  for (const note of report.notes) assert.equal(typeof note, "string");
  assert.match(report.notes.join("\n"), /辅助功能|accessibility/i);
  assert.deepEqual(calls, [DEEPLINKS.accessibility], "必须用注入器打开辅助功能面板 URL");
});

test("permissions --open --json darwin: 注入的打开失败 → opened false / exit 1 / error 保留原文", async () => {
  const failure = "injected open failure: 系统设置不可用 🚫";
  const lines: string[] = [];
  const code = await runPermissionsCommand({
    json: true,
    platform: "darwin",
    open: "accessibility",
    out: (line) => lines.push(line),
    openSettings: async () => { throw new Error(failure); },
  });

  assert.equal(code, 1);
  assert.equal(lines.length, 1, "失败时也只能输出一条 JSON");
  const report = JSON.parse(lines[0]);
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  assert.equal(report.opened, false);
  assert.ok(
    typeof report.error === "string" && report.error.includes(failure),
    "error 必须保留注入的失败原文"
  );
});

test("permissions --open 的可用 id 列表覆盖五项", () => {
  assert.deepEqual([...OPENABLE_IDS], [
    "accessibility",
    "screen-recording",
    "microphone",
    "speech",
    "input-monitoring",
  ]);
});
