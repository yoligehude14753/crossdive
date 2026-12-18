/**
 * Protocol tests for the Windows driver.
 *
 * Tests use a simulated JSON-lines helper and a one-shot accessibility probe.
 * Windows hosts also exercise the native read-only probe.
 *
 * Run: node --import tsx --test tests/windows-protocol.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { WindowsDriver, WindowsHelperError, type WindowsDriverOptions } from "../src/drivers/windows.js";
import { formatElementOutline } from "../src/contracts.js";
import { EmergencyStop } from "../src/runtime/stop.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, "fixtures", "fake-win-helper.mjs");

/**
 * Minimal fake child with lifecycle modes:
 *   pre-ping-exit       first launch emits `ready` then exits without answering ping
 *   broken-stdin        first launch answers ping but never answers screenshot
 *   crash-on-screenshot every launch answers ping, then exits on screenshot
 * Every launch and command is appended to a temp log so tests can count
 * spawns and prove that a failed request is never replayed.
 */
const LIFECYCLE_HELPER = String.raw`
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env.FAKE_MODE ?? "healthy";
const launchLog = process.env.FAKE_LAUNCH_LOG;
const commandLog = process.env.FAKE_COMMAND_LOG;

let launch = 1;
try {
  launch = readFileSync(launchLog, "utf8").split("\n").filter(Boolean).length + 1;
} catch {}
appendFileSync(launchLog, "start\n");

const emit = (payload) => process.stdout.write(JSON.stringify(payload) + "\n");

if (mode === "pre-ping-exit" && launch === 1) {
  // A ready event is not a handshake: exit before the ping is answered.
  emit({ event: "ready", detail: "ready but not handshaken" });
  process.stdin.once("data", () => process.exit(7));
} else {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let req;
    try { req = JSON.parse(line); } catch { return; }
    const id = String(req.id ?? "0");
    const cmd = String(req.cmd ?? "");
    if (commandLog) appendFileSync(commandLog, launch + ":" + cmd + "\n");

    if (cmd === "ping") {
      emit({ event: "ready", detail: "fake helper ready" });
      emit({ id, ok: true, result: {
        name: "crossdive-win-helper", version: "test", sessionId: 1, interactive: true,
        screen: { left: 0, top: 0, width: 1000, height: 800 },
        foreground: { hwnd: 424242, title: "Fake", class: "Fake", pid: 4242, process: "Demo" },
      }});
      return;
    }
    if (cmd === "screen") {
      emit({ id, ok: true, result: {
        app: "Demo", windowTitle: "Fake", windowClass: "Fake", hwnd: 424242, pid: 4242,
        width: 1000, height: 800, sessionId: 1, focusId: "uia:runtime:424242:1",
        elements: [{ id: 0, role: "Window", label: "Fake", x: 500, y: 500, bounds: [0, 0, 1000, 800] }],
      }});
      return;
    }
    if (cmd === "screenshot") {
      emit({ event: "log", detail: "screenshot-received" });
      if (mode === "broken-stdin" && launch === 1) return;
      if (mode === "crash-on-screenshot") process.exit(3);
      emit({ id, ok: true, result: {
        base64: "ZmFrZQ==", mimeType: "image/jpeg", width: 1000, height: 800,
        logicalWidth: 1000, logicalHeight: 800,
      }});
      return;
    }
    if (cmd === "shutdown") {
      emit({ id, ok: true, result: { bye: true } });
      setTimeout(() => process.exit(0), 5);
      return;
    }
    emit({ id, ok: false, error: "unknown cmd: " + cmd, code: "unknown_command" });
  });
}
`;

interface LifecycleHelper {
  dir: string;
  helper: string;
  launchLog: string;
  commandLog: string;
}

function makeLifecycleHelper(mode: string): LifecycleHelper {
  const dir = mkdtempSync(path.join(os.tmpdir(), "crossdive-win-lifecycle-"));
  const helper = path.join(dir, "fake-lifecycle-helper.mjs");
  writeFileSync(helper, LIFECYCLE_HELPER, "utf8");
  return {
    dir,
    helper,
    launchLog: path.join(dir, "launches.log"),
    commandLog: path.join(dir, "commands.log"),
  };
}

function makeLifecycleDriver(fixture: LifecycleHelper, mode: string): WindowsDriver {
  return new WindowsDriver({
    launch: {
      command: process.execPath,
      args: [fixture.helper],
      env: { FAKE_MODE: mode, FAKE_LAUNCH_LOG: fixture.launchLog, FAKE_COMMAND_LOG: fixture.commandLog },
    },
    requestTimeoutMs: 4000,
    screenTimeoutMs: 4000,
    logger: () => undefined,
  });
}

