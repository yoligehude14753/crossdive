/**
 * `crossdive demo` — 30-second zero-config first-run experience.
 *
 * Flow (CONTRACT-CLI.md):
 *   real desktop overlay bar → two non-focus-stealing click ripples at safe
 *   coordinates → read-only accessibility tree (first 15 rows) → doctor summary
 *   → clean overlay teardown after 3 s.
 *
 * Hard rule: this command NEVER clicks, types or scrolls. Every driver call is
 * wrapped so a partially wired driver can only cost a printed warning.
 */

import type { DeviceDriver, ScreenState } from "../contracts.js";
import { createDriverSet } from "../drivers/registry.js";
import { runDoctor, formatDoctorCompact, type DoctorReport } from "./doctor.js";

export interface DemoOptions {
  /** HOME override forwarded to the skills check. */
  home?: string;
  /** Print live progress (default true). */
  log?: (line: string) => void;
  /** Overlay hold time before teardown (default 3000 ms). */
  holdMs?: number;
  /** Gap between the two demo ripples (default 700 ms). */
  rippleGapMs?: number;
  /** Network probe timeout for the embedded doctor (default 1000 ms). */
  probeTimeoutMs?: number;
}

export interface DemoResult {
  ok: boolean;
  overlayUsed: boolean;
  deviceId?: string;
  window?: string;
  elementCount: number;
  outline: string[];
  doctor: { ok: boolean; summary: string; checks: DoctorReport["checks"] };
  notes: string[];
}

// The helper renders the "· Esc×2 Stop" suffix itself, so keep this to the action label
// only — otherwise the pill reads "… Esc×2 to Stop · Esc×2 Stop".
const DEMO_TEXT = "CrossDive Demo";
const SAFE_POINTS: Array<[number, number]> = [
  [500, 500],
  [620, 420],
];

export async function runDemo(opts: DemoOptions = {}): Promise<DemoResult> {
  const log = opts.log ?? ((line: string) => process.stdout.write(line + "\n"));
  const holdMs = opts.holdMs ?? 3000;
  const gapMs = opts.rippleGapMs ?? 700;
  const notes: string[] = [];
  const result: DemoResult = {
    ok: true,
    overlayUsed: false,
    elementCount: 0,
    outline: [],
    doctor: { ok: false, summary: "", checks: [] },
    notes,
  };

  let registry: Awaited<ReturnType<typeof createDriverSet>> | undefined;
  let driver: DeviceDriver | undefined;
  try {
    registry = await createDriverSet();
    driver = registry.get("desktop");
  } catch (err) {
    notes.push(`createDriverSet 失败：${err instanceof Error ? err.message : String(err)}`);
  }

  const deviceId = driver ? await resolveDesktopDeviceId(driver) : undefined;

  if (!driver) {
    log("当前平台没有可用的桌面驱动 —— Overlay 与控件树演示已跳过");
    log("只读演示，不会执行任何点击或输入。");
  } else {
    result.overlayUsed = true;
    result.deviceId = deviceId;
    log(`演示设备: ${deviceId ?? "desktop"}`);
    await safely(notes, "showOverlayStatus", () =>
      driver?.showOverlayStatus?.({
        visible: true,
        text: DEMO_TEXT,
        subtext: "只读演示 · 不点击不输入",
      })
    );
    log(`Overlay: ${DEMO_TEXT}`);

    for (const [i, [x, y]] of SAFE_POINTS.entries()) {
      await safely(notes, `flashOverlayClick#${i + 1}`, () =>
        driver?.flashOverlayClick?.(x, y, `Demo ${i + 1}`)
      );
      log(`波纹 ${i + 1}/2 @(${x},${y})${i === 0 ? " · 700ms 后第二个" : ""}`);
      if (i === 0) await sleep(gapMs);
    }

    const state = await safelyValue<ScreenState | undefined>(notes, "getScreenState", () =>
      driver?.getScreenState(deviceId ?? "desktop", { includeImage: false })
    );
    if (state) {
      result.window = state.windowTitle ?? state.activeApp;
      result.elementCount = state.elements.length;
      const rows = state.elements.slice(0, 15);
      const outline =
        rows.length > 0
          ? rows.map(
              (el) =>
                `[${el.id}] ${el.role} "${truncate(el.label, 48)}" @(${el.x},${el.y})`
            )
          : ["(未读到控件树——无障碍权限可能未授予，可先跑 crossdive doctor)"];
      result.outline = outline;
      log(
        `控件树: ${result.window ?? "当前窗口"} · ${state.width}x${state.height} · 共 ${state.elements.length} 个元素（显示前 15）`
      );
      for (const line of outline) log("  " + line);
    }
  }

  const doctor = await runDoctor({
    timeoutMs: opts.probeTimeoutMs ?? 1000,
    home: opts.home,
  }).catch((err: unknown) => {
    notes.push(`doctor 失败：${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, checks: [] } as DoctorReport;
  });
  result.doctor = {
    ok: doctor.ok,
    summary: formatDoctorCompact(doctor),
    checks: doctor.checks,
  };
  log(result.doctor.summary);

  if (driver) {
    log(`Overlay 将在 ${Math.round(holdMs / 1000)} 秒后收起…`);
    await sleep(holdMs);
    await safely(notes, "hideOverlay", () => driver?.hideOverlay?.());
    log("Overlay 已收起。");
  }

  try {
    await registry?.dispose();
  } catch (err) {
    notes.push(`dispose 失败：${err instanceof Error ? err.message : String(err)}`);
  }

  for (const note of notes) log(`! ${note}`);
  result.ok = true;
  return result;
}

export function formatDemoReport(result: DemoResult): string {
  const lines: string[] = [];
  lines.push(
    `CrossDive demo · ${result.overlayUsed ? "Overlay 演示完成" : "未注册桌面驱动（跳过 Overlay）"}`
  );
  if (result.deviceId) lines.push(`设备: ${result.deviceId}`);
  lines.push(
    `控件树: ${result.window ?? "无"} · ${result.elementCount} 个元素（只读，未点击）`
  );
  lines.push(result.doctor.summary);
  return lines.join("\n");
}

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

async function resolveDesktopDeviceId(driver: DeviceDriver): Promise<string | undefined> {
  try {
    const devices = await driver.listDevices();
    return devices.find((d) => d.kind === "desktop" && d.online)?.id ?? devices[0]?.id;
  } catch {
    return undefined;
  }
}

async function safely(
  notes: string[],
  label: string,
  fn: () => Promise<unknown> | undefined
): Promise<void> {
  try {
    await fn();
  } catch (err) {
    notes.push(`${label} 失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function safelyValue<T>(
  notes: string[],
  label: string,
  fn: () => Promise<T> | undefined
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    notes.push(`${label} 失败：${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}
