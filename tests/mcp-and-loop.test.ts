/**
 * MCP server (8 tools) + Strata agent loop.
 * Everything here is offline: a mock DeviceDriver and a mock OpenAI-compatible
 * HTTP server. No registry wiring, no real endpoints, no mouse movement.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { ActionResult, DeviceDriver, DeviceInfo, OverlayStatus, ScreenState } from "../src/contracts.js";
import { DriverRegistry } from "../src/drivers/registry.js";
import { EmergencyStop } from "../src/runtime/stop.js";
import { TOOL_NAMES, buildServer } from "../src/mcp/server.js";
import {
  ScreenBindings,
  SCREENSHOT_OMITTED,
  candidateBaseUrls,
  pruneScreenshots,
  runAgentLoop,
  setAgentStop,
  type ChatMessage,
} from "../src/agent/loop.js";

/* ------------------------------------------------------------------ *
 * Mock driver
 * ------------------------------------------------------------------ */

type Call = { method: string; args: unknown[] };

interface MockDriver extends DeviceDriver {
  calls: Call[];
  /** AndroidDriver-only wireless debugging surface (duck-typed by MCP + loop). */
  pair?: (address: string, code?: string) => Promise<ActionResult>;
  connect?: (address: string) => Promise<ActionResult>;
}

function makeDriver(kind: "desktop" | "android" = "desktop"): MockDriver {
  const deviceId = kind === "desktop" ? "desktop:mock" : "android:mock";
  const state: ScreenState = {
    deviceId,
    kind,
    activeApp: "MockApp",
    windowTitle: "Mock Window",
    width: 1440,
    height: 900,
    elements: [
      { id: 1, role: "AXButton", label: "Search", x: 120, y: 200, bounds: [100, 180, 140, 220], clickable: true },
      { id: 2, role: "AXTextField", label: "Query", x: 400, y: 200, bounds: [200, 180, 600, 220], focused: true },
    ],
    elementSummary: '[1] AXButton "Search" @(120,200)\n[2] AXTextField "Query" @(400,200)',
  };
  const calls: Call[] = [];
  const flash = (x: number, y: number, label?: string): void => {
    calls.push({ method: "flashOverlayClick", args: [x, y, label] });
  };
  const statusLine = (status: OverlayStatus): void => {
    calls.push({ method: "showOverlayStatus", args: [status] });
  };
  const done = (action: string, coords?: ActionResult["coords"]): ActionResult => ({
    ok: true,
    deviceId,
    action,
    message: `${action} ok`,
    coords,
  });

  return {
    kind,
    calls,
    async listDevices(): Promise<DeviceInfo[]> {
      calls.push({ method: "listDevices", args: [] });
      return [
        {
          id: deviceId,
          kind,
          name: "Mock Device",
          os: kind === "desktop" ? "macos" : "android",
          width: 1440,
          height: 900,
          online: true,
          capabilities: ["tree", "screenshot"],
        },
      ];
    },
    async getScreenState(id, opts): Promise<ScreenState> {
      calls.push({ method: "getScreenState", args: [id, opts] });
      return {
        ...state,
        screenshotBase64: opts?.includeImage ? "SU1BR0U=" : undefined,
        screenshotMime: opts?.includeImage ? "image/jpeg" : undefined,
      };
    },
    async takeScreenshot(id) {
      calls.push({ method: "takeScreenshot", args: [id] });
      return { base64: "U0hPVA==", mimeType: "image/jpeg", width: 640, height: 400, logicalWidth: 1440, logicalHeight: 900 };
    },
    async click(id, opts) {
      calls.push({ method: "click", args: [id, opts] });
      const cx = opts.elementId ? 120 : (opts.x ?? 500);
      const cy = opts.elementId ? 200 : (opts.y ?? 500);
      // MacOsDriver.click / WindowsDriver.click do this themselves — the MCP layer
      // and the loop must not flash a second time on top of it.
      flash(cx, cy, opts.label);
      statusLine({ visible: true, text: opts.label ?? "click" });
      return done("click", { x: cx, y: cy, px: 10, py: 20 });
    },
    async typeText(id, text, opts) {
      calls.push({ method: "typeText", args: [id, text, opts] });
      return done("type");
    },
    async keyPress(id, keys) {
      calls.push({ method: "keyPress", args: [id, keys] });
      return done("key");
    },
    async scroll(id, opts) {
      calls.push({ method: "scroll", args: [id, opts] });
      return done("scroll");
    },
    async showOverlayStatus(status) {
      statusLine(status);
    },
    async flashOverlayClick(x, y, label) {
      flash(x, y, label);
    },
    async hideOverlay() {
      calls.push({ method: "hideOverlay", args: [] });
    },
    async pair(address: string, code?: string) {
      calls.push({ method: "pair", args: [address, code] });
      return done("pair");
    },
    async connect(address: string) {
      calls.push({ method: "connect", args: [address] });
      return done("connect");
    },
  } as MockDriver;
}