function logLines(file: string): string[] {
  try {
    return readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

interface LoggedCommand {
  cmd: string;
  expectedWindowId: string | null;
  expectedFocusId: string | null;
}

function makeCommandLog(): { dir: string; file: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "crossdive-win-commands-"));
  return { dir, file: path.join(dir, "commands.log") };
}

function loggedCommands(file: string): LoggedCommand[] {
  return logLines(file).map((line) => JSON.parse(line) as LoggedCommand);
}

function focusIdOf(state: { focusId?: unknown }): string | undefined {
  return typeof state.focusId === "string" && state.focusId.length > 0 ? state.focusId : undefined;
}

function waitForOutput(child: ChildProcess, needle: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onData = (chunk: string | Buffer) => {
      if (!String(chunk).includes(needle)) return;
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      resolve();
    };
    const timer = setTimeout(() => {
      child.stdout?.off("data", onData);
      reject(new Error(`helper never emitted ${needle}`));
    }, 2000);
    if (!child.stdout) {
      clearTimeout(timer);
      reject(new Error("helper has no stdout"));
      return;
    }
    child.stdout.on("data", onData);
  });
}

function makeDriver(
  env: Record<string, string> = {},
  options: Partial<WindowsDriverOptions> = {}
): WindowsDriver {
  return new WindowsDriver({
    launch: { command: process.execPath, args: [FIXTURE], env },
    requestTimeoutMs: 4000,
    screenTimeoutMs: 4000,
    logger: () => undefined,
    ...options,
  });
}

async function withDriver<T>(
  fn: (driver: WindowsDriver) => Promise<T>,
  env: Record<string, string> = {},
  options: Partial<WindowsDriverOptions> = {}
): Promise<T> {
  const driver = makeDriver(env, options);
  try {
    return await fn(driver);
  } finally {
    await driver.dispose();
  }
}

test("permissions: one-shot accessibility checks report capability, denial and session loss without booting the helper", async () => {
  const probe = `
    if (process.argv[1] !== '-CheckAccessibility') process.exit(17);
    process.stdout.write(process.env.PROBE_RESULT);
  `;
  for (const result of [
    { status: "available" },
    { status: "permission-denied", note: "permission-denied: higher integrity level (UIPI)" },
    { status: "unavailable", note: "unavailable: no active desktop" },
    { status: "unavailable", note: "unavailable: [session-zero] Session 0", reason: "session-zero" },
    { status: "unknown" },
  ]) {
    const driver = makeDriver({}, {
      launch: { command: process.execPath, args: ["-e", probe, "--"], env: { PROBE_RESULT: JSON.stringify(result) } },
    });
    if (result.status === "unknown") {
      await assert.rejects(driver.checkPermission("accessibility"), /Invalid Windows accessibility response/);
    } else {
      assert.deepEqual(await driver.checkPermission("accessibility"), result);
    }
    assert.equal(driver["child"], undefined);
  }
});

test("permissions: inaccessible and legacy desktop-root fallback results discard stale controls and images", async () => {
  await withDriver(async (driver) => {
    const request = driver["request"].bind(driver);
    for (const [note, expected] of [
      ["permission-denied: access denied", /^permission-denied:/],
      ["unavailable: no input desktop", /^unavailable:/],
      ["no foreground window in this session; tree walked from the desktop root", /^unavailable:/],
    ] as const) {
      driver["request"] = request;
      await driver.getScreenState("desktop");
      assert.ok(driver.elementCacheSize > 0);
      driver["request"] = (async () => ({
        width: 800, height: 600, note, windowTitle: "Desktop", imageBase64: "stale",
        elements: [{ id: 1, role: "button", label: "stale" }],
      })) as typeof driver["request"];
      const state = await driver.getScreenState("desktop");
      assert.match(state.note ?? "", expected);
      assert.equal(state.windowTitle, undefined);
      assert.equal(state.screenshotBase64, undefined);
      assert.deepEqual(state.elements, []);
      assert.equal(driver.elementCacheSize, 0);
    }
  });
});

test("permissions: native PowerShell probe returns a foreground status", { skip: process.platform !== "win32" }, async () => {
  const result = await new WindowsDriver().checkPermission("accessibility");
  assert.ok(["available", "permission-denied", "unavailable"].includes(result.status));
  if (result.status !== "available") assert.ok(result.note?.startsWith(`${result.status}:`));
});

