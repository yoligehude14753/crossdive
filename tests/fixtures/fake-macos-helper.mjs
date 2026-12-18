#!/usr/bin/env node
/**
 * Fake macOS helper for tests — speaks the same JSON-lines protocol as
 * helpers/macos-helper.m so the driver can be exercised without AppKit.
 */
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    send({ id: "?", ok: false, error: "bad json" });
    return;
  }
  const { id, cmd, params = {} } = req;

  if (cmd === "type" && params.text === "@@STOP@@") {
    send({ event: "emergency_stop", reason: "esc_double_tap" });
    send({ id, ok: true, result: { ok: true, chars: 8 } });
    return;
  }

  switch (cmd) {
    case "ping":
      send({ id, ok: true, result: { pong: true, version: "0.1.0", screenWidth: 1000, screenHeight: 500 } });
      break;
    case "screen":
      send({
        id,
        ok: true,
        result: {
          activeApp: "FakeApp",
          windowTitle: "Fake Window",
          width: 1000,
          height: 500,
          elements: [
            { id: 1, role: "AXButton", label: "Search", x: 250, y: 100, bounds: [200, 50, 300, 150], clickable: true },
            { id: 2, role: "AXTextField", label: "Query", value: "hi", x: 750, y: 400, bounds: [600, 350, 900, 450], clickable: true, focused: true },
          ],
          ...(params.includeImage ? { screenshotBase64: "AAAA", screenshotMime: "image/jpeg", note: "fake" } : {}),
        },
      });
      break;
    case "screenshot":
      send({ id, ok: true, result: { base64: "AAAA", mimeType: "image/jpeg", width: 1000, height: 500, logicalWidth: 1000, logicalHeight: 500 } });
      break;
    case "click":
      send({ id, ok: true, result: { ok: true, px: params.px, py: params.py, clicks: params.double ? 2 : 1 } });
      break;
    case "scroll":
      send({ id, ok: true, result: { ok: true, direction: params.direction, amount: params.amount } });
      break;
    case "key":
      send({ id, ok: true, result: { ok: true, keys: params.keys } });
      break;
    case "overlay_status":
    case "overlay_flash":
    case "overlay_hide":
      send({ id, ok: true, result: { ok: true } });
      break;
    case "windows":
      send({ id, ok: true, result: { windows: [{ id: 1, title: "Fake Window", app: "FakeApp", focused: true }] } });
      break;
    case "shutdown":
      send({ id, ok: true, result: { ok: true } });
      setTimeout(() => process.exit(0), 10);
      break;
    case "fail":
      send({ id, ok: false, error: "boom", code: "cmd_failed" });
      break;
    default:
      send({ id, ok: false, error: `unknown cmd: ${cmd}` });
  }
});

rl.on("close", () => process.exit(0));