/** Registry that records whether the loop disposed it (P0-3①). */
class SpyRegistry extends DriverRegistry {
  disposed = 0;
  override async dispose(): Promise<void> {
    this.disposed += 1;
  }
}

/* ------------------------------------------------------------------ *
 * Mock OpenAI-compatible endpoint
 * ------------------------------------------------------------------ */

type Handler = (body: Record<string, unknown>, index: number) => unknown;

function toolReply(name: string, args: Record<string, unknown>): unknown {
  return {
    id: "chatcmpl-mock",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: `call_${name}_${Math.random().toString(36).slice(2, 8)}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
        },
        finish_reason: "tool_calls",
      },
    ],
  };
}

function textReply(content: string): unknown {
  return { id: "chatcmpl-mock", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] };
}

async function mockEndpoint(handler: Handler): Promise<{ url: string; bodies: Array<Record<string, unknown>>; close: () => Promise<void> }> {
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if ((req.url ?? "").endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model" }] }));
        return;
      }
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      bodies.push(body);
      const reply = handler(body, bodies.length - 1);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    bodies,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

/* ------------------------------------------------------------------ *
 * Loop tests
 * ------------------------------------------------------------------ */

test("loop: single tool call then plain text completes", async () => {
  const endpoint = await mockEndpoint((_body, index) =>
    index === 0 ? toolReply("click", { element_id: 1, label: "Search" }) : textReply("clicked the search button")
  );
  try {
    const driver = makeDriver();
    const result = await runAgentLoop({ goal: "click search", baseUrl: endpoint.url, model: "mock-model", driver, maxSteps: 6 });
    assert.equal(result.ok, true);
    assert.equal(result.stoppedReason, "completed");
    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0].tool, "click");
    assert.equal(result.steps[0].ok, true);
    assert.equal(result.finalAnswer, "clicked the search button");
    assert.ok(driver.calls.some((c) => c.method === "click"), "driver.click was called");
    assert.equal(endpoint.bodies.length, 2, "two chat/completions round trips");
    // tool result is fed back and a refreshed control tree is appended
    const second = JSON.stringify(endpoint.bodies[1].messages);
    assert.ok(second.includes('"role":"tool"'));
    assert.ok(second.includes("[refreshed screen after step 1]"));
    assert.ok(second.includes("AXButton"));
    // no screenshots were needed: control tree is enough
    assert.ok(!second.includes("image_url"));
    assert.ok(!second.includes("SU1BR0U="), "base64 never leaks into text history");
  } finally {
    await endpoint.close();
  }
});

test("loop: 3 identical actions trip LoopGuard", async () => {
  const endpoint = await mockEndpoint(() => toolReply("click", { x: 500, y: 500 }));
  try {
    const driver = makeDriver();
    const result = await runAgentLoop({ goal: "loop forever", baseUrl: endpoint.url, model: "mock-model", driver, maxSteps: 20 });
    assert.equal(result.ok, false);
    assert.equal(result.stoppedReason, "loop_guard");
    // the 3rd identical action is blocked before it runs, so only 2 executed
    assert.equal(result.steps.length, 2);
    assert.equal(driver.calls.filter((c) => c.method === "click").length, 2);
    assert.match(String(result.error), /repeated 3x/i);
  } finally {
    await endpoint.close();
  }
});

test("loop: distinct actions stop at maxSteps", async () => {
  const endpoint = await mockEndpoint((_body, index) => toolReply("click", { x: 100 + index * 10, y: 200 }));
  try {
    const result = await runAgentLoop({ goal: "keep clicking", baseUrl: endpoint.url, model: "mock-model", driver: makeDriver(), maxSteps: 2 });
    assert.equal(result.ok, false);
    assert.equal(result.stoppedReason, "max_steps");
    assert.equal(result.steps.length, 2);
  } finally {
    await endpoint.close();
  }
});

test("loop: injected EmergencyStop aborts immediately", async () => {
  const stop = new EmergencyStop();
  const endpoint = await mockEndpoint(() => {
    stop.trigger("esc_double_tap");
    return toolReply("click", { x: 500, y: 500 });
  });
  setAgentStop(stop);
  try {
    const driver = makeDriver();
    const result = await runAgentLoop({ goal: "click", baseUrl: endpoint.url, model: "mock-model", driver, maxSteps: 10 });
    assert.equal(result.ok, false);
    assert.equal(result.stoppedReason, "emergency_stop");
    assert.equal(result.steps.length, 0);
    assert.equal(driver.calls.filter((c) => c.method === "click").length, 0);
  } finally {
    setAgentStop(null);
    await endpoint.close();
  }
});

test("loop: endpoint probe order = flag, env, localhost fallbacks", () => {
  const previous = { STRATA_BASE_URL: process.env.STRATA_BASE_URL, OPENAI_BASE_URL: process.env.OPENAI_BASE_URL };
  process.env.CROSSDIVE_BASE_URL = "http://env.test:1234/v1";
  delete process.env.STRATA_BASE_URL;
  delete process.env.OPENAI_BASE_URL;
  try {
    const list = candidateBaseUrls("http://flag.test:1");
    assert.equal(list[0], "http://flag.test:1/v1");
    assert.equal(list[1], "http://env.test:1234/v1");
    assert.ok(list.includes("http://127.0.0.1:8080/v1"));
    assert.ok(list.includes("http://127.0.0.1:18099/v1"));
    assert.ok(list.includes("http://127.0.0.1:11434/v1"));
  } finally {
    delete process.env.CROSSDIVE_BASE_URL;
    if (previous.STRATA_BASE_URL) process.env.STRATA_BASE_URL = previous.STRATA_BASE_URL;
    if (previous.OPENAI_BASE_URL) process.env.OPENAI_BASE_URL = previous.OPENAI_BASE_URL;
  }
});

test("loop: enable_thinking passthrough when CROSSDIVE_ENABLE_THINKING is set", async () => {
  const endpoint = await mockEndpoint(() => textReply("done"));
  const prev = process.env.CROSSDIVE_ENABLE_THINKING;
  process.env.CROSSDIVE_ENABLE_THINKING = "false";
  try {
    const result = await runAgentLoop({ goal: "noop", baseUrl: endpoint.url, model: "mock-model", driver: makeDriver() });
    assert.equal(result.stoppedReason, "completed");
    assert.equal(endpoint.bodies[0].enable_thinking, false);
    assert.ok(Array.isArray(endpoint.bodies[0].tools));
  } finally {
    if (prev === undefined) delete process.env.CROSSDIVE_ENABLE_THINKING;
    else process.env.CROSSDIVE_ENABLE_THINKING = prev;
    await endpoint.close();
  }
});

test("loop: chat/completions failure returns {ok:false} instead of throwing", async () => {
  const server = http.createServer((req, res) => {
    if ((req.url ?? "").endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-model" }] }));
      return;
    }
    req.resume();
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "boom" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const result = await runAgentLoop({ goal: "x", baseUrl: `http://127.0.0.1:${port}/v1`, model: "mock-model", driver: makeDriver(), maxSteps: 2 });
    assert.equal(result.ok, false);
    assert.equal(result.stoppedReason, "error");
    assert.match(result.error ?? "", /HTTP 500/);
    assert.equal(result.steps.length, 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/* ------------------------------------------------------------------ *
 * pruneScreenshots
 * ------------------------------------------------------------------ */

test("pruneScreenshots: keeps all text, keeps only the newest 2 frames", () => {
  const img = (n: number) => ({ type: "image_url" as const, image_url: { url: `data:image/jpeg;base64,FRAME${n}` } });
  const messages: ChatMessage[] = [
    { role: "system", content: "system prompt" },
    { role: "user", content: [{ type: "text", text: "goal" }, img(1)] },
    { role: "assistant", content: "step one" },
    { role: "user", content: [{ type: "text", text: "after step 1" }, img(2)] },
    { role: "assistant", content: "step two" },
    { role: "user", content: [{ type: "text", text: "after step 2" }, img(3)] },
    { role: "user", content: [{ type: "text", text: "after step 3" }, img(4)] },
  ];

  const pruned = pruneScreenshots(messages, 2);
  const allParts = pruned.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
  const images = allParts.filter((p) => p.type === "image_url") as Array<{ image_url: { url: string } }>;
  const placeholders = allParts.filter((p) => p.type === "text" && p.text === SCREENSHOT_OMITTED);

  assert.equal(images.length, 2, "only the two newest frames survive");
  assert.deepEqual(
    images.map((p) => p.image_url.url),
    ["data:image/jpeg;base64,FRAME3", "data:image/jpeg;base64,FRAME4"]
  );
  assert.equal(placeholders.length, 2, "older frames collapse into the placeholder");
  // every text turn survived
  assert.ok(pruned.some((m) => m.content === "system prompt"));
  assert.ok(pruned.some((m) => m.content === "step one"));
  assert.ok(JSON.stringify(pruned).includes("after step 3"));
  // input is untouched (pure function)
  const originalImages = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === "image_url");
  assert.equal(originalImages.length, 4);

  // keep=0 collapses everything, default keep=2 behaves the same as explicit 2
  const none = pruneScreenshots(messages, 0);
  assert.equal(none.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === "image_url").length, 0);
  assert.equal(pruneScreenshots(messages).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === "image_url").length, 2);
});