/* ------------------------------------------------------------------ *
 * Framing
 * ------------------------------------------------------------------ */

test("framing: two protocol messages emitted in one stdout chunk are both handled", async () => {
  await withDriver(async (driver) => {
    const ping = await driver.describe();
    assert.equal(ping.name, "crossdive-win-helper");
    assert.equal(ping.sessionId, 1);
    // The `ready` event shared the same stdout write as the ping response.
    assert.equal(driver.lastHelperEvent?.event, "ready");
    assert.deepEqual(driver.screenBounds, { left: 0, top: 0, width: 2000, height: 1000 });
  });
});

test("framing: a response split across three writes is reassembled", async () => {
  await withDriver(async (driver) => {
    const state = await driver.getScreenState("desktop");
    assert.equal(state.kind, "desktop");
    assert.equal(state.deviceId, "desktop:windows");
    assert.equal(state.width, 2000);
    assert.equal(state.height, 1000);
    assert.equal(state.windowTitle, "Fake Win11 App");
    assert.equal(state.windowId, "4242:424242");
    assert.equal(state.activeApp, "Demo");
    assert.equal(state.elements.length, 4);
    assert.equal(state.elementSummary.split("\n").length, 4);
    assert.ok(state.elementSummary.includes("\u641C\u7D22"), "summary keeps the raw zh-CN label");
    // The helper's own summary is forwarded verbatim ...
    assert.ok(state.elementSummary.startsWith("[0] Window \"Demo window\""));
    // ... and the contracts formatter reproduces the same shape (value column included).
    assert.ok(formatElementOutline(state.elements).includes('val="hello"'), "value column survives normalization");
  });
});

/* ------------------------------------------------------------------ *
 * Request id pairing
 * ------------------------------------------------------------------ */

test("ids: concurrent requests resolve to their own responses even when they reorder", async () => {
  await withDriver(
    async (driver) => {
      // screenshot answers 120 ms later than the click chain that follows it.
      const screenshot = driver.takeScreenshot("desktop");
      const click = driver.click("desktop", { x: 250, y: 100, label: "search" });
      const [shot, clicked] = await Promise.all([screenshot, click]);

      assert.equal(shot.mimeType, "image/jpeg");
      assert.equal(shot.logicalWidth, 2000);
      assert.equal(shot.logicalHeight, 1000);
      assert.equal(shot.width, 1280);

      assert.equal(clicked.ok, true);
      assert.equal(clicked.data?.verification, "focus-changed");
      assert.equal(clicked.action, "click");
      assert.deepEqual(clicked.coords, { x: 250, y: 100, px: 500, py: 100 });
    },
    { FAKE_SHOT_DELAY: "120", FAKE_CLICK_VERIFICATION: "focus-changed" }
  );
});

/* ------------------------------------------------------------------ *
 * Timeout
 * ------------------------------------------------------------------ */

test("click: missing or unchanged UIA observations cannot confirm a click", async () => {
  for (const verification of [undefined, "unchanged", "unavailable", "content-changed"]) {
    await withDriver(async driver => {
      await driver.getScreenState("desktop");
      const clicked = await driver.click("desktop", { elementId: 1 });
      assert.equal(clicked.ok, verification === "content-changed");
      assert.equal(clicked.data?.verification, verification ?? "unavailable");
      assert.equal(driver.elementCacheSize, 0);
      if (!clicked.ok) assert.match(clicked.message, /未确认.*不要自动重复/);
    }, verification ? { FAKE_CLICK_VERIFICATION: verification } : {});
  }
});

test("input: a stored window id or title that no longer matches stops every input", async () => {
  await withDriver(async driver => {
    const state = await driver.getScreenState("desktop");
    const focusId = focusIdOf(state);
    assert.ok(focusId, "screen must expose the observed focus for type");
    for (const [id, title] of [["4242:8", "Fake Win11 App"], ["4242:424242", "Other tab"]]) {
      driver.expectWindow(id, title, focusId);
      for (const input of [
        () => driver.keyPress("desktop", "enter"),
        () => driver.typeText("desktop", "test"),
        () => driver.click("desktop", { elementId: 1 }),
        () => driver.scroll("desktop", { direction: "down" }),
      ]) {
        await assert.rejects(input, (err: unknown) => err instanceof WindowsHelperError && err.helperCode === "foreground-changed");
      }
    }
  });
});

