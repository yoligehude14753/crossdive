#!/usr/bin/env node
/**
 * Fake Windows helper for tests/windows-protocol.test.ts.
 *
 * Speaks exactly the same JSON-lines protocol as helpers/win-helper.ps1 but is
 * written in Node so the protocol layer can be tested on any host. Every
 * behaviour the driver depends on is exercised here:
 *
 *   - the boot `ping` answers with a `ready` event AND the response inside one
 *     single stdout write (multi-message framing)
 *   - `screen` writes its response split across three writes (partial framing)
 *   - `screenshot` answers late so two concurrent requests come back out of order
 *   - `FAKE_SILENT_SCREEN=1` makes `screen` never answer (timeout path)
 *   - `debug_esc` pushes an unsolicited emergency_stop event first
 *   - `shutdown` answers and exits
 *
 * Env knobs:
 *   FAKE_RECT="left,top,width,height"   virtual desktop geometry (default 0,0,2000,1000)
 *   FAKE_SILENT_SCREEN=1|once           withhold every/first screen response
 *   FAKE_CLICK_VERIFICATION             evidence after the simulated click
 *   FAKE_SHOT_DELAY=120                 ms delay for `screenshot`
 *   FAKE_CRASH_ON=ping                  exit(3) on the first matching command
 *   FAKE_COMMAND_LOG                    append a JSON line per request (pairs/focus proof)
 *   FAKE_FOCUS_ID                       opaque screen focusId (default uia:runtime:424242:7)
 *   FAKE_NO_FOCUS=1                     `screen` omits focusId (unverifiable typing target)
 *   FAKE_STALE_FOCUS_AFTER_SCREEN=1     advance focus after the first screen, same hwnd
 *   FAKE_TYPE_VERIFICATION=none|...     type verification (none omits the field)
 *   FAKE_TYPE_CHARS=short|missing       corrupt/omit the entered UTF-16 unit count
 *   FAKE_TYPE_LENGTH=short|missing      corrupt/omit the requested UTF-16 length
 *   FAKE_TYPE_PRESS_ENTER=flip|missing  corrupt/omit the pressEnter echo
 */

import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [rx, ry, rw, rh] = (process.env.FAKE_RECT ?? "0,0,2000,1000")
  .split(",")
  .map((value) => Number(value.trim()));
const rect = { left: rx, top: ry, width: rw, height: rh };

let silentScreen = process.env.FAKE_SILENT_SCREEN;
const shotDelay = Number(process.env.FAKE_SHOT_DELAY ?? "0");
const crashOn = process.env.FAKE_CRASH_ON ?? "";
const commandLog = process.env.FAKE_COMMAND_LOG ?? "";
let crashed = false;

// The helper's current UIA focus. A screen read snapshots it into `focusId`;
// `type` must echo that exact value or the request is refused before injection.
let currentFocusId = process.env.FAKE_FOCUS_ID ?? "uia:runtime:424242:7";
let staleFocusPending = process.env.FAKE_STALE_FOCUS_AFTER_SCREEN === "1";

const originalWrite = process.stdout.write.bind(process.stdout);

function emit(payload) {
  originalWrite(JSON.stringify(payload) + "\n");
}

function respond(id, result) {
  emit({ id, ok: true, result });
}

function fail(id, error, code) {
  emit({ id, ok: false, error, code });
}

const ELEMENTS = [
  { id: 0, role: "Window", label: "Demo window", x: 500, y: 500, bounds: [0, 0, 1000, 1000], clickable: false, focused: false },
  { id: 1, role: "Button", label: "\u641C\u7D22", value: "", x: 250, y: 100, bounds: [200, 80, 300, 120], clickable: true, focused: false },
  { id: 2, role: "Edit", label: "Query", value: "hello", x: 500, y: 100, bounds: [320, 80, 680, 120], clickable: true, focused: true },
  { id: 3, role: "Button", label: "OK", x: 750, y: 900, bounds: [700, 880, 800, 920], clickable: true, focused: false },
];

const SUMMARY = ELEMENTS.map((el) => `[${el.id}] ${el.role} "${el.label}" @(${el.x},${el.y})`).join("\n");

