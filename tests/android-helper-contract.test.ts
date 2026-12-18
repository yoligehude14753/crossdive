/**
 * Contract tests — Android headless helper (.dex + frozen HTTP protocol).
 *
 * These run without a phone: they pin the build artifact, the build script, and the exact
 * JSON shape of every AndroidHelperProtocol route (src/contracts.ts) using a local mock
 * server. Device behaviour (virtual display / MJPEG / injection) is covered by the real-device
 * evidence in REPORT-W3.md.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  ANDROID_HELPER_PORT,
  CROSSDIVE_VERSION,
  type AndroidDisplayStartResponse,
  type AndroidHandoffResponse,
  type AndroidHealth,
  type AndroidTreeElement,
  type AndroidTreeResponse,
} from "../src/contracts.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const DEX = path.join(REPO, "helpers", "android-helper.dex");
const BUILD_SH = path.join(REPO, "android-helper", "build.sh");
const SRC_DIR = path.join(REPO, "android-helper", "src");

/* ------------------------------------------------------------------ *
 * Build artifact
 * ------------------------------------------------------------------ */

test("android-helper: dex exists and stays under the 200 KB budget", () => {
  const stat = statSync(DEX);
  assert.ok(stat.isFile(), "helpers/android-helper.dex must be a file");
  assert.ok(stat.size > 1024, `dex looks empty (${stat.size} bytes)`);
  assert.ok(
    stat.size < 200 * 1024,
    `dex must stay under 200 KB so it ships inside the npm package (got ${stat.size} bytes)`
  );
});

test("android-helper: dex is a valid dex container", () => {
  const head = readFileSync(DEX).subarray(0, 8);
  assert.equal(head.subarray(0, 4).toString("latin1"), "dex\n", "dex magic");
  const version = head.subarray(4, 7).toString("latin1");
  assert.match(version, /^03[5-9]$/, `dex version ${version} is not a supported 035+ container`);
});

test("android-helper: dex contains the entry point and every route string", () => {
  const raw = readFileSync(DEX).toString("latin1");
  for (const needle of [
    "Ldev/crossdive/helper/Main;",
    "dev/crossdive/helper/DisplaySession",
    "dev/crossdive/helper/Injector",
    "dev/crossdive/helper/TreeProbe",
  ]) {
    assert.ok(raw.includes(needle), `dex should contain ${needle}`);
  }
  for (const route of [
    "/health",
    "/display/start",
    "/display/stop",
    "/stream",
    "/screenshot",
    "/tree",
    "/app/start",
    "/tap",
    "/swipe",
    "/key",
    "/type",
    "/handoff",
  ]) {
    assert.ok(raw.includes(route), `dex should contain the ${route} route string`);
  }
  assert.ok(raw.includes("multipart/x-mixed-replace"), "MJPEG content type must be compiled in");
  assert.ok(raw.includes("uiAutomation"), "the /tree accessibility probe must be compiled in");
  assert.ok(!raw.includes("getRootInActiveWindow"), "a virtual display must never use the active window root");
  for (const marker of ["getWindowsOnAllDisplays", "visibleApp", "inputMode", "wait-for-result", "InputDispatcher", "X-Frame-Id", "afterFrame"]) {
    assert.ok(raw.includes(marker), `rebuild the bundled dex, missing ${marker}`);
  }
});