test("focus: screen exposes a focusId and type binds exact UTF-16 Unicode to it", async () => {
  const log = makeCommandLog();
  const text = "CrossDive \u4E2D\u6587\u8F93\u5165 \u2705 \u{1F680}";
  try {
    await withDriver(async (driver) => {
      const state = await driver.getScreenState("desktop");
      const focusId = focusIdOf(state);
      assert.ok(focusId, "successful screen must expose a nonempty focusId");
      assert.equal(state.windowId, "4242:424242");

      const typed = await driver.typeText("desktop", text, { pressEnter: true });
      assert.equal(typed.ok, true);
      assert.equal(typed.action, "type");
      assert.equal(typed.data?.chars, text.length, "chars are UTF-16 code units");
      assert.equal(typed.data?.length, text.length, "length is UTF-16 code units");
      assert.equal(typed.data?.verification, "content-changed");
      assert.equal(typed.data?.pressEnter, true);
      assert.match(typed.message, /KEYEVENTF_UNICODE/);
      assert.match(typed.message, /\+ Enter/);

      const types = loggedCommands(log.file).filter((command) => command.cmd === "type");
      assert.equal(types.length, 1);
      assert.equal(types[0].expectedWindowId, state.windowId);
      assert.equal(types[0].expectedFocusId, focusId);
    }, { FAKE_COMMAND_LOG: log.file });
  } finally {
    rmSync(log.dir, { recursive: true, force: true });
  }
});

test("focus: type rejects when only ping or a focusless screen was observed", async () => {
  // A ping reports a foreground window but never observes UIA focus.
  {
    const log = makeCommandLog();
    try {
      await withDriver(async (driver) => {
        await driver.describe();
        await assert.rejects(
          driver.typeText("desktop", "no focus"),
          (err: unknown) => err instanceof WindowsHelperError && /focus|Read the target window again/i.test(err.message)
        );
        assert.deepEqual(loggedCommands(log.file).map((command) => command.cmd), ["ping"]);
      }, { FAKE_COMMAND_LOG: log.file });
    } finally {
      rmSync(log.dir, { recursive: true, force: true });
    }
  }

  // A screen read without a UIA focus cannot authorize typing either.
  {
    const log = makeCommandLog();
    try {
      await withDriver(async (driver) => {
        const state = await driver.getScreenState("desktop");
        assert.equal(focusIdOf(state), undefined);
        await assert.rejects(
          driver.typeText("desktop", "no focus"),
          (err: unknown) => err instanceof WindowsHelperError && /focus|Read the target window again/i.test(err.message)
        );
        assert.deepEqual(loggedCommands(log.file).map((command) => command.cmd), ["ping", "screen"]);
      }, { FAKE_COMMAND_LOG: log.file, FAKE_NO_FOCUS: "1" });
    } finally {
      rmSync(log.dir, { recursive: true, force: true });
    }
  }
});

test("focus: a stale focus inside the same hwnd is refused and never replayed", async () => {
  const log = makeCommandLog();
  try {
    await withDriver(async (driver) => {
      const state = await driver.getScreenState("desktop");
      const focusId = focusIdOf(state);
      assert.ok(focusId);
      await assert.rejects(
        driver.typeText("desktop", "stale"),
        (err: unknown) => err instanceof WindowsHelperError && err.helperCode === "focus-changed"
      );
      const types = loggedCommands(log.file).filter((command) => command.cmd === "type");
      assert.equal(types.length, 1, "the refused request is not replayed");
      assert.equal(types[0].expectedWindowId, state.windowId);
      assert.equal(types[0].expectedFocusId, focusId);
    }, { FAKE_COMMAND_LOG: log.file, FAKE_STALE_FOCUS_AFTER_SCREEN: "1" });
  } finally {
    rmSync(log.dir, { recursive: true, force: true });
  }
});