/* ------------------------------------------------------------------ *
 * MCP server
 * ------------------------------------------------------------------ */

test("mcp: get_screen_state verifies window content and never retries a blocked read with a screenshot", async () => {
  const driver = makeDriver();
  const registry = new DriverRegistry();
  registry.register(driver, "mock");
  const built = buildServer(registry);
  const real = await driver.getScreenState("desktop");
  const empty = { ...real, windowTitle: undefined, elements: [], elementSummary: "" };
  const cases: [string, ScreenState, string][] = [
    ["title alone", { ...real, elements: [], elementSummary: "" }, "readable"],
    ["controls alone", { ...real, windowTitle: undefined }, "readable"],
    ["app name alone", empty, "empty"],
    ["no content", { ...empty, activeApp: undefined }, "empty"],
    ["placeholder", { ...empty, windowTitle: "(untitled)" }, "empty"],
    ["macOS", { ...empty, note: "accessibility permission not granted" }, "permission-denied"],
    ["Windows UIPI", { ...real, note: "permission-denied: higher integrity level" }, "permission-denied"],
    ["inactive desktop", { ...real, note: "unavailable: no interactive session" }, "unavailable"],
  ];
  for (const [name, state, expected] of cases) {
    driver.getScreenState = async () => state;
    const blocked = expected === "permission-denied" || expected === "unavailable";
    const result = await built.callTool("get_screen_state", { device: "desktop", include_image: blocked });
    assert.equal(result.structuredContent?.readStatus, expected, name);
    assert.ok(!result.content.some((part) => part.type === "image"), name);
  }
  driver.getScreenState = async () => { throw new Error("helper exited"); };
  const failed = await built.callTool("get_screen_state", { device: "desktop", include_image: true });
  assert.equal(failed.structuredContent?.readStatus, "unavailable");
  assert.ok(!driver.calls.some((call) => call.method === "takeScreenshot"));
});