test("android-helper: all input paths check dispatch and never replay a failed action", () => {
  const source = (file: string) => readFileSync(path.join(SRC_DIR, "dev", "crossdive", "helper", file), "utf8");
  const injector = source("Injector.java");
  assert.match(injector, /INJECT_MODE_WAIT_FOR_RESULT\s*=\s*1;/);
  assert.match(injector, /invoke\(manager, event, INJECT_MODE_WAIT_FOR_RESULT\)/);
  assert.doesNotMatch(injector, /INJECT_MODE_ASYNC|Sys\.exec\(/);
  assert.match(injector, /MotionEvent\.ACTION_CANCEL/);
  assert.match(injector, /KeyEvent\.FLAG_CANCELED/);
  const main = source("Main.java");
  for (const action of ["tap", "swipe", "key", "type"]) {
    assert.ok(main.includes(`inputResult(res, Injector.${action}(`), `forward ${action} failures`);
  }
  assert.match(main, /if \(error != null\) \{\s*fail\(res, error\);/);
});

test("android-helper: java sources are plain JDK + Android SDK only", () => {
  const sources = [
    "Main.java",
    "Http.java",
    "Json.java",
    "Sys.java",
    "DisplaySession.java",
    "Injector.java",
    "TaskOps.java",
    "TreeProbe.java",
    "ShellContext.java",
  ];
  const forbidden = [/^import\s+kotlin\./m, /^import\s+androidx\./m];
  for (const name of sources) {
    const file = path.join(SRC_DIR, "dev", "crossdive", "helper", name);
    const text = readFileSync(file, "utf8");
    assert.ok(text.length > 500, `${name} looks truncated`);
    for (const pattern of forbidden) {
      assert.ok(!pattern.test(text), `${name} must not depend on ${pattern}`);
    }
    assert.match(text, /^package dev\.crossdive\.helper;/m, `${name} package declaration`);
  }
});

test("android-helper: build.sh is executable and pins javac + d8 + min-api 29", () => {
  if (process.platform !== "win32") {
    // NTFS has no POSIX exec bit, so this half only means something on unix hosts.
    const stat = statSync(BUILD_SH);
    assert.ok((stat.mode & 0o111) !== 0, "android-helper/build.sh must be executable");
  }
  const script = readFileSync(BUILD_SH, "utf8");
  assert.match(script, /set -euo pipefail/, "build.sh must fail fast");
  assert.match(script, /javac/, "build.sh must compile with javac");
  assert.match(script, /-source 11 -target 11/, "javac target must stay at Java 11 level");
  assert.match(script, /--min-api 29/, "d8 must target min-api 29");
  assert.match(script, /helpers\/android-helper\.dex|OUT_DEX=/, "build.sh must write the shipped dex");
  assert.match(script, /200 \* 1024/, "build.sh must enforce the 200 KB budget");
});

/* ------------------------------------------------------------------ *
 * Protocol shape (mock HTTP server, no device)
 * ------------------------------------------------------------------ */

interface MockOptions {
  /** Route order: /health, /display/start, /screenshot, /stream, /tree, /app/start, ... */
  hits: string[];
}

async function startMock(): Promise<{ server: Server; base: string; options: MockOptions }> {
  const options: MockOptions = { hits: [] };
  const server = createServer((req, res) => {
    options.hits.push(`${req.method} ${req.url?.split("?")[0]}`);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const json = (body: unknown, extra: Record<string, string> = {}) => {
      res.writeHead(200, { "Content-Type": "application/json", ...extra });
      res.end(JSON.stringify(body));
    };
    switch (`${req.method} ${url.pathname}`) {
      case "GET /health":
        json({
          ok: true,
          version: CROSSDIVE_VERSION,
          displayId: 42,
          width: 720,
          height: 1600,
          apiLevel: 35,
          inputMode: "wait-for-result",
        } satisfies AndroidHealth & { inputMode: "wait-for-result" });
        return;
      case "POST /display/start":
        json({
          ok: true,
          displayId: 42,
          width: 720,
          height: 1600,
          streamPath: "/stream",
        } satisfies AndroidDisplayStartResponse);
        return;
      case "POST /display/stop":
        json({ ok: true });
        return;
      case "GET /screenshot":
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "X-Display-Width": "720",
          "X-Display-Height": "1600",
          "X-Display-Id": "42",
          "X-Frame-Id": "17",
        });
        res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return;
      case "GET /tree": {
        const element: AndroidTreeElement = {
          id: 0,
          role: "TextView",
          label: "设置",
          bounds: [0, 40, 500, 90],
          clickable: false,
          focused: false,
        };
        // first call = unsupported (the real device answer), second = populated shape
        const populated = options.hits.filter((h) => h === "GET /tree").length > 1;
        json(
          populated
            ? ({ ok: true, supported: true, displayId: 42, elements: [element] } satisfies AndroidTreeResponse)
            : ({ ok: true, supported: false, displayId: 42, elements: [] } satisfies AndroidTreeResponse)
        );
        return;
      }
      case "POST /app/start":
        json({ ok: true, taskId: 11260 });
        return;
      case "POST /tap":
      case "POST /swipe":
      case "POST /key":
      case "POST /type":
        json({ ok: true, inputMode: "wait-for-result" });
        return;
      case "POST /handoff":
        json({ ok: true, taskId: 11260 } satisfies AndroidHandoffResponse);
        return;
      default:
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "no route" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${address.port}`, options };
}

async function postJson<T>(base: string, route: string, body: unknown = {}): Promise<T> {
  const response = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200, `${route} must answer 200`);
  return (await response.json()) as T;
}

test("android-helper: /health matches AndroidHealth", async () => {
  const { server, base } = await startMock();
  try {
    const response = await fetch(`${base}/health`);
    assert.equal(response.status, 200);
    const health: AndroidHealth = (await response.json()) as AndroidHealth;
    assert.equal(health.ok, true);
    assert.equal(typeof health.version, "string");
    assert.equal(typeof health.displayId, "number");
    assert.equal(typeof health.width, "number");
    assert.equal(typeof health.height, "number");
    assert.equal(typeof health.apiLevel, "number");
    assert.deepEqual(Object.keys(health).sort(), [
      "apiLevel",
      "displayId",
      "height",
      "inputMode",
      "ok",
      "version",
      "width",
    ]);
  } finally {
    server.close();
  }
});

test("android-helper: /display/start matches AndroidDisplayStartResponse", async () => {
  const { server, base } = await startMock();
  try {
    const started = await postJson<AndroidDisplayStartResponse>(base, "/display/start", {});
    assert.equal(started.ok, true);
    assert.equal(started.displayId, 42);
    assert.equal(started.width, 720);
    assert.equal(started.height, 1600);
    assert.equal(started.streamPath, "/stream", "preview URL path is frozen by the contract");
    const stopped = await postJson<{ ok: boolean }>(base, "/display/stop", {});
    assert.equal(stopped.ok, true);
  } finally {
    server.close();
  }
});

test("android-helper: /screenshot returns JPEG bytes with X-Display-* headers", async () => {
  const { server, base } = await startMock();
  try {
    const response = await fetch(`${base}/screenshot?maxWidth=900`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/jpeg");
    assert.equal(response.headers.get("x-display-width"), "720");
    assert.equal(response.headers.get("x-display-height"), "1600");
    assert.equal(response.headers.get("x-display-id"), "42");
    assert.equal(response.headers.get("x-frame-id"), "17");
    const body = Buffer.from(await response.arrayBuffer());
    assert.ok(body.length >= 4);
    assert.equal(body[0], 0xff, "JPEG SOI");
    assert.equal(body[1], 0xd8, "JPEG SOI");
  } finally {
    server.close();
  }
});

test("android-helper: /tree matches AndroidTreeResponse for both support states", async () => {
  const { server, base } = await startMock();
  try {
    const unsupported: AndroidTreeResponse = (await (
      await fetch(`${base}/tree`)
    ).json()) as AndroidTreeResponse;
    assert.equal(unsupported.ok, true);
    assert.equal(unsupported.supported, false);
    assert.deepEqual(unsupported.elements, [], "unsupported tree must still be an empty array");
    assert.equal(typeof unsupported.displayId, "number");

    const supported: AndroidTreeResponse = (await (
      await fetch(`${base}/tree`)
    ).json()) as AndroidTreeResponse;
    assert.equal(supported.supported, true);
    const element = supported.elements[0]!;
    assert.equal(typeof element.id, "number");
    assert.equal(typeof element.role, "string");
    assert.equal(typeof element.label, "string");
    assert.equal(element.bounds.length, 4);
    for (const value of element.bounds) {
      assert.ok(value >= 0 && value <= 1000, "bounds are normalized to [0,1000]");
    }
    assert.equal(typeof element.clickable, "boolean");
  } finally {
    server.close();
  }
});

test("android-helper: action routes answer {ok:true} and /handoff carries taskId", async () => {
  const { server, base, options } = await startMock();
  try {
    assert.equal((await postJson<{ ok: boolean }>(base, "/tap", { x: 1, y: 2 })).ok, true);
    assert.equal(
      (await postJson<{ ok: boolean }>(base, "/swipe", { x1: 1, y1: 2, x2: 3, y2: 4 })).ok,
      true
    );
    assert.equal((await postJson<{ ok: boolean }>(base, "/key", { keyCode: 4 })).ok, true);
    assert.equal((await postJson<{ ok: boolean }>(base, "/type", { text: "蓝牙" })).ok, true);
    const app = await postJson<{ ok: boolean; taskId?: number }>(base, "/app/start", {
      packageName: "com.android.settings",
    });
    assert.equal(app.ok, true);
    assert.equal(typeof app.taskId, "number");
    const handoff = await postJson<AndroidHandoffResponse>(base, "/handoff", {});
    assert.equal(handoff.ok, true);
    assert.equal(handoff.taskId, 11260);
    assert.deepEqual(options.hits.slice(-5), [
      "POST /swipe",
      "POST /key",
      "POST /type",
      "POST /app/start",
      "POST /handoff",
    ]);
  } finally {
    server.close();
  }
});

test("android-helper: helper port constant is the frozen 27190", () => {
  assert.equal(ANDROID_HELPER_PORT, 27190);
});