test("type: missing verification, short UTF-16 counts or a mismatched pressEnter never confirm", async () => {
  const cases = [
    { name: "missing verification", env: { FAKE_TYPE_VERIFICATION: "none" } },
    { name: "short chars", env: { FAKE_TYPE_CHARS: "short" } },
    { name: "short length", env: { FAKE_TYPE_LENGTH: "short" } },
    { name: "pressEnter mismatch", env: { FAKE_TYPE_PRESS_ENTER: "flip" } },
  ] as const;
  for (const item of cases) {
    const log = makeCommandLog();
    try {
      await withDriver(async (driver) => {
        const state = await driver.getScreenState("desktop");
        const focusId = focusIdOf(state);
        assert.ok(focusId);
        const typed = await driver.typeText("desktop", "abc\u{1F680}", { pressEnter: true });
        assert.equal(typed.ok, false, `${item.name}: type must not confirm`);
        assert.match(typed.message, /未能确认精确文本|未确认/);
        const types = loggedCommands(log.file).filter((command) => command.cmd === "type");
        assert.equal(types.length, 1, `${item.name}: failed input is never replayed`);
        assert.equal(types[0].expectedFocusId, focusId);
      }, { FAKE_COMMAND_LOG: log.file, ...item.env });
    } finally {
      rmSync(log.dir, { recursive: true, force: true });
    }
  }
});

test("timeout: startup distinguishes missing ready from missing handshake and releases a silent helper", async () => {
  for (const ready of [false, true]) {
    const script = `${ready ? 'console.log(JSON.stringify({event:"ready"}));' : ''}process.stdin.resume()`;
    const launch = { command: process.execPath, args: ["-e", script] };
    const driver = makeDriver({}, { launch, screenTimeoutMs: 500 });
    try {
      const first = driver.getScreenState("desktop");
      const child = driver["child"];
      await assert.rejects(first, (err: unknown) => err instanceof WindowsHelperError &&
        err.code === "timeout" && err.cmd === "ping" && err.message.includes(ready ? "握手响应" : "未报告就绪"));
      assert.equal(child?.killed, true);
      assert.equal(driver["child"], undefined);
      await assert.rejects(driver.keyPress("desktop", "enter"), /Read the target window again/);
      launch.args = [FIXTURE];
      const state = await driver.getScreenState("desktop");
      assert.equal(state.windowId, "4242:424242");
      assert.equal(driver["restarts"], 0);
    } finally {
      await driver.dispose();
    }
  }
});

test("timeout: a failed read blocks input until a successful read reestablishes the target", async () => {
  const driver = makeDriver({ FAKE_SILENT_SCREEN: "once" }, { screenTimeoutMs: 200, requestTimeoutMs: 4000 });
  try {
    await assert.rejects(
      () => driver.getScreenState("desktop"),
      (err: unknown) =>
        err instanceof WindowsHelperError && err.code === "timeout" && err.cmd === "screen" && /200ms/.test(err.message)
    );
    await assert.rejects(driver.keyPress("desktop", "ctrl+c"), /Read the target window again/);
    assert.equal(driver.elementCacheSize, 0);
    const state = await driver.getScreenState("desktop");
    assert.equal(state.windowId, "4242:424242");
    const pressed = await driver.keyPress("desktop", "ctrl+c");
    assert.equal(pressed.ok, true);
    assert.equal(pressed.action, "key");
  } finally {
    await driver.dispose();
  }
});

test("errors: helper ok:false surfaces as helper_error with the helper code", async () => {
  await withDriver(async (driver) => {
    await assert.rejects(
      () => driver.keyPress("desktop", "ctrl+c").then(() => driver["request"]("nope", {})),
      (err: unknown) => err instanceof WindowsHelperError && err.code === "helper_error" && err.helperCode === "unknown_command"
    );
  });
});

/* ------------------------------------------------------------------ *
 * Geometry
 * ------------------------------------------------------------------ */

test("geometry: normalized coordinates map to physical pixels, origin included", async () => {
  await withDriver(async (driver) => {
    await driver.describe();
    assert.deepEqual(driver.toPixels(500, 500), { px: 1000, py: 500 });
    assert.deepEqual(driver.toPixels(0, 0), { px: 0, py: 0 });
    assert.deepEqual(driver.toPixels(1000, 1000), { px: 1999, py: 999 });
    assert.deepEqual(driver.toNorm(1000, 500), { x: 500, y: 500 });
    assert.deepEqual(driver.toNorm(0, 0), { x: 0, y: 0 });

    // The helper reports parity pixels back; the last pixel sits at 999/1000.
    const clicked = await driver.click("desktop", { x: 1000, y: 1000, label: "corner" });
    assert.deepEqual(clicked.coords, { x: 1000, y: 999, px: 1999, py: 999 });
  });
});

