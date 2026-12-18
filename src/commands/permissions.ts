/**
 * Check desktop access or open a macOS System Settings pane.
 * crossdive permissions [--json] [--check] [--only <id>] [--open <id>]
 * On Windows, --check (with or without --only accessibility) runs the read-only
 * foreground UI Automation probe; other ids are macOS-only and stay unverified.
 *
 * Why a second command next to `doctor`: `doctor` answers "is this machine
 * healthy?". This one answers "what do I click, in which order, who is it
 * granted to, and when does it take effect?" — one row per permission, in the
 * fixed order accessibility → screen recording → microphone → speech.
 *
 * Output contract (`--json`):
 *   { ok, exitCode, platform,
 *     items: [{ id, title, ok, scope, restartRequired, deeplink, fix }] }
 *
 * Exit codes: 0 granted or not applicable · 1 bad arguments or failed scoped
 * probe · 2 requested permission missing (default: accessibility / recording).
 */

import { stringifyCliJson } from "../contracts.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { PermissionsResult } from "../contracts.js";
import { MacOsDriver } from "../drivers/macos.js";
import { WindowsDriver, type WindowsAccessibility } from "../drivers/windows.js";
import { createDriverSet } from "../drivers/registry.js";
import { MACOS_DEEPLINKS } from "./doctor.js";

const execFileAsync = promisify(execFile);

export interface PermissionsCommandArgs {
  json?: boolean;
  open?: string;
  check?: boolean;
  only?: string;
  /** Override `process.platform` (tests). */
  platform?: NodeJS.Platform;
  /** Inject the TCC probe instead of spawning the macOS helper (tests). */
  checkPermissions?: (only?: PermissionId) => Promise<Partial<PermissionsResult> & { inputMonitoring?: boolean }>;
  /** Inject the settings launcher so tests never open a real pane. */
  openSettings?: (url: string) => Promise<void>;
  /** Sink for the human table / messages (tests). Defaults to stdout. */
  out?: (line: string) => void;
}

export type PermissionId =
  | "accessibility"
  | "screen-recording"
  | "microphone"
  | "speech"
  | "input-monitoring";

export interface PermissionItem {
  id: PermissionId;
  title: string;
  ok: boolean;
  /** Which app the user must tick in System Settings. */
  scope: string;
  /** New grant only applies after quitting and reopening that app. */
  restartRequired: boolean;
  /** `x-apple.systempreferences:...` pane URL. */
  deeplink: string;
  /** Copy-pasteable command that opens the pane. */
  fix: string;
  /** Extra one-liner (probe failure, degraded state). */
  note?: string;
}

export interface PermissionsReport {
  ok: boolean;
  exitCode: number;
  platform: NodeJS.Platform;
  items: PermissionItem[];
  windowsAccess?: WindowsAccessibility;
  error?: string;
  /** Non-macOS platform guidance (Windows UIPI / Linux X11 vs Wayland). */
  notes?: string[];
}

/** Required for the core loop: element tree + click, and screenshots. */
export const REQUIRED_PERMISSION_IDS: PermissionId[] = ["accessibility", "screen-recording"];

const SCOPE_TERMINAL = "启动 crossdive 的 App（Terminal / iTerm / 宿主）";
const SCOPE_NATIVE_VOICE =
  "启动 crossdive 的 App（Terminal / iTerm / 宿主）；native helper 弹窗主体可能是 CrossDive 助手";

/** Raw pane URLs (the `deeplink` JSON field + the table column). */
export const DEEPLINKS: Record<PermissionId, string> = {
  accessibility: MACOS_DEEPLINKS.accessibility.replace(/^open "|"$/g, ""),
  "screen-recording": MACOS_DEEPLINKS.screenRecording.replace(/^open "|"$/g, ""),
  "input-monitoring": MACOS_DEEPLINKS.inputMonitoring.replace(/^open "|"$/g, ""),
  microphone: MACOS_DEEPLINKS.microphone.replace(/^open "|"$/g, ""),
  speech: MACOS_DEEPLINKS.speech.replace(/^open "|"$/g, ""),
};

const TITLES: Record<PermissionId, string> = {
  accessibility: "辅助功能 Accessibility",
  "screen-recording": "屏幕录制 Screen Recording",
  "input-monitoring": "输入监控 Input Monitoring",
  microphone: "麦克风 Microphone",
  speech: "语音识别 Speech Recognition",
};

/** Fixed guiding order — one item at a time, verify, then the next. */
export const PERMISSION_ORDER: PermissionId[] = [
  "accessibility",
  "screen-recording",
  "microphone",
  "speech",
];

