import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  MacOsDriver,
  findHelperSource,
  helperCachePath,
  helperSourceCandidates,
  helperSourceHash,
} from "../src/drivers/macos.js";
import { screenReadStatus } from "../src/runtime/screen-read.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeHelper = path.join(here, "fixtures", "fake-macos-helper.mjs");

function makeDriver(extra: Record<string, unknown> = {}): MacOsDriver {
  return new MacOsDriver({
    spawnCommand: { command: process.execPath, args: [fakeHelper] },
    skipCompile: true,
    ...extra,
  });
}

/** Fake helper with a working `permissions` command, served from an inline script. */
const PERMISSIONS_HELPER = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.cmd === "ping") return send({ id: req.id, ok: true, result: { pong: true, screenWidth: 900, screenHeight: 600 } });
  if (req.cmd === "permissions") return send({ id: req.id, ok: true, result: {
    accessibility: false,
    screenRecording: true,
    hints: ["open \\"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility\\""]
  }});
  if (req.cmd === "shutdown") { send({ id: req.id, ok: true, result: { ok: true } }); setTimeout(() => process.exit(0), 10); return; }
  send({ id: req.id, ok: true, result: {} });
});
`;

function makeInlineDriver(script: string): MacOsDriver {
  return new MacOsDriver({
    spawnCommand: { command: process.execPath, args: ["-e", script] },
    skipCompile: true,
  });
}

test("macos: helper hash is deterministic and cache path is stable", () => {
  const a = helperSourceHash("int main(){}");
  assert.equal(a, helperSourceHash("int main(){}"));
  assert.notEqual(a, helperSourceHash("int main(){return 1;}"));
  assert.match(helperCachePath(a).replace(/\\/g, "/"), /\.cache\/crossdive\/macos-helper-[0-9a-f]{16}$/);
});

test("macos: JSON-lines framing pairs ids and normalizes the AX tree", async () => {
  const drv = makeDriver();
  try {
    const devices = await drv.listDevices();
    assert.equal(devices[0].online, true);
    assert.equal(devices[0].os, "macos");

    const state = await drv.getScreenState("desktop");
    assert.equal(state.activeApp, "FakeApp");
    assert.equal(state.windowTitle, "Fake Window");
    assert.equal(state.elements.length, 2);
    assert.equal(state.elements[0].label, "Search");
    assert.deepEqual(state.elements[0].bounds, [200, 50, 300, 150]);
    assert.match(state.elementSummary, /\[1\] AXButton "Search" @\(250,100\)/);
    assert.equal(state.screenshotBase64, undefined);
  } finally {
    await drv.dispose();
  }
});

const BOUND_HELPER = `
const readline = require("node:readline");
let reads = 0;
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, cmd, params } = JSON.parse(line);
  const send = (result) => console.log(JSON.stringify({ id, ok: true, result }));
  if (cmd === "ping") return send({screenWidth:1000, screenHeight:500});
  if (cmd === "shutdown") { send({ok:true}); return process.exit(0); }
  if (cmd === "screen") return send({
    windowId:"123:456", windowTitle:"Query", width:1000, height:500,
    elements:[{id:2, role:"AXTextField", label:"Query", x:750, y:400, bounds:[600,350,900,450]}],
    ...(reads++ ? {note:"unavailable: foreground window changed during accessibility read"} : {})
  });
  if (["type", "click", "scroll", "key"].includes(cmd) &&
      (params.expectedWindowId !== "123:456" || params.expectedWindowTitle !== "Query")) {
    return console.log(JSON.stringify({ id, ok:false, error:"foreground window changed" }));
  }
  send({ok:true});
});
`;

test("macos: element cache and all inputs are bound to the observed foreground window", async () => {
  const drv = makeInlineDriver(BOUND_HELPER);
  try {
    const state = await drv.getScreenState("desktop");
    assert.equal(state.windowId, "123:456");
    const res = await drv.click("desktop", { elementId: 2, label: "Query" });
    assert.equal(res.ok, true);
    assert.deepEqual(res.coords, { x: 750, y: 400, px: 750, py: 200 });
    assert.match(res.message, /Clicking "Query"/);
    assert.ok((await drv.typeText("desktop", "测试🚀")).ok);
    assert.ok((await drv.keyPress("desktop", "home")).ok);
    assert.ok((await drv.scroll("desktop", { direction: "down" })).ok);
    drv.expectWindow("123:789", "Query");
    await assert.rejects(drv.typeText("desktop", "wrong window"), /foreground window changed/);
    const blocked = await drv.getScreenState("desktop");
    assert.equal(blocked.windowId, undefined);
    assert.equal(blocked.elements.length, 0);
    assert.equal((await drv.click("desktop", { elementId: 2 })).ok, false);
    await assert.rejects(drv.keyPress("desktop", "enter"), /foreground window changed/);
  } finally {
    await drv.dispose();
  }
});

const FOCUS_CONFLICT_NOTE =
  "unavailable: [focus-conflict] foreground application and accessibility focus disagree before read";

const STALE_READ_HELPER = `
const readline = require("node:readline");
let reads = 0;
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, cmd, params } = JSON.parse(line);
  const send = (result) => console.log(JSON.stringify({ id, ok: true, result }));
  if (cmd === "ping") return send({screenWidth:1000, screenHeight:500});
  if (cmd === "shutdown") { send({ok:true}); return process.exit(0); }
  if (cmd === "screen") {
    const read = reads++;
    if (read === 1) return send({
      windowId:"123:456", windowTitle:"Query",
      elements:[{id:2, role:"AXTextField", label:"Query", x:750, y:400, bounds:[600,350,900,450]}],
      screenshotBase64:"STALE_IMAGE", note:"${FOCUS_CONFLICT_NOTE}"
    });
    const fresh = read >= 2;
    return send({
      windowId: fresh ? "987:654" : "123:456",
      windowTitle: fresh ? "Fresh" : "Query", width:1000, height:500,
      elements:[{id: fresh ? 7 : 2, role:"AXTextField", label: fresh ? "Fresh" : "Query",
        x: fresh ? 500 : 750, y: fresh ? 250 : 400,
        bounds: fresh ? [400,200,600,300] : [600,350,900,450]}],
      ...(fresh ? {} : { screenshotBase64:"FIRST_IMAGE" })
    });
  }
  if (["click", "type", "key", "scroll"].includes(cmd)) {
    if (params.expectedWindowId === "987:654" && params.expectedWindowTitle === "Fresh") return send({ok:true});
    return console.log(JSON.stringify({ id, ok:false, error:"stale target" }));
  }
  send({ok:true});
});
`;

test("macos: a focus-conflict read discards stale window, elements, and screenshot until a fresh read", async () => {
  const drv = makeInlineDriver(STALE_READ_HELPER);
  try {
    const good = await drv.getScreenState("desktop");
    assert.equal(good.windowId, "123:456");
    assert.equal(good.elements[0].id, 2);
    assert.equal(good.screenshotBase64, "FIRST_IMAGE");
    assert.equal(screenReadStatus(good), "readable");

    const blocked = await drv.getScreenState("desktop");
    assert.equal(blocked.windowId, undefined);
    assert.deepEqual(blocked.elements, []);
    assert.equal(blocked.screenshotBase64, undefined);
    assert.equal(blocked.note, FOCUS_CONFLICT_NOTE);
    assert.equal(blocked.elementSummary, FOCUS_CONFLICT_NOTE);
    assert.equal(screenReadStatus(blocked), "unavailable");

    const staleClick = await drv.click("desktop", { elementId: 2 });
    assert.equal(staleClick.ok, false);
    assert.match(staleClick.message, /crossdive screen/);
    await assert.rejects(drv.click("desktop", { x: 250, y: 100 }), /focus-conflict/);
    await assert.rejects(drv.typeText("desktop", "stale text"), /focus-conflict/);

    const restored = await drv.getScreenState("desktop");
    assert.equal(restored.windowId, "987:654");
    assert.equal(screenReadStatus(restored), "readable");
    const click = await drv.click("desktop", { elementId: 7 });
    assert.equal(click.ok, true);
    assert.deepEqual(click.coords, { x: 500, y: 250, px: 500, py: 125 });
    assert.ok((await drv.typeText("desktop", "fresh text")).ok);
  } finally {
    await drv.dispose();
  }
});

test("macos: an unidentifiable window stays read-only", async () => {
  const drv = makeDriver();
  try {
    assert.throws(() => drv.expectWindow("123:0"), /identity/);
    const state = await drv.getScreenState("desktop");
    assert.equal(state.windowId, undefined);
    assert.ok(state.elements.length > 0);
    await assert.rejects(drv.typeText("desktop", "do not send"), /foreground window/);
  } finally {
    await drv.dispose();
  }
});

test("macos: clicking an unknown element id fails with a re-read hint, no crash", async () => {
  const drv = makeDriver();
  try {
    const res = await drv.click("desktop", { elementId: 99 });
    assert.equal(res.ok, false);
    assert.match(res.message, /run `crossdive screen` again/);
  } finally {
    await drv.dispose();
  }
});

test("macos: Esc×2 event trips the injected emergency stop", async () => {
  const reasons: string[] = [];
  const drv = makeDriver({ stop: { trigger: (r: string) => reasons.push(r) } });
  try {
    drv.expectWindow("123:456", "Fake Window");
    await drv.typeText("desktop", "@@STOP@@");
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(reasons, ["esc_double_tap"]);
  } finally {
    await drv.dispose();
  }
});

test("macos: helper errors surface as readable messages", async () => {
  const drv = makeDriver();
  try {
    await drv.ensureStarted();
    await assert.rejects(() => (drv as unknown as { request: (c: string) => Promise<unknown> }).request("fail"), /boom/);
  } finally {
    await drv.dispose();
  }
});

test("macos: helper source resolves inside a directory whose name has a space", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "crossdive space "));
  try {
    const pkg = path.join(root, "My Projects", "cross dive");
    const helperDir = path.join(pkg, "helpers");
    await fsp.mkdir(helperDir, { recursive: true });
    const helperFile = path.join(helperDir, "macos-helper.m");
    await fsp.writeFile(helperFile, "int main(){return 0;}\n", "utf8");

    const moduleUrl = pathToFileURL(path.join(pkg, "dist", "src", "drivers", "macos.js"));
    // ../../../ from dist/src/drivers lands on <pkg>, where helpers/ lives.
    const candidates = helperSourceCandidates(moduleUrl, path.join(root, "no-cwd"));
    assert.ok(
      candidates.some((c) => c === helperFile),
      `no candidate matched ${helperFile}: ${candidates.join(" | ")}`
    );
    for (const c of candidates) {
      assert.ok(!c.includes("%20"), `path stayed percent-encoded: ${c}`);
    }

    const found = findHelperSource(moduleUrl, path.join(root, "no-cwd"));
    assert.equal(found, helperFile);
    assert.equal(existsSync(found!), true);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("macos: checkPermissions() reports live TCC state and helper hints", async () => {
  const drv = makeInlineDriver(PERMISSIONS_HELPER);
  try {
    const perms = await drv.checkPermissions();
    assert.equal(perms.accessibility, false);
    assert.equal(perms.screenRecording, true);
    assert.equal(perms.hints?.length, 1);
    assert.match(String(perms.hints?.[0]), /Privacy_Accessibility/);
  } finally {
    await drv.dispose();
  }
});

test("macos: checkPermissions() degrades to false + hint when the helper rejects", async () => {
  const drv = makeDriver();
  try {
    const perms = await drv.checkPermissions();
    assert.equal(perms.accessibility, false);
    assert.equal(perms.screenRecording, false);
    assert.ok(perms.hints && perms.hints.length > 0);
    assert.match(String(perms.hints?.[0]), /permissions|helper/i);
  } finally {
    await drv.dispose();
  }
});