test("mcp: get_screen_state never routes a missing desktop to an Android phone", async () => {
  const phone = makeDriver("android");
  const registry = new DriverRegistry();
  registry.register(phone, "android");
  const result = await buildServer(registry).callTool("get_screen_state", { device: "desktop" });
  assert.equal(result.structuredContent?.readStatus, "unavailable");
  assert.deepEqual(phone.calls, []);
});

test("mcp: every advertised tool is registered and callable over a real MCP handshake", async () => {
  const driver = makeDriver();
  const registry = new DriverRegistry();
  registry.register(driver, "macos", 10);
  const built = buildServer(registry);

  assert.deepEqual(built.toolNames, [...TOOL_NAMES]);
  assert.equal(built.toolNames.length, TOOL_NAMES.length);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await built.server.connect(serverTransport);
  const client = new Client({ name: "w6-test", version: "0.0.1" }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, TOOL_NAMES.length);
    assert.deepEqual(listed.tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort());

    // control-tree first, no image by default
    const screen = await client.callTool({ name: "get_screen_state", arguments: { device: "desktop" } });
    const screenContent = screen.content as Array<{ type: string; text?: string }>;
    assert.equal(screenContent.length, 1, "no image payload unless include_image=true");
    assert.match(screenContent[0].text ?? "", /AXButton "Search"/);

    // click by element id → overlay flash + status + driver click
    const clicked = await client.callTool({ name: "click", arguments: { device: "desktop", element_id: 1, label: "Search" } });
    const clickedText = (clicked.content as Array<{ type: string; text?: string }>)[0].text ?? "";
    assert.match(clickedText, /^ok · click ok/);
    const clickCall = driver.calls.find((c) => c.method === "click");
    assert.deepEqual(clickCall?.args[1], { elementId: 1, x: undefined, y: undefined, button: undefined, double: undefined, label: "Search" });
    assert.ok(driver.calls.some((c) => c.method === "flashOverlayClick" && c.args[0] === 120 && c.args[1] === 200));
    assert.ok(driver.calls.some((c) => c.method === "showOverlayStatus"));

    // screenshot returns a real image block
    const shot = await client.callTool({ name: "take_screenshot", arguments: { device: "desktop" } });
    const shotContent = shot.content as Array<{ type: string; mimeType?: string }>;
    assert.equal(shotContent.filter((c) => c.type === "image").length, 1);
    assert.equal(shotContent.find((c) => c.type === "image")?.mimeType, "image/jpeg");

    // bad arguments surface as an error result, never a crash
    const bad = await client.callTool({ name: "click", arguments: { device: "desktop" } });
    assert.equal(bad.isError, true);

    // phone_action pair is delegated to the CLI with a copy-pasteable fix
    const pair = await client.callTool({ name: "phone_action", arguments: { action: "pair", device: "android" } });
    assert.equal(pair.isError, true);
    assert.match((pair.content as Array<{ text?: string }>)[0].text ?? "", /crossdive phone pair/);
  } finally {
    await client.close();
    await built.server.close();
  }
});

