import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { screenReadStatus } from "../src/runtime/screen-read.js";
import {
  AndroidDriver,
  computeScaledSize,
  computeScrollGesture,
  findHelperDex,
  keyCodeFor,
  parseAdbDevices,
  parseUiXml,
  readJpegSize,
  readPngSize,
  virtualFocus,
  xmlToElements,
} from "../src/drivers/android.js";

const oldHome = process.env.CROSSDIVE_HOME;
const testHome = mkdtempSync(join(tmpdir(), "crossdive-android-driver-"));
process.env.CROSSDIVE_HOME = testHome;
after(() => {
  if (oldHome === undefined) delete process.env.CROSSDIVE_HOME;
  else process.env.CROSSDIVE_HOME = oldHome;
  rmSync(testHome, { recursive: true, force: true });
});

// Synthetic sample shaped like wireless debugging output (serials contain spaces and parens).
const DEVICES_OUTPUT = `List of devices attached
adb-01234567-demo (2)._adb-tls-connect._tcp\tdevice product:demo model:Pixel_8 device:demo transport_id:22
emulator-5554\tdevice product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:3
192.168.1.44:5555\toffline transport_id:9
R58M123ABC\tunauthorized usb:1-1 transport_id:5
`;

test("android: parses adb devices -l including serials with spaces", () => {
  const devices = parseAdbDevices(DEVICES_OUTPUT);
  assert.equal(devices.length, 4);
  assert.equal(devices[0].serial, "adb-01234567-demo (2)._adb-tls-connect._tcp");
  assert.equal(devices[0].state, "device");
  assert.equal(devices[0].model, "Pixel_8");
  assert.equal(devices[1].serial, "emulator-5554");
  assert.equal(devices[2].state, "offline");
  assert.equal(devices[3].state, "unauthorized");
});

const UI_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.android.settings" content-desc="" clickable="false" enabled="true" focused="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Network &amp; internet" resource-id="android:id/title" class="android.widget.TextView" content-desc="" clickable="true" enabled="true" focused="false" bounds="[48,300][700,400]" />
    <node index="1" text="" resource-id="" class="android.widget.ImageView" content-desc="Search settings" clickable="true" enabled="true" focused="false" bounds="[900,120][1040,260]" />
    <node index="2" text="" resource-id="" class="android.widget.Space" content-desc="" clickable="false" enabled="false" focused="false" bounds="[0,0][0,0]" />
    <node index="3" text="" resource-id="" class="android.widget.EditText" content-desc="" clickable="true" enabled="true" focused="true" bounds="[100,800][980,900]" />
  </node>