function screenResult() {
  return {
    app: "Demo",
    windowTitle: "Fake Win11 App",
    windowClass: "FakeWindowClass",
    hwnd: 424242,
    pid: 4242,
    width: rect.width,
    height: rect.height,
    virtualLeft: rect.left,
    virtualTop: rect.top,
    sessionId: 1,
    dpi: 192,
    walker: "control",
    elementCount: ELEMENTS.length,
    elements: ELEMENTS,
    elementSummary: SUMMARY,
    ...(process.env.FAKE_NO_FOCUS === "1" ? {} : { focusId: currentFocusId }),
  };
}

function typeResult(params) {
  const text = typeof params.text === "string" ? params.text : "";
  // The native helper reports UTF-16 code units and skips CR while typing it,
  // but `length` stays the full requested string length.
  const chars = text.length - (text.match(/\r/g)?.length ?? 0);
  const requestedPressEnter = params.pressEnter === true;
  const result = {
    action: "type",
    verification: "content-changed",
    chars,
    length: text.length,
    pressEnter: requestedPressEnter,
    text,
    received: text,
  };

  const verification = process.env.FAKE_TYPE_VERIFICATION;
  if (verification === "none") delete result.verification;
  else if (verification) result.verification = verification;

  const charsMode = process.env.FAKE_TYPE_CHARS;
  if (charsMode === "short") result.chars = Math.max(0, chars - 1);
  else if (charsMode === "missing") delete result.chars;

  const lengthMode = process.env.FAKE_TYPE_LENGTH;
  if (lengthMode === "short") result.length = Math.max(0, text.length - 1);
  else if (lengthMode === "missing") delete result.length;

  const pressEnterMode = process.env.FAKE_TYPE_PRESS_ENTER;
  if (pressEnterMode === "flip") result.pressEnter = !requestedPressEnter;
  else if (pressEnterMode === "missing") delete result.pressEnter;

  return result;
}

function pingResult() {
  return {
    name: "crossdive-win-helper",
    version: "0.1.0",
    os: "windows",
    osVersion: "Microsoft Windows NT 10.0.22631.0",
    pid: process.pid,
    sessionId: 1,
    interactive: true,
    user: "FAKE\\tester",
    elevated: false,
    clr: "4.0.30319.42000",
    once: false,
    uptimeMs: 12,
    dpi: { setByHelper: true, setError: 0, mode: "per_monitor_aware_v2", systemDpi: 192, scalePercent: 200 },
    screen: rect,
    monitors: [{ device: "\\\\.\\DISPLAY1", primary: true, ...rect }],
    cursor: { px: rect.left + 10, py: rect.top + 10, x: 5, y: 10 },
    foreground: { hwnd: 424242, title: "Fake Win11 App", class: "FakeWindowClass", pid: 4242, process: "Demo" },
    overlay: {
      available: true,
      error: null,
      uiThreadId: 99,
      statusHwnd: 555001,
      statusExStyle: 134807720,
      statusFlags: {
        WS_EX_LAYERED: true,
        WS_EX_TRANSPARENT: true,
        WS_EX_TOPMOST: true,
        WS_EX_NOACTIVATE: true,
        WS_EX_TOOLWINDOW: true,
      },
    },
    escHook: { installed: true, error: null, handle: 7777, doubleTaps: 0, escSeenTotal: 0 },
  };
}

const rl = createInterface({ input: process.stdin });

