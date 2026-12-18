import { test } from "node:test";
import assert from "node:assert/strict";
import { LinuxDriver, ydotoolKeySequence, ydotoolScanCode } from "../src/drivers/linux.js";

test("linux: never throws off-platform, reports readable reason", async () => {
  const drv = new LinuxDriver();
  const devices = await drv.listDevices();
  assert.equal(devices.length, 1);
  const d = devices[0];
  assert.equal(d.kind, "desktop");
  assert.equal(d.os, "linux");
  if (process.platform !== "linux") {
    assert.equal(d.online, false);
    assert.match(String(d.details?.reason), /linux/);
  }
});

test("linux: headless host degrades with a fixable message, not a crash", async () => {
  const drv = new LinuxDriver();
  const det = await drv.detect();
  if (process.platform !== "linux") {
    assert.equal(det.session, "headless");
    assert.ok(det.reason && det.reason.length > 10);
  } else if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    assert.equal(det.session, "headless");
  }
});

test("linux: click without a session returns ok:false instead of throwing", async () => {
  const drv = new LinuxDriver();
  if (process.platform === "linux" && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) return;
  const res = await drv.click("desktop", { x: 500, y: 500 });
  assert.equal(res.ok, false);
  assert.ok(res.message.length > 0);
});

test("linux: getScreenState rejects cleanly when headless", async () => {
  const drv = new LinuxDriver();
  if (process.platform === "linux" && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) return;
  await assert.rejects(() => drv.getScreenState("desktop"), /headless|desktop session|linux/i);
});

test("linux: ydotool key sequence presses then releases in reverse order", () => {
  // ctrl+c: ctrl(29) c(46) pressed, then lifted c then ctrl — ctrl must not stick.
  assert.deepEqual(ydotoolKeySequence("ctrl c"), ["29:1", "46:1", "46:0", "29:0"]);
  assert.deepEqual(ydotoolKeySequence("shift a"), ["42:1", "30:1", "30:0", "42:0"]);
  assert.deepEqual(ydotoolKeySequence("super left"), ["125:1", "105:1", "105:0", "125:0"]);
  assert.deepEqual(ydotoolKeySequence("Return"), ["28:1", "28:0"]);
});

test("linux: every ydotool key event is paired (no stuck modifier or key)", () => {
  const combos = ["ctrl c", "ctrl shift t", "alt tab", "a", "1", "f5", "Page_Up", "super space"];
  for (const combo of combos) {
    const seq = ydotoolKeySequence(combo);
    const presses = seq.filter((e) => e.endsWith(":1"));
    const releases = seq.filter((e) => e.endsWith(":0"));
    assert.equal(presses.length, releases.length, `${combo}: unbalanced ${seq.join(" ")}`);
    assert.equal(presses.length, combo.split(/\s+/).filter(Boolean).length, `${combo}: wrong press count`);
    for (const press of presses) {
      const code = press.slice(0, -2);
      assert.ok(releases.includes(`${code}:0`), `${combo}: ${code} pressed without release`);
    }
  }
});

test("linux: ydotool scan codes cover letters, digits and unknown-key fallback", () => {
  assert.equal(ydotoolScanCode("c"), 46);
  assert.equal(ydotoolScanCode("q"), 16);
  assert.equal(ydotoolScanCode("z"), 44);
  assert.equal(ydotoolScanCode("1"), 2);
  assert.equal(ydotoolScanCode("0"), 11);
  assert.equal(ydotoolScanCode("Return"), 28);
  assert.equal(ydotoolScanCode("Page_Up"), 104);
  // unknown keys still produce a press/release pair instead of being dropped
  assert.deepEqual(ydotoolKeySequence("frobnicate"), ["28:1", "28:0"]);
});