/* ------------------------------------------------------------------ *
 * Fix Worker D — P0-3 (loop lifecycle / cross-device / token saver /
 * overlay) and P1-1 (MCP double flash + wireless pairing)
 * ------------------------------------------------------------------ */

test("loop: owned registry is disposed and the overlay hidden exactly once", async () => {
  const endpoint = await mockEndpoint(() => textReply("done"));
  const driver = makeDriver();
  const registry = new SpyRegistry();
  registry.register(driver, "macos", 10);
  try {
    const result = await runAgentLoop({
      goal: "noop",
      baseUrl: endpoint.url,
      model: "mock-model",
      createRegistry: async () => registry,
      maxSteps: 3,
    });
    assert.equal(result.stoppedReason, "completed");
    assert.equal(registry.disposed, 1, "the registry the loop created is disposed exactly once");
    assert.equal(driver.calls.filter((c) => c.method === "hideOverlay").length, 1, "overlay hidden exactly once");
    const banner = driver.calls.find((c) => c.method === "showOverlayStatus");
    assert.match(JSON.stringify(banner?.args ?? []), /CrossDive · turn 1\/3/, "turn banner reaches the overlay capsule");
  } finally {
    await endpoint.close();
  }
});

test("loop: caller-supplied registry is never disposed", async () => {
  const endpoint = await mockEndpoint(() => textReply("done"));
  const registry = new SpyRegistry();
  registry.register(makeDriver(), "macos", 10);
  try {
    await runAgentLoop({ goal: "noop", baseUrl: endpoint.url, model: "mock-model", registry, maxSteps: 2 });
    assert.equal(registry.disposed, 0, "the loop only disposes what it created");
  } finally {
    await endpoint.close();
  }
});