test("geometry: a monitor left of the primary keeps the negative virtual origin", async () => {
  await withDriver(
    async (driver) => {
      await driver.describe();
      assert.deepEqual(driver.screenBounds, { left: -1920, top: 0, width: 3840, height: 1080 });
      assert.deepEqual(driver.toPixels(0, 0), { px: -1920, py: 0 });
      assert.deepEqual(driver.toPixels(500, 500), { px: 0, py: 540 });
      assert.deepEqual(driver.toPixels(1000, 1000), { px: 1919, py: 1079 });

      const clicked = await driver.click("desktop", { x: 0, y: 0 });
      assert.equal(clicked.coords?.px, -1920);
      assert.equal(clicked.coords?.py, 0);
    },
    { FAKE_RECT: "-1920,0,3840,1080" }
  );
});

test("geometry: out-of-range input is clamped instead of thrown away", async () => {
  await withDriver(async (driver) => {
    await driver.describe();
    assert.deepEqual(driver.toPixels(-500, 4000), { px: 0, py: 999 });
    assert.deepEqual(driver.toNorm(-9999, 99999), { x: 0, y: 1000 });
  });
});

/* ------------------------------------------------------------------ *
 * elementId cache
 * ------------------------------------------------------------------ */

test("elements: click({elementId}) uses the cached normalized centre and label", async () => {
  await withDriver(async (driver) => {
    const state = await driver.getScreenState("desktop");
    assert.equal(driver.elementCacheSize, 4);

    const edit = state.elements[2];
    assert.equal(edit.role, "Edit");
    assert.equal(edit.value, "hello");
    assert.deepEqual(edit.bounds, [320, 80, 680, 120]);

    const clicked = await driver.click("desktop", { elementId: 2 });
    assert.deepEqual(clicked.coords, { x: 500, y: 100, px: 1000, py: 100 });
    assert.match(clicked.message, /Query/);

    // A stale id must be reported, never silently re-used.
    await assert.rejects(
      () => driver.click("desktop", { elementId: 99 }),
      (err: unknown) => err instanceof WindowsHelperError && err.code === "unknown_element"
    );
  });
});

/* ------------------------------------------------------------------ *
 * Esc / emergency stop
 * ------------------------------------------------------------------ */

test("events: emergency_stop reaches the injected EmergencyStop before the response", async () => {
  const stop = new EmergencyStop();
  const reasons: string[] = [];
  stop.onAbort((reason) => reasons.push(reason));

  const driver = makeDriver({}, { stop });
  try {
    const diagnostic = await driver.debugEsc({ injectEsc: true });
    assert.equal(diagnostic.fired, true);
    assert.equal(stop.isAborted, true);
    assert.equal(stop.abortReason, "esc_double_tap");
    assert.deepEqual(reasons, ["esc_double_tap"]);
    assert.equal(driver.lastHelperEvent?.event, "emergency_stop");
    assert.equal(driver.lastHelperEvent?.reason, "esc_double_tap");
  } finally {
    await driver.dispose();
  }
});

test("events: emergency_stop does not leak into the global stop when one is injected", async () => {
  const stop = new EmergencyStop();
  const driver = makeDriver({}, { stop });
  try {
    await driver.debugEsc();
    assert.equal(stop.isAborted, true);
  } finally {
    await driver.dispose();
  }
});

/* ------------------------------------------------------------------ *
 * Payload encoding
 * ------------------------------------------------------------------ */

test("payload: UTF-8 text (zh-CN + emoji) survives the pipe both ways", async () => {
  await withDriver(async (driver) => {
    // type is bound to the focus observed by a screen read, never to ping.
    await driver.getScreenState("desktop");
    const text = "CrossDive \u4E2D\u6587\u8F93\u5165 \u2705 \u{1F680}";
    const typed = await driver.typeText("desktop", text, { pressEnter: true });
    assert.equal(typed.ok, true);
    assert.match(typed.message, /KEYEVENTF_UNICODE/);
    assert.equal(typed.data?.unicode, true);

    const probe = await driver.selfTestType(text);
    assert.equal(probe.text, text);
    assert.equal(probe.received, text);
  });
});

/* ------------------------------------------------------------------ *
 * Overlay plumbing (the click path must flash and label first)
 * ------------------------------------------------------------------ */