/** Every id `--open` accepts (the table order plus Input Monitoring). */
export const OPENABLE_IDS: PermissionId[] = [
  "accessibility",
  "screen-recording",
  "microphone",
  "speech",
  "input-monitoring",
];

/* ------------------------------------------------------------------ *
 * probe
 * ------------------------------------------------------------------ */

async function probeMacPermissions(): Promise<PermissionsResult> {
  let owned: Awaited<ReturnType<typeof createDriverSet>> | undefined;
  try {
    owned = await createDriverSet({ platform: "darwin" });
    const driver = owned.get("desktop") as
      | { checkPermissions?: () => Promise<PermissionsResult> }
      | undefined;
    if (!driver?.checkPermissions) {
      return {
        accessibility: false,
        screenRecording: false,
        hints: ["驱动未提供 checkPermissions()"],
      };
    }
    return await driver.checkPermissions();
  } catch (err) {
    return {
      accessibility: false,
      screenRecording: false,
      hints: [err instanceof Error ? err.message : String(err)],
    };
  } finally {
    if (owned) await owned.dispose().catch(() => {});
  }
}

/* ------------------------------------------------------------------ *
 * report
 * ------------------------------------------------------------------ */

const permissionField = {
  accessibility: "accessibility",
  "screen-recording": "screenRecording",
  microphone: "microphone",
  speech: "speechRecognition",
  "input-monitoring": "inputMonitoring",
} as const;

function windowsGuidance({ status, reason }: WindowsAccessibility): string {
  if (status === "available") return "前台窗口可通过 UI Automation 访问。请继续读取窗口，确认实际内容。";
  if (status === "permission-denied") return "前台窗口访问受限。请切换到普通权限窗口，或由本人完成受限操作。";
  switch (reason) {
    case "session-zero":
      return "当前进程位于 Session 0（SSH 或服务会话），无法访问用户桌面。请在目标用户的交互桌面中启动助手。";
    case "no-user":
      return "当前 Windows 会话没有用户登录。请先在目标机登录，再从该用户的桌面启动助手。";
    case "non-interactive":
      return "当前进程没有可用的交互会话。请在目标用户的桌面中启动助手。";
    case "secure-desktop":
      return "无法确认普通输入桌面可用，可能处于锁屏、待机或 UAC 安全桌面。请本人唤醒并解锁，或处理安全提示，再切回目标窗口。";
    case "no-window":
      return "没有可用的前台应用窗口。请将目标窗口还原并切到前台，再重新读屏。";
    case "foreground-changed":
      return "读取期间前台窗口发生变化。请切回目标窗口，等界面稳定后重新读屏。";
    case "uia-unavailable":
      return "无法通过 UI Automation 确认目标窗口。请将目标应用切到前台并重新读屏。";
    default:
      return "无法确认前台窗口的访问状态。请在目标用户的桌面检查当前窗口后重试。";
  }
}