</hierarchy>`;

test("android: uiautomator XML becomes a numbered [0,1000] tree", () => {
  const nodes = parseUiXml(UI_XML);
  assert.equal(nodes.length, 5);
  const els = xmlToElements(nodes, 1080, 2400);
  // root FrameLayout (no label, not clickable) and the zero-size Space are dropped
  assert.equal(els.length, 3);
  assert.deepEqual(els.map((e) => e.id), [1, 2, 3]);
  assert.equal(els[0].role, "TextView");
  assert.equal(els[0].label, "Network & internet");
  assert.equal(els[0].clickable, true);
  assert.equal(els[1].label, "Search settings");
  // center of [900,120][1040,260] on 1080x2400
  assert.equal(els[1].x, 898);
  assert.equal(els[1].y, 79);
  assert.equal(els[2].focused, true);
  assert.equal(els[2].label, "(EditText)");
});

test("android: key names map to Android keycodes", () => {
  assert.equal(keyCodeFor("back"), 4);
  assert.equal(keyCodeFor("HOME"), 3);
  assert.equal(keyCodeFor("enter"), 66);
  assert.equal(keyCodeFor("right"), 22);
  assert.equal(keyCodeFor("66"), 66);
  assert.equal(keyCodeFor("nonsense"), undefined);
});

test("android: png size reader works on a real screencap header", () => {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(0x89504e47, 0);
  buf.writeUInt32BE(1080, 16);
  buf.writeUInt32BE(2400, 20);
  assert.deepEqual(readPngSize(buf), { width: 1080, height: 2400 });
  assert.equal(readPngSize(Buffer.from("not a png")), undefined);
});

test("android: jpeg size reader reads the SOF frame header", () => {
  const jpg = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, // APP0 (16 bytes)
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x07, 0xd0, 0x03, 0x84, 0x03, // SOF0: 8-bit, 2000 high, 900 wide, 3 comps
    0xff, 0xd9, // EOI
  ]);
  assert.deepEqual(readJpegSize(jpg), { width: 900, height: 2000 });
  assert.equal(readJpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), undefined);
  assert.equal(readJpegSize(Buffer.alloc(32)), undefined);
});

test("android: the shipped dex helper is present in the package", () => {
  const dex = findHelperDex();
  assert.ok(dex, "helpers/android-helper.dex must ship with the package");
  assert.match(String(dex).replace(/\\/g, "/"), /helpers\/android-helper\.dex$/);
});

test("android: never throws off-device; reports adb state honestly", async () => {
  const drv = new AndroidDriver();
  Object.assign(drv, { adb: async () => undefined });
  const devices = await drv.listDevices();
  assert.ok(devices.length >= 1);
  assert.equal(devices[0].kind, "android");
  if (devices[0].id === "android:none") {
    assert.equal(devices[0].online, false);
    assert.ok(devices[0].details?.error);
  }
});

/* ------------------------------------------------------------------ *
 * Mock helper (127.0.0.1:<ephemeral>) — no phone, no adb, no network egress
 * ------------------------------------------------------------------ */

type HelperCalls = { method: string; path: string; body: unknown }[];

interface MockOptions {
  frozen?: boolean;
  staleId?: boolean;
  displayId?: number;
  error?: string;
  status?: number;
  tree?: object;
  disconnectTree?: boolean;
}

async function startMockHelper(health: Record<string, unknown>, opts: MockOptions = {}): Promise<{
  port: number;
  calls: HelperCalls;
  close: () => Promise<void>;
}> {
  const calls: HelperCalls = [];
  let frame = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      const path = req.url ?? "/";
      calls.push({ method: req.method ?? "GET", path, body });
      if (path === "/tree" && opts.disconnectTree) {
        res.destroy();
        return;
      }
      if (path.startsWith("/screenshot")) {
        frame++;
        const data = Buffer.alloc(32);
        data.writeUInt32BE(0x89504e47, 0);
        data.writeUInt32BE(720, 16);
        data.writeUInt32BE(1600, 20);
        data[24] = opts.frozen ? 1 : frame;
        res.writeHead(200, { "content-type": "image/png", "X-Frame-Id": opts.staleId ? 1 : frame,
          "X-Display-Id": opts.displayId ?? 92 });
        res.end(data);
        return;
      }
      res.writeHead(req.method === "POST" ? opts.status ?? 200 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(path === "/health" ? health : path === "/tree" ? opts.tree :
        opts.error ? { ok: false, error: opts.error } : { ok: true, inputMode: "wait-for-result" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const MOCK_HEALTH = { ok: true, inputMode: "wait-for-result", version: "test", displayId: 92, width: 720, height: 1600, apiLevel: 35 };
const DEMO_SERIAL = "adb-01234567-demo (2)._adb-tls-connect._tcp";

function mockDriver(port: number, gate = "1", focus: string[] = []) {
  const driver = new AndroidDriver({ helperPort: port, serial: DEMO_SERIAL });
  const adbCalls: string[][] = [];
  Object.assign(driver, {
    adb: async () => "fake-adb",
    adbRun: async (serial: string | undefined, args: string[]) => {
      adbCalls.push(args);
      const cmd = args.join(" ");
      if (cmd === "devices -l") return { ok: true, stdout: `${DEMO_SERIAL}\tdevice model:K20\n` };
      assert.equal(serial, DEMO_SERIAL);
      if (cmd === "shell getprop persist.security.adbinput") return { ok: true, stdout: gate };
      if (cmd === "shell dumpsys input" || cmd === "shell dumpsys window displays") return { ok: true, stdout: focus.shift() ?? "" };
      return { ok: false, stderr: "unexpected adb command", stdout: "" };
    },
  });
  return { driver, adbCalls };
}

/* ------------------------------------------------------------------ *
 * scroll direction: "which content do I want to see", not "which way do I drag"
 * ------------------------------------------------------------------ */

test("android: scroll down drags the finger upwards (y1 > y2) and down shows later content", () => {
  const down = computeScrollGesture("down", 360, 800, 400);
  assert.equal(down.x1, 360);
  assert.equal(down.x2, 360);
  assert.ok(down.y1 > down.y2, `scroll down must start low and end high, got y1=${down.y1} y2=${down.y2}`);
  assert.deepEqual(down, { x1: 360, y1: 1000, x2: 360, y2: 600 });

  const up = computeScrollGesture("up", 360, 800, 400);
  assert.ok(up.y1 < up.y2, "scroll up must start high and end low");

  const right = computeScrollGesture("right", 360, 800, 400);
  assert.ok(right.x1 > right.x2, "scroll right drags right→left");
  const left = computeScrollGesture("left", 360, 800, 400);
  assert.ok(left.x1 < left.x2, "scroll left drags left→right");
});

/* ------------------------------------------------------------------ *
 * screenshot size bookkeeping (the 900x2712 bug)
 * ------------------------------------------------------------------ */

test("android: computeScaledSize keeps the aspect ratio and never invents a size", () => {
  // no cap / cap wider than the screenshot → untouched physical resolution
  assert.deepEqual(computeScaledSize(1080, 2400), { width: 1080, height: 2400 });
  assert.deepEqual(computeScaledSize(1080, 2400, 2000), { width: 1080, height: 2400 });
  assert.deepEqual(computeScaledSize(1080, 2400, 1080), { width: 1080, height: 2400 });
  // proportional downscale: height follows the PNG, never the old (stale) value
  assert.deepEqual(computeScaledSize(1080, 2400, 900), { width: 900, height: 2000 });
  assert.deepEqual(computeScaledSize(1220, 2712, 610), { width: 610, height: 1356 });
  // degenerate caps → no scaling, and a 0-height result is floored at 1
  assert.deepEqual(computeScaledSize(1080, 2400, 0), { width: 1080, height: 2400 });
  assert.deepEqual(computeScaledSize(1080, 2400, -100), { width: 1080, height: 2400 });
  assert.deepEqual(computeScaledSize(1080, 2400, Number.NaN), { width: 1080, height: 2400 });
  assert.deepEqual(computeScaledSize(0, 0, 900), { width: 0, height: 0 });
  assert.deepEqual(computeScaledSize(10000, 10, 100), { width: 100, height: 1 });
});

/* ------------------------------------------------------------------ *
 * B-layer routing
 * ------------------------------------------------------------------ */

test("android: long_press on the B layer POSTs /swipe at the pressed point", async () => {
  const mock = await startMockHelper(MOCK_HEALTH);
  try {
    const { driver: drv } = mockDriver(mock.port);
    const res = await drv.phoneAction("android", { action: "long_press", x1: 500, y1: 500 });
    assert.equal(res.ok, true);
    const swipe = mock.calls.find((c) => c.path === "/swipe");
    assert.ok(swipe, "long_press must go through the helper instead of the phone's main screen");
    assert.equal(swipe.method, "POST");
    assert.deepEqual(swipe.body, { x1: 360, y1: 800, x2: 360, y2: 800, durationMs: 700 });

    const custom = await drv.phoneAction("android", { action: "long_press", x1: 200, y1: 100, durationMs: 1200 });
    assert.equal(custom.ok, true);
    const swipes = mock.calls.filter((c) => c.path === "/swipe");
    assert.deepEqual(swipes[1].body, { x1: 144, y1: 160, x2: 144, y2: 160, durationMs: 1200 });
  } finally {
    await mock.close();
  }
});

test("android: scroll on the B layer sends the same direction the pure helper computes", async () => {
  const mock = await startMockHelper(MOCK_HEALTH);
  try {
    const { driver: drv } = mockDriver(mock.port);
    const res = await drv.scroll("android", { direction: "down", amount: 1 });
    assert.equal(res.ok, true);
    const swipe = mock.calls.find((c) => c.path === "/swipe");
    assert.ok(swipe);
    const body = swipe.body as { x1: number; y1: number; x2: number; y2: number };
    assert.equal(body.x1, body.x2);
    assert.ok(body.y1 > body.y2, `scroll down must drag upwards, got ${JSON.stringify(body)}`);
  } finally {
    await mock.close();
  }
});

test("android: MIUI gate blocks background startup and every input without touching either display", async t => {
  const mock = await startMockHelper(MOCK_HEALTH);
  t.after(mock.close);
  const { driver, adbCalls } = mockDriver(mock.port, "0");
  const [device] = await driver.listDevices();
  assert.equal((device.details?.inputGate as { status: string }).status, "blocked");
  assert.deepEqual(device.capabilities, ["screen", "screenshot"]);
  await assert.rejects(driver.startBackgroundDisplay("android"), /USB 调试（安全设置）/);
  for (const result of await Promise.all([
    driver.click("android", { x: 0, y: 0 }), driver.scroll("android", { direction: "down" }),
    driver.phoneAction("android", { action: "swipe" }), driver.phoneAction("android", { action: "long_press" }),
    driver.keyPress("android", "back"), driver.typeText("android", "你好🚀"),
  ])) {
    assert.equal(result.ok, false);
    assert.match(result.message, /persist.security.adbinput=0/);
  }
  assert.equal(mock.calls.filter(c => c.method === "POST").length, 0);
  assert.ok(adbCalls.every(c => c[0] === "devices" || c[1] === "getprop"));
});

test("android: old helpers and frames from a different display never receive input", async t => {
  for (const [health, options] of [[{ ...MOCK_HEALTH, inputMode: undefined }, {}], [MOCK_HEALTH, { displayId: 0 }]] as const) {
    const mock = await startMockHelper(health, options);
    t.after(mock.close);
    const { driver } = mockDriver(mock.port);
    assert.equal((await driver.keyPress("android", "back")).ok, false);
    assert.ok(!mock.calls.some(c => c.method === "POST"));
  }
});

test("android: the response body and dispatcher rejection survive HTTP 200 and 500", async t => {
  for (const status of [200, 500]) {
    const mock = await startMockHelper(MOCK_HEALTH, { error: "InputDispatcher denied injection", status });
    t.after(mock.close);
    const { driver, adbCalls } = mockDriver(mock.port, "");
    const [device] = await driver.listDevices();
    assert.equal((device.details?.inputGate as { status: string }).status, "unknown");
    const result = await driver.typeText("android", "hello", { pressEnter: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /InputDispatcher denied/);
    assert.equal(result.data?.verification, "rejected");
    assert.deepEqual(mock.calls.filter(c => c.method === "POST").map(c => c.path), ["/type"]);
    assert.ok(!adbCalls.some(c => c[1] === "input"));
  }
});

const focusDump = (window: string) => `  FocusedWindows:\n    displayId=0, name='abc app.main/.Home'\n    displayId=92, name='${window}'\n  Windows:\n`;

const windowDump = (window: string) => `  Display: mDisplayId=92 (organized)\n    mCurrentFocus=${window}\n  Display: mDisplayId=0\n    mCurrentFocus=Window{123 app.main/.Home}\n`;

test("android: frozen frames require corroboration on the same display, never resend", async t => {
  for (const [options, focus, expected] of [
    [{ frozen: true }, [focusDump("app.virtual/.Settings"), focusDump("null")], "focus-changed"],
    [{ frozen: true }, [focusDump("app.virtual/.Settings"), "", windowDump("null")], "focus-changed"],
    [{ frozen: true }, [focusDump("app.virtual/.Settings"), "", windowDump("Window{abc app.virtual/app.virtual.Settings}")], "unchanged"],
    [{ frozen: true }, [focusDump("app.virtual/.Settings"), ""], "unchanged"],
    [{ staleId: true }, [], "unchanged"],
    [{}, [], "frame-changed"],
  ] as [MockOptions, string[], string][]) {
    const mock = await startMockHelper(MOCK_HEALTH, options);
    t.after(mock.close);
    const { driver } = mockDriver(mock.port, "1", focus);
    const result = await driver.keyPress("android", "back");
    assert.equal(result.data?.verification, expected, result.message);
    assert.equal(result.ok, expected !== "unchanged");
    assert.equal(mock.calls.filter(c => c.method === "POST").length, 1);
    assert.equal(mock.calls.at(-1)?.path, "/screenshot?afterFrame=1");
  }
});

test("android: foreign or oversized trees are discarded and empty virtual screens retain only their own focus", async t => {
  assert.equal(virtualFocus(focusDump("app.test/.Note"), 9), undefined);
  for (const [displayId, right, source, count] of [[0, 720, "SparseArray", 0], [92, 1080, "SparseArray", 0],
    [92, 720, "activeRoot", 0], [92, 720, "SparseArray", 1]] as const) {
    const mock = await startMockHelper(MOCK_HEALTH, { tree: { ok: true, supported: true, displayId, visibleApp: "app.virtual",
      source: source === "SparseArray" ? "uiAutomation.getWindowsOnAllDisplays (SparseArray, 2 display(s))" : "uiAutomation.getRootInActiveWindow()",
      elements: [{ id: 1, role: "Button", label: "test", bounds: [0, 0, 1000, 500], boundsPx: [0, 0, right, 800] }] } });
    t.after(mock.close);
    const { driver } = mockDriver(mock.port, "1", [focusDump("app.virtual/.Settings")]);
    const state = await driver.getScreenState("android");
    assert.equal(state.activeApp, "app.virtual/.Settings");
    assert.equal(state.visibleApp, count ? "app.virtual" : undefined);
    assert.equal(state.windowTitle, undefined);
    assert.equal(state.elements.length, count);
    assert.equal(screenReadStatus(state), count ? "readable" : "unavailable");
    assert.ok(!mock.calls.some(c => c.path.startsWith("/screenshot")));
    if (!count) assert.equal((await driver.click("android", { elementId: 1 })).ok, false);
  }
});

test("android: a visible application on an unfocused virtual display does not imply input focus", async t => {
  const mock = await startMockHelper(MOCK_HEALTH, { tree: {
    ok: true, supported: true, displayId: 92, visibleApp: "com.android.settings",
    source: "uiAutomation.getWindowsOnAllDisplays (SparseArray, 2 display(s))",
    elements: [{ id: 0, role: "Button", label: "Settings", bounds: [0, 0, 1000, 500], boundsPx: [0, 0, 720, 800] }],
  } });
  t.after(mock.close);
  const { driver } = mockDriver(mock.port, "1", ["", windowDump("null")]);
  const state = await driver.getScreenState("android");
  assert.equal(screenReadStatus(state), "readable");
  assert.equal(state.visibleApp, "com.android.settings");
  assert.equal(state.activeApp, undefined);
});

test("android: distinguish a verified empty window from a native tree error without taking screenshots", async t => {
  const source = "uiAutomation.getWindowsOnAllDisplays (SparseArray, 2 display(s))";
  for (const error of [undefined, "No verified window root for display 92 (windows=1, matching=1, roots=0)"]) {
    const mock = await startMockHelper(MOCK_HEALTH, { tree: {
      ok: true, supported: !error, displayId: 92, source, elements: [], error, visibleApp: "app.virtual",
    } });
    t.after(mock.close);
    const { driver } = mockDriver(mock.port);
    const state = await driver.getScreenState("android", { includeImage: !!error });
    assert.equal(screenReadStatus(state), error ? "unavailable" : "empty");
    if (error) {
      assert.ok(state.note?.includes(error));
      assert.equal(state.visibleApp, undefined);
    }
    assert.ok(!mock.calls.some(c => c.path.startsWith("/screenshot")));
  }
});

test("android: a dropped tree connection retains its cause and display without requesting a screenshot", async t => {
  const mock = await startMockHelper(MOCK_HEALTH, { disconnectTree: true });
  t.after(mock.close);
  const { driver } = mockDriver(mock.port);
  await assert.rejects(driver.getScreenState("android"), /\/tree \(display 92\): fetch failed/);
  assert.ok(!mock.calls.some(c => c.path.startsWith("/screenshot")));
});

test("android: main display ADB rejects a zero-exit SecurityException and a failed Enter", async () => {
  const mock = await startMockHelper(MOCK_HEALTH);
  await mock.close();
  for (const error of ["SecurityException: INJECT_EVENTS", ""]) {
    const { driver } = mockDriver(mock.port);
    const calls: string[] = [];
    Object.assign(driver, { adbRun: async (_: string, args: string[]) => {
      if (args[1] === "getprop") return { ok: true, stdout: "1" };
      calls.push(args[2]);
      return args[2] === "text" ? { ok: true, stdout: error, stderr: "" } : { ok: false, stdout: "", stderr: "key failed" };
    } });
    const result = await driver.typeText("android", "test", { pressEnter: true });
    assert.equal(result.ok, false);
    assert.match(result.message, /SecurityException|key failed/);
    assert.deepEqual(calls, error ? ["text"] : ["text", "keyevent"]);
  }
});

test("android: losing the forward between CLI runs never redirects a virtual action or read to display 0", async () => {
  const mock = await startMockHelper(MOCK_HEALTH);
  try {
    const { driver } = mockDriver(mock.port);
    assert.equal((await driver.startBackgroundDisplay("android")).displayId, 92);
    await driver.dispose();
  } finally {
    await mock.close();
  }
  const { driver, adbCalls } = mockDriver(mock.port);
  const result = await driver.keyPress("android", "back");
  assert.equal(result.ok, false);
  assert.equal(result.data?.verification, "unavailable");
  assert.match(result.message, /phone bg stop/);
  assert.equal((await driver.phoneAction("android", { action: "open_app", packageName: "app.test" })).ok, false);
  await assert.rejects(driver.getScreenState("android"), /phone bg stop/);
  await assert.rejects(driver.takeScreenshot("android"), /phone bg stop/);
  assert.ok(adbCalls.every(c => c[1] === "getprop"));
  await driver.stopBackgroundDisplay("android");
  await driver.keyPress("android", "back");
  assert.equal(adbCalls.filter(c => c[1] === "input").length, 1);
});