test("loop: get_screen_state honours include_image=false and never attaches pixels for a non-empty tree", async () => {
  const endpoint = await mockEndpoint((_body, index) =>
    index === 0 ? toolReply("get_screen_state", { include_image: false }) : textReply("read the tree")
  );
  const driver = makeDriver();
  try {
    const result = await runAgentLoop({ goal: "read", baseUrl: endpoint.url, model: "mock-model", driver, maxSteps: 4 });
    assert.equal(result.steps[0].tool, "get_screen_state");
    const reads = driver.calls.filter((c) => c.method === "getScreenState");
    assert.ok(reads.length > 0);
    assert.ok(
      reads.every((c) => (c.args[1] as { includeImage?: boolean } | undefined)?.includeImage === false),
      "the loop never hardcodes includeImage: true"
    );
    assert.equal(driver.calls.filter((c) => c.method === "takeScreenshot").length, 0, "a non-empty tree needs no pixels");
    assert.ok(!JSON.stringify(endpoint.bodies[1].messages).includes("image_url"), "no image part smuggled into the context");
    assert.match(result.steps[0].message, /^\[desktop\]/);
  } finally {
    await endpoint.close();
  }
});

test("loop: read the Android device before routing an element click to it", async () => {
  const endpoint = await mockEndpoint((_body, index) =>
    index === 0 ? toolReply("get_screen_state", { device: "android" }) :
    index === 1 ? toolReply("click", { device: "android", element_id: 1, label: "Search" }) : textReply("tapped")
  );
  const desktop = makeDriver("desktop");
  const android = makeDriver("android");
  const registry = new DriverRegistry();
  registry.register(desktop, "macos", 10);
  registry.register(android, "android", 20);
  try {
    const result = await runAgentLoop({ goal: "tap", baseUrl: endpoint.url, model: "mock-model", registry, deviceId: "desktop", maxSteps: 4 });
    assert.equal(desktop.calls.filter((c) => c.method === "click").length, 0, "the desktop was never clicked");
    const androidClicks = android.calls.filter((c) => c.method === "click");
    assert.equal(androidClicks.length, 1, "the android driver handled the click");
    assert.equal(androidClicks[0].args[0], "android:mock", "the device spec expanded to the real serial");
    assert.equal(result.steps[1].ok, true);
    assert.match(result.steps[1].message, /^\[android\]/);
  } finally {
    await endpoint.close();
  }
});

test("mcp: click flashes exactly once (driver-internal ripple, no MCP double flash)", async () => {
  const driver = makeDriver();
  const registry = new DriverRegistry();
  registry.register(driver, "macos", 10);
  const built = buildServer(registry);
  await built.callTool("get_screen_state", { device: "desktop" });
  const res = await built.callTool("click", { device: "desktop", element_id: 1, label: "Search" });
  assert.notEqual(res.isError, true);
  assert.equal(driver.calls.filter((c) => c.method === "flashOverlayClick").length, 1, "one ripple per click");
  await built.callTool("click", { device: "desktop", x: 300, y: 400 });
  assert.equal(driver.calls.filter((c) => c.method === "flashOverlayClick").length, 2, "still one ripple per click");
});