export async function collectPermissions(
  opts: Pick<PermissionsCommandArgs, "platform" | "only" | "checkPermissions" | "check"> = {}
): Promise<PermissionsReport> {
  const platform = opts.platform ?? process.platform;
  const only = opts.only as PermissionId | undefined;
  const failed = (error: string): PermissionsReport => ({ ok: false, exitCode: 1, platform, items: [], error });
  if (only !== undefined && !OPENABLE_IDS.includes(only)) {
    return failed(`--only 需要有效的权限 id（${OPENABLE_IDS.join(" | ")}）`);
  }
  if (platform === "win32") {
    // Explicit --check without --only is the same read-only UIA probe as
    // --check --only accessibility. The remaining ids are macOS TCC grants.
    if (opts.check === true && only !== undefined && only !== "accessibility") {
      const error = `Windows 无法检查 macOS 专属权限「${only}」，本项未验证。`;
      return {
        ok: false,
        exitCode: 1,
        platform,
        items: [],
        error,
        notes: [error, "能检查的是前台窗口的 UI Automation 访问：crossdive permissions --check --only accessibility"],
      };
    }
    if (only === "accessibility" || (opts.check === true && only === undefined)) {
      let windowsAccess: WindowsAccessibility;
      try {
        windowsAccess = await new WindowsDriver().checkPermission("accessibility");
      } catch (err) {
        const error = `Windows 前台窗口检测失败，${err instanceof Error ? err.message : String(err)}`;
        return { ...failed(error), windowsAccess: { status: "unavailable", note: error } };
      }
      const { status } = windowsAccess;
      const exitCode = status === "available" ? 0 : status === "permission-denied" ? 2 : 1;
      return { ok: exitCode === 0, exitCode, platform, items: [], windowsAccess, notes: [windowsGuidance(windowsAccess)] };
    }
  }
  if (platform !== "darwin") {
    return {
      ok: true,
      exitCode: 0,
      platform,
      items: [],
      notes: platformNotes(platform),
    };
  }

  let perms: Partial<PermissionsResult> & { inputMonitoring?: boolean };
  if (only) {
    const field = permissionField[only];
    try {
      perms = opts.checkPermissions
        ? await opts.checkPermissions(only)
        : { [field]: await new MacOsDriver().checkPermission(only) };
      if (typeof perms[field] !== "boolean") return failed(`驱动未报告 ${only} 权限状态`);
    } catch (err) {
      return failed(`检测 ${only} 失败，${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    perms = await (opts.checkPermissions ?? probeMacPermissions)();
  }
  const probeError = perms.accessibility === false && perms.screenRecording === false
    ? perms.hints?.[0]
    : undefined;

  const items = (only ? [only] : PERMISSION_ORDER).map((id): PermissionItem => {
    const granted = perms[permissionField[id]];
    const ok = granted === true;
    return {
      id,
      title: TITLES[id],
      ok,
      scope: id === "microphone" || id === "speech" ? SCOPE_NATIVE_VOICE : SCOPE_TERMINAL,
      // A brand-new TCC grant for these two is only picked up by a fresh process.
      restartRequired: id === "accessibility" || id === "screen-recording",
      deeplink: DEEPLINKS[id],
      fix: `open "${DEEPLINKS[id]}"`,
      note:
        granted === undefined
          ? `驱动未报告该项${probeError ? `（${probeError}）` : ""}`
          : undefined,
    };
  });

  const requiredOk = items
    .filter((i) => only || REQUIRED_PERMISSION_IDS.includes(i.id))
    .every((i) => i.ok);
  return {
    ok: requiredOk,
    exitCode: requiredOk ? 0 : 2,
    platform,
    items,
  };
}

/** Windows UIPI / Linux X11-vs-Wayland: no TCC panes, different failure shapes. */
export function platformNotes(platform: NodeJS.Platform): string[] {
  if (platform === "win32") {
    return [
      "使用 crossdive permissions --check --only accessibility 检查前台窗口的 UI Automation 访问能力。",
      "Windows UIPI 可能限制对管理员窗口的操作。请切换到普通权限窗口或由本人完成受限操作。",
      "遇到锁屏或 UAC 安全桌面，请本人解锁或处理提示，回到交互桌面后重试。",
    ];
  }
  if (platform === "linux") {
    return [
      "Linux 没有 TCC 授权面板：X11 下读树用 AT-SPI，截图用 XGetImage，一般无需授权。",
      "X11：需要 DISPLAY 与 AT-SPI 总线（`dbus-run-session` 环境下最稳）；Wayland 下客户端拿不到全局控件树。",
      "Wayland：读树/输入走 XDG Desktop Portal 或 `ydotool`/`kdotool`（需要 root 或 input 组）；截图走 portal 的 ScreenCast，首次会弹系统选择框。",
      "容器/SSH 会话里没有会话总线时，控件树退化为空，截图返回全黑。",
    ];
  }
  return [`当前平台 ${platform} 没有 macOS 的 TCC 权限模型，无需逐项授权。`];
}

/* ------------------------------------------------------------------ *
 * rendering
 * ------------------------------------------------------------------ */

const CJK = /[\u1100-\u115f\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;

function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += CJK.test(ch) ? 2 : 1;
  return w;
}

function pad(s: string, width: number): string {
  const w = displayWidth(s);
  return w >= width ? s : s + " ".repeat(width - w);
}

export function formatPermissionsTable(report: PermissionsReport): string {
  if (report.error) return report.error;
  const lines: string[] = [];
  if (report.platform !== "darwin") {
    lines.push(`crossdive permissions · ${report.platform}`);
    if (report.windowsAccess) {
      const { status } = report.windowsAccess;
      lines.push(
        `UI Automation 前台窗口：${
          status === "available" ? "✓ 可访问" : status === "permission-denied" ? "✕ 受限" : "? 未验证"
        }`
      );
    }
    if (report.windowsAccess?.note) lines.push(report.windowsAccess.note);
    for (const note of report.notes ?? platformNotes(report.platform)) lines.push(`· ${note}`);
    return lines.join("\n");
  }
  if (report.items.length === 1) {
    const item = report.items[0];
    return item.ok
      ? `${item.title} ✓ 已授权`
      : `${item.title} ✕ 缺失\n授权对象为${item.scope}\n→ crossdive permissions --open ${item.id}`;
  }
  const header = ["序号", "名称", "状态", "授权对象", "生效条件", "深链"];
  const rows = report.items.map((item, i) => [
    String(i + 1),
    item.title,
    item.ok ? "✓ 已授权" : item.note ? `? 未报告` : "✕ 缺失",
    item.scope,
    item.restartRequired ? "需重启后生效" : "下一次调用即生效",
    item.deeplink,
  ]);
  const widths = header.map((h, c) =>
    Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r[c])))
  );
  const render = (cells: string[]) =>
    cells.map((cell, c) => pad(cell, widths[c])).join(" │ ").trimEnd();
  lines.push("macOS 权限顺序剧本（一次只改一项，改完等确认再跑同一条命令）");
  lines.push(
    "授权对象 = 启动 crossdive 的那个 App（Terminal / iTerm / 宿主），不是 crossdive 二进制；换终端或换签名都要重授权。"
  );
  lines.push(render(header));
  lines.push(widths.map((w) => "─".repeat(w)).join("─┼─"));
  for (const row of rows) lines.push(render(row));
  const missingRequired = report.items.filter(
    (i) => !i.ok && REQUIRED_PERMISSION_IDS.includes(i.id)
  );
  if (missingRequired.length > 0) {
    lines.push("");
    lines.push(
      `下一步：crossdive permissions --open ${missingRequired[0].id}   # 勾选「${missingRequired[0].scope}」→ 退出并重开该 App → 重跑 crossdive permissions`
    );
  } else {
    lines.push("");
    const missingOptional = report.items.filter((i) => !i.ok);
    lines.push(
      missingOptional.length > 0
        ? `必需项已就绪（辅助功能 + 屏幕录制）；✕ 的 ${missingOptional
            .map((i) => i.title)
            .join("、")} 只影响 crossdive voice → crossdive permissions --open ${missingOptional[0].id}`
        : "四项全部就绪。"
    );
  }
  return lines.join("\n");
}

/* ------------------------------------------------------------------ *
 * command
 * ------------------------------------------------------------------ */

export async function runPermissionsCommand(args: PermissionsCommandArgs = {}): Promise<number> {
  const out = args.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const platform = args.platform ?? process.platform;
  const json = args.json === true;
  const emit = (report: PermissionsReport & { opened?: boolean }) => out(stringifyCliJson(report, platform));

  if (args.open && args.only !== undefined) {
    const error = "--only 用于检查权限，不能与 --open 同时使用";
    if (json) emit({ ok: false, exitCode: 1, platform, items: [], opened: false, error });
    else out(error);
    return 1;
  }
  if (args.open) {
    const id = args.open as PermissionId;
    if (!OPENABLE_IDS.includes(id)) {
      const error = `权限 id 无效: ${args.open}（可用: ${OPENABLE_IDS.join(" | ")}）\n→ crossdive permissions --open ${OPENABLE_IDS[0]}`;
      if (json) emit({ ok: false, exitCode: 1, platform, items: [], opened: false, error });
      else out(error);
      return 1;
    }
    if (platform !== "darwin") {
      const notes = [`当前平台 ${platform} 不支持 --open，未打开设置。`, ...platformNotes(platform)];
      if (json) emit({ ok: true, exitCode: 0, platform, items: [], opened: false, notes });
      else for (const note of notes) out(`· ${note}`);
      return 0;
    }
    const cmd = `open "${DEEPLINKS[id]}"`;
    try {
      if (args.openSettings) await args.openSettings(DEEPLINKS[id]);
      else await execFileAsync("open", [DEEPLINKS[id]], { timeout: 5000 });
    } catch (err) {
      const error = `打开失败：${err instanceof Error ? err.message : String(err)}\n→ ${cmd}`;
      if (json) emit({ ok: false, exitCode: 1, platform, items: [], opened: false, error });
      else out(error);
      return 1;
    }
    const notes = [
      `已打开系统设置：${TITLES[id]}`,
      `授权对象：${id === "microphone" || id === "speech" ? SCOPE_NATIVE_VOICE : SCOPE_TERMINAL}`,
      id === "accessibility" || id === "screen-recording"
        ? `勾选后退出并重开这个 App，再跑 crossdive permissions --check --only ${id} 验收。`
        : "下一次调用即生效，无需重启。",
    ];
    if (json) emit({ ok: true, exitCode: 0, platform, items: [], opened: true, notes });
    else for (const note of notes) out(note);
    return 0;
  }

  const report = await collectPermissions({
    platform,
    only: args.only,
    check: args.check,
    checkPermissions: args.checkPermissions,
  });
  if (json) {
    emit(report);
  } else {
    out(formatPermissionsTable(report));
  }
  return report.exitCode;
}