test("overlay: click flashes a ripple and refreshes the status bar", async () => {
  await withDriver(async (driver) => {
    await driver.describe(); // boot (`ping`) first so the tap only sees the click path
    const calls: Array<{ cmd: string; params?: Record<string, unknown> }> = [];
    const original = driver["send"].bind(driver) as (
      cmd: string,
      params?: Record<string, unknown>,
      timeoutMs?: number
    ) => Promise<unknown>;
    driver["send"] = ((cmd: string, params?: Record<string, unknown>, timeoutMs?: number) => {
      calls.push({ cmd, params });
      return original(cmd, params, timeoutMs);
    }) as typeof driver["send"];

    await driver.click("desktop", { x: 250, y: 100, label: "search" });
    const order = calls.map((call) => call.cmd);
    assert.deepEqual(order, ["overlay_flash", "overlay_status", "click"]);
    assert.equal(calls[0].params?.label, "search");
    assert.equal(calls[1].params?.text, 'Clicking "search"');
  });
});

test("overlay: autoFlash can be disabled and hideOverlay still routes through", async () => {
  await withDriver(
    async (driver) => {
      await driver.describe(); // boot (`ping`) first so the tap only sees the click path
      const calls: string[] = [];
      const original = driver["send"].bind(driver) as (cmd: string, ...rest: unknown[]) => Promise<unknown>;
      driver["send"] = ((cmd: string, ...rest: unknown[]) => {
        calls.push(cmd);
        return original(cmd, ...rest);
      }) as typeof driver["send"];

      await driver.click("desktop", { x: 10, y: 10 });
      assert.deepEqual(calls, ["click"]);

      await driver.showOverlayStatus({ visible: true, text: "Working", subtext: "3 steps" });
      await driver.showOverlayStatus({ visible: false, text: "" });
      assert.ok(calls.includes("overlay_status"));
      assert.ok(calls.includes("overlay_hide"));
    },
    {},
    { autoFlash: false, updateStatusOnClick: false }
  );
});

/* ------------------------------------------------------------------ *
 * Platform guard + lifecycle
 * ------------------------------------------------------------------ */

test("platform: off win32 the driver reports online:false instead of throwing", async (t) => {
  if (process.platform === "win32") {
    t.skip("win32 host: the real helper path applies");
    return;
  }
  const driver = new WindowsDriver({ logger: () => undefined });
  try {
    assert.equal(driver.kind, "desktop");
    const devices = await driver.listDevices();
    assert.equal(devices.length, 1);
    assert.equal(devices[0].online, false);
    assert.equal(devices[0].id, "desktop:windows");
    assert.match(String(devices[0].details?.reason ?? ""), /win32/);
    await assert.rejects(
      () => driver.getScreenState("desktop"),
      (err: unknown) => err instanceof WindowsHelperError && err.code === "unsupported_platform"
    );
  } finally {
    await driver.dispose();
  }
});

test("lifecycle: a clean helper exit clears the force-kill timer instead of killing it later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const driver = makeDriver();
  try {
    await driver.listDevices(); // boot the fake helper
    const child = driver["child"];
    assert.ok(child);

    let kills = 0;
    const originalKill = child.kill.bind(child);
    child.kill = ((...args: Parameters<typeof child.kill>) => {
      kills += 1;
      return originalKill(...args);
    }) as typeof child.kill;

    await driver.dispose(); // the fake helper answers shutdown and exits cleanly
    assert.equal(child.exitCode, 0);

    // Fire any leaked force-kill timeout; the exited helper must not be killed.
    t.mock.timers.tick(1500);
    assert.equal(kills, 0);
  } finally {
    t.mock.timers.reset();
    await driver.dispose();
  }
});

test("lifecycle: listDevices reports the live session, dispose is idempotent", async () => {
  const driver = makeDriver();
  const devices = await driver.listDevices();
  assert.equal(devices[0].online, true);
  assert.equal(devices[0].width, 2000);
  assert.equal(devices[0].height, 1000);
  assert.ok(devices[0].capabilities.includes("overlay-click-through"));
  assert.equal((devices[0].details?.dpi as Record<string, unknown>)?.mode, "per_monitor_aware_v2");

  await driver.dispose();
  await driver.dispose();

  const afterDispose = await driver.listDevices();
  assert.equal(afterDispose[0].online, false);
  assert.match(String(afterDispose[0].details?.reason ?? ""), /disposed/);
});

/* ------------------------------------------------------------------ *
 * Child lifecycle: failed starts, stdin EPIPE, crash restart budget
 * ------------------------------------------------------------------ */