rl.on("line", (line) => {
  if (line.trim().length === 0) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  const id = String(request.id ?? "0");
  const cmd = String(request.cmd ?? "");
  const params = request.params ?? {};

  if (commandLog) {
    appendFileSync(commandLog, JSON.stringify({
      cmd,
      expectedWindowId: typeof params.expectedWindowId === "string" ? params.expectedWindowId : null,
      expectedFocusId: typeof params.expectedFocusId === "string" ? params.expectedFocusId : null,
    }) + "\n");
  }

  if (crashOn && cmd === crashOn && !crashed) {
    crashed = true;
    process.exit(3);
  }

  switch (cmd) {
    case "ping": {
      // One stdout write containing TWO protocol messages: framing must split them.
      const payload =
        JSON.stringify({ event: "ready", detail: "fake helper ready" }) +
        "\n" +
        JSON.stringify({ id, ok: true, result: pingResult() }) +
        "\n";
      originalWrite(payload);
      break;
    }
    case "screen": {
      if (silentScreen === "1") return;
      if (silentScreen === "once") {
        silentScreen = undefined;
        return;
      }
      const text = JSON.stringify({ id, ok: true, result: screenResult() });
      const advanceFocus = staleFocusPending;
      staleFocusPending = false;
      const a = Math.floor(text.length / 3);
      const b = Math.floor((2 * text.length) / 3);
      originalWrite(text.slice(0, a));
      setTimeout(() => {
        originalWrite(text.slice(a, b));
        setTimeout(() => {
          originalWrite(text.slice(b) + "\n");
          // The screen response above still carries the old focusId; only a
          // later read observes the new one. The hwnd is unchanged.
          if (advanceFocus) currentFocusId = `${currentFocusId}-next`;
        }, 4);
      }, 4);
      break;
    }
    case "screenshot": {
      setTimeout(() => {
        respond(id, {
          base64: "ZmFrZS1qcGVn",
          mimeType: "image/jpeg",
          width: Math.min(1280, rect.width),
          height: Math.round((Math.min(1280, rect.width) / rect.width) * rect.height),
          logicalWidth: rect.width,
          logicalHeight: rect.height,
          blank: false,
          bytes: 9,
        });
      }, shotDelay);
      break;
    }
    case "type": {
      // Typing is bound to the focus observed by the latest screen read.
      if (typeof params.expectedFocusId !== "string" || params.expectedFocusId.length === 0) {
        fail(id, "type requires expectedFocusId from a fresh screen read", "focus-required");
        break;
      }
      if (params.expectedFocusId !== currentFocusId) {
        fail(id, "focus changed since the screen read (same hwnd)", "focus-changed");
        break;
      }
      if (params.expectedWindowId !== "4242:424242" || params.expectedWindowTitle !== "Fake Win11 App") {
        fail(id, "foreground window changed", "foreground-changed");
        break;
      }
      respond(id, typeResult(params));
      break;
    }
    case "click":
    case "move":
    case "drag":
    case "scroll":
    case "key":
    case "overlay_status":
    case "overlay_flash":
    case "overlay_hide":
    case "debug_type_probe": {
      if (["click", "scroll", "key"].includes(cmd) &&
          (params.expectedWindowId !== "4242:424242" || params.expectedWindowTitle !== "Fake Win11 App")) {
        fail(id, "foreground window changed", "foreground-changed");
        break;
      }
      respond(id, {
        action: cmd,
        verification: cmd === "click" ? process.env.FAKE_CLICK_VERIFICATION : undefined,
        px: params.px ?? null,
        py: params.py ?? null,
        x: params.px === undefined ? null : normX(params.px),
        y: params.py === undefined ? null : normY(params.py),
        button: params.button ?? null,
        double: params.double ?? null,
        label: params.label ?? null,
        text: params.text ?? null,
        chars: typeof params.text === "string" ? params.text.length : 0,
        keys: params.keys ?? null,
        vk: 13,
        direction: params.direction ?? null,
        amount: params.amount ?? null,
        visible: cmd === "overlay_status",
        received: params.text ?? null,
      });
      break;
    }
    case "debug_esc": {
      emit({ event: "emergency_stop", reason: "esc_double_tap", detail: "fake double tap" });
      respond(id, { fired: true, reason: "esc_double_tap", hookInstalled: true });
      break;
    }
    case "windows": {
      respond(id, {
        sessionId: 1,
        count: 1,
        foregroundHwnd: 424242,
        windows: [
          {
            hwnd: 424242,
            title: "Fake Win11 App",
            class: "FakeWindowClass",
            pid: 4242,
            process: "Demo",
            rectPx: [100, 100, 800, 600],
            center: [500, 400],
            minimized: false,
            enabled: true,
            foreground: true,
          },
        ],
      });
      break;
    }
    case "focus": {
      respond(id, { action: "focus", hwnd: 424242, verified: true });
      break;
    }
    case "shutdown": {
      respond(id, { bye: true });
      setTimeout(() => process.exit(0), 5);
      break;
    }
    default: {
      fail(id, `unknown cmd: ${cmd}`, "unknown_command");
    }
  }
});

function normX(px) {
  if (!Number.isFinite(px)) return null;
  return Math.max(0, Math.min(1000, Math.round(((px - rect.left) / rect.width) * 1000)));
}

function normY(py) {
  if (!Number.isFinite(py)) return null;
  return Math.max(0, Math.min(1000, Math.round(((py - rect.top) / rect.height) * 1000)));
}

process.stdin.on("end", () => setTimeout(() => process.exit(0), 20));