test("mcp: phone_action(pair/connect) reaches the driver instead of bouncing to the CLI", async () => {
  const android = makeDriver("android");
  const registry = new DriverRegistry();
  registry.register(android, "android", 20);
  const built = buildServer(registry);

  const paired = await built.callTool("phone_action", {
    action: "pair",
    params: { address: "192.168.1.10:37123", code: "123456" },
  });
  assert.notEqual(paired.isError, true);
  assert.deepEqual(android.calls.find((c) => c.method === "pair")?.args, ["192.168.1.10:37123", "123456"]);
  assert.match((paired.content as Array<{ text?: string }>)[0].text ?? "", /ok · pair ok/);

  const connected = await built.callTool("phone_action", { action: "connect", address: "192.168.1.10:5555" });
  assert.notEqual(connected.isError, true);
  assert.deepEqual(android.calls.find((c) => c.method === "connect")?.args, ["192.168.1.10:5555"]);

  // a driver without pair/connect support still gets the copy-pasteable CLI hint
  const bare = makeDriver();
  delete (bare as { pair?: unknown }).pair;
  const bareRegistry = new DriverRegistry();
  bareRegistry.register(bare, "macos", 10);
  const fallback = await buildServer(bareRegistry).callTool("phone_action", {
    action: "pair",
    params: { address: "10.0.0.2:37000", code: "000000" },
  });
  assert.equal(fallback.isError, true);
  assert.match((fallback.content as Array<{ text?: string }>)[0].text ?? "", /crossdive phone pair/);
});

test("mcp: no cross-device IDs, no alias left after a failed read, and no default phone for desktop input", async () => {
  const desktop = makeDriver();
  const phone = makeDriver("android");
  const registry = new DriverRegistry();
  registry.register(desktop, "macos");
  registry.register(phone, "android");
  const { callTool } = buildServer(registry);
  await callTool("get_screen_state");
  assert.equal((await callTool("click", { device: "android", element_id: 1 })).isError, true);
  assert.equal((await callTool("click", { device: "android:other", element_id: 1 })).isError, true);
  assert.equal((await callTool("get_screen_state", { device: "android:other" })).isError, true);
  desktop.getScreenState = async () => { throw new Error("cannot read"); };
  assert.equal((await callTool("get_screen_state")).isError, true);
  for (const device of ["desktop:mock", "desktop"]) {
    assert.equal((await callTool("click", { device, element_id: 1, x: 10, y: 10 })).isError, true);
    assert.equal((await callTool("type_text", { device, text: "no" })).isError, true);
  }
  const onlyPhone = new DriverRegistry();
  onlyPhone.register(phone, "android");
  assert.equal((await buildServer(onlyPhone).callTool("key_press", { keys: "enter" })).isError, true);
  assert.ok(![...desktop.calls, ...phone.calls].some(c => ["click", "typeText", "keyPress"].includes(c.method)));
});