test("restart: an exit before the first accepted ping is not restarted; the next explicit read boots once", async () => {
  const fixture = makeLifecycleHelper("pre-ping-exit");
  const driver = makeLifecycleDriver(fixture, "pre-ping-exit");
  try {
    await assert.rejects(
      driver.describe(),
      (err: unknown) => err instanceof WindowsHelperError && err.code === "helper_gone"
    );
    // The `ready` event was seen, but only an accepted ping marks a handshake.
    assert.equal(driver["helperReady"], false);
    assert.equal(driver["restarts"], 0);
    assert.equal(driver["child"], undefined);
    assert.equal(logLines(fixture.launchLog).length, 1, "failed startup must not spawn a replacement");

    const state = await driver.getScreenState("desktop");
    assert.equal(state.windowId, "4242:424242");
    assert.equal(logLines(fixture.launchLog).length, 2, "the explicit read starts exactly one fresh child");
    assert.equal(driver["restarts"], 0, "a retry requested by the caller is not a crash restart");
  } finally {
    await driver.dispose();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("stdin: EPIPE after ping rejects pending work, retires only that child, and late errors cannot touch the fresh child", async () => {
  const fixture = makeLifecycleHelper("broken-stdin");
  const driver = makeLifecycleDriver(fixture, "broken-stdin");
  let first: ChildProcess;
  try {
    await driver.describe();
    first = driver["child"]!;
    assert.ok(first);
    assert.ok(first.stdin);

    const pending = driver.takeScreenshot("desktop");
    await waitForOutput(first, "screenshot-received");
    assert.equal(driver["pending"].size, 1);

    // Deterministic pipe failure: without an error listener this throws in the
    // test process itself (uncaught EPIPE).
    first.stdin!.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await assert.rejects(
      pending,
      (err: unknown) => err instanceof WindowsHelperError && err.code === "helper_gone"
    );

    assert.equal(driver["child"], undefined);
    assert.equal(driver["restarts"], 0, "a stdin failure is not a crash restart");
    assert.equal(first.killed, true, "only the failed child is terminated");
    assert.deepEqual(logLines(fixture.commandLog), ["1:ping", "1:screenshot"]);

    const fresh = await driver.getScreenState("desktop");
    assert.equal(fresh.windowId, "4242:424242");
    assert.equal(logLines(fixture.launchLog).length, 2);
    const second = driver["child"]!;
    assert.notEqual(second, first);
    assert.equal(second.killed, false);

    // A late error from the retired child must be consumed and must not reject
    // anything owned by the new child or kill it.
    first.stdin!.emit("error", Object.assign(new Error("late EPIPE"), { code: "EPIPE" }));
    const ping = await driver.describe();
    assert.equal(ping.name, "crossdive-win-helper");
    assert.equal(second.killed, false);
    assert.equal(logLines(fixture.launchLog).length, 2);
    // The failed screenshot was rejected, never replayed on either child.
    assert.equal(logLines(fixture.commandLog).filter((line) => line === "2:screenshot").length, 0);

    await driver.dispose();
    // Error listeners stay attached through disposal; emitting one afterwards
    // must not throw or emit an uncaught event.
    first.stdin!.emit("error", Object.assign(new Error("post-dispose EPIPE"), { code: "EPIPE" }));
  } finally {
    await driver.dispose();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("restart: an established runtime crash still gets exactly one restart and is never replayed", async () => {
  const fixture = makeLifecycleHelper("crash-on-screenshot");
  const driver = makeLifecycleDriver(fixture, "crash-on-screenshot");
  try {
    await driver.describe();
    await assert.rejects(
      driver.takeScreenshot("desktop"),
      (err: unknown) => err instanceof WindowsHelperError && err.code === "helper_gone"
    );
    assert.equal(driver["restarts"], 1);
    assert.equal(
      logLines(fixture.commandLog).filter((line) => line === "1:screenshot").length,
      1,
      "the submitted request was sent once before the crash"
    );

    // The restart answers a later explicit read, but the failed screenshot is
    // not replayed on it.
    const state = await driver.getScreenState("desktop");
    assert.equal(state.windowId, "4242:424242");
    assert.equal(logLines(fixture.launchLog).length, 2, "the established crash is restarted once");
    assert.equal(logLines(fixture.commandLog).filter((line) => line === "2:screenshot").length, 0);

    // The second established crash exhausts the one-restart budget.
    await assert.rejects(
      driver.takeScreenshot("desktop"),
      (err: unknown) => err instanceof WindowsHelperError && err.code === "helper_gone"
    );
    assert.equal(driver["restarts"], 1);
    assert.equal(logLines(fixture.launchLog).length, 2);
    assert.equal(driver["child"], undefined);
  } finally {
    await driver.dispose();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