test("mcp: binds the current window, rejects changed controls, and refuses a different Android display", async () => {
  const desktop = makeDriver();
  const phone = makeDriver("android");
  const registry = new DriverRegistry();
  registry.register(desktop, "windows");
  registry.register(phone, "android");
  const { callTool } = buildServer(registry);
  const initial = await desktop.getScreenState("desktop:mock");
  const expected: unknown[] = [];
  Object.assign(desktop, { expectWindow: (...args: unknown[]) => expected.push(args) });
  desktop.getScreenState = async () => ({ ...initial, windowId: "1:2", focusId: "42.123" });
  await callTool("get_screen_state");
  assert.ok(!(await callTool("key_press", { keys: "home" })).isError);
  assert.deepEqual(expected, [["1:2", initial.windowTitle, "42.123"]]);
  desktop.getScreenState = async () => ({ ...initial, windowId: "1:3" });
  assert.equal((await callTool("click", { element_id: 1 })).isError, true);
  await callTool("get_screen_state");
  desktop.getScreenState = async () => ({ ...initial, windowId: "1:3", elements: [{ ...initial.elements[0], label: "Delete" }] });
  assert.equal((await callTool("click", { element_id: 1 })).isError, true);
  const virtual = await phone.getScreenState("android:mock");
  phone.getScreenState = async () => ({ ...virtual, displayId: 8 });
  Object.assign(phone, { currentDisplayId: async () => 0 });
  await callTool("get_screen_state", { device: "android" });
  assert.equal((await callTool("click", { device: "android:mock", x: 10, y: 10 })).isError, true);
  assert.ok(![...desktop.calls, ...phone.calls].some(c => c.method === "click"));
  const [one] = await phone.listDevices();
  phone.listDevices = async () => [one, { ...one, id: "android:other" }];
  assert.equal((await callTool("get_screen_state", { device: "android" })).isError, true);
});

test("mcp and loop: rejected, unconfirmed and thrown input stop immediately without replay", async () => {
  for (const failure of ["rejected", "unchanged", "adb-accepted", "exception"]) {
    const driver = makeDriver();
    const registry = new DriverRegistry();
    registry.register(driver, "mock");
    let calls = 0;
    driver.click = async deviceId => {
      calls++;
      if (failure === "exception") throw new Error("exception");
      return { ok: failure !== "rejected", action: "click", deviceId, message: failure, data: { verification: failure } };
    };
    const { callTool } = buildServer(registry);
    await callTool("get_screen_state");
    const result = await callTool("click", { element_id: 1 });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), new RegExp(failure));
    assert.equal((await callTool("click", { element_id: 1 })).isError, true);
    assert.equal(calls, 1);
    const endpoint = await mockEndpoint(() => toolReply("click", { element_id: 1 }));
    try {
      const result = await runAgentLoop({ goal: "stop", baseUrl: endpoint.url, registry });
      assert.equal(result.stoppedReason, "error");
      assert.equal(result.steps.length, 1);
      assert.equal(result.steps[0].ok, false);
      assert.match(result.error ?? "", new RegExp(failure));
      assert.equal(endpoint.bodies.length, 1);
      assert.equal(calls, 2);
    } finally { await endpoint.close(); }
  }
});

test("loop: an unreadable initial screen prevents planning, capture and input", async () => {
  const driver = makeDriver();
  const state = await driver.getScreenState("desktop:mock");
  driver.getScreenState = async () => ({ ...state, note: "unavailable: secure desktop" });
  const endpoint = await mockEndpoint(() => toolReply("click", { element_id: 1 }));
  try {
    const result = await runAgentLoop({ goal: "stop", baseUrl: endpoint.url, driver });
    assert.equal(result.stoppedReason, "error");
    assert.match(result.error ?? "", /secure desktop/);
    assert.equal(endpoint.bodies.length, 0);
    assert.ok(!driver.calls.some(c => ["click", "takeScreenshot"].includes(c.method)));
  } finally { await endpoint.close(); }
});

test("CLI restoration preserves the original observation age and window identity", async () => {
  const screens = new ScreenBindings();
  const driver = makeDriver();
  const state = { ...await driver.getScreenState("desktop:mock"), windowId: "1:2" };
  const expected: unknown[] = [];
  Object.assign(driver, { expectWindow: (...args: unknown[]) => expected.push(args) });
  screens.restore(state, Date.now());
  await screens.beforeInput(driver, state.deviceId);
  assert.deepEqual(expected, [["1:2", state.windowTitle, undefined]]);
  for (const time of [Date.now() - 121000, Date.now() + 10000, NaN]) {
    screens.restore(state, time);
    await assert.rejects(screens.beforeInput(driver, state.deviceId), /before input/);
  }
  screens.restore({ ...state, note: "unavailable: secure desktop" }, Date.now());
  await assert.rejects(screens.beforeInput(driver, state.deviceId), /before input/);
});
