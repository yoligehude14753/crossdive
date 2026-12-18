/**
 * Worker V1 — macOS voice: helper contract, WAV layout, TCC degradation, build wiring.
 *
 * Nothing here touches a real microphone or the TCC database: the helper is
 * replaced by an inline node script that speaks the exact same JSON-lines
 * protocol, so these tests are deterministic in CI and on a headless Mac.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { promises as fsp } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  HELPER_FRAMEWORKS,
  MacOsDriver,
  findHelperPlist,
  helperCompileArgs,
  helperPlistCandidates,
  helperSourceHash,
  type VoiceListenResult,
  type VoicePermissions,
  type VoiceRecordResult,
} from "../src/drivers/macos.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const plistPath = path.join(repoRoot, "helpers", "macos-info.plist");

/* ------------------------------------------------------------------ *
 * Fake helper: real WAV bytes, real JSON lines
 * ------------------------------------------------------------------ */

/** Builds a canonical 16 kHz / 16-bit / mono WAV in plain node (no deps). */
function wavBuilderScript(): string {
  return `
function buildWav(frames) {
  const rate = 16000, bits = 16, ch = 1;
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) data.writeInt16LE(Math.round(0.3 * 32767 * Math.sin(i / 8)), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(ch, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE((rate * ch * bits) / 8, 28);
  h.writeUInt16LE((ch * bits) / 8, 32);
  h.writeUInt16LE(bits, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
`;
}

/**
 * mode:
 *   "ok"            -> real WAV + ok:true
 *   "denied"        -> ok:false permission_denied
 *   "nomic"         -> ok:false no_microphone
 *   "listen-ok"     -> two partials, then ok:true onDevice
 *   "listen-nopack" -> ok:false speech_unavailable (result payload shape)
 *   "listen-hard"   -> top-level ok:false + error string (transport shape)
 */
function fakeHelperScript(mode: string): string {
  return `
const fs = require("node:fs");
const readline = require("node:readline");
${wavBuilderScript()}
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const mode = ${JSON.stringify(mode)};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const p = req.params || {};
  if (req.cmd === "ping") return send({ id: req.id, ok: true, result: { pong: true, screenWidth: 900, screenHeight: 600 } });
  if (req.cmd === "permissions") return send({ id: req.id, ok: true, result: {
    accessibility: true, screenRecording: false, microphone: false, speechRecognition: false,
    hints: ["open \\"x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone\\""] } });
  if (req.cmd === "voice_record") {
    if (mode === "denied") return send({ id: req.id, ok: true, result: {
      ok: false, code: "permission_denied", reason: "permission_denied", message: "microphone access not granted", rmsPeak: 0 } });
    if (mode === "nomic") return send({ id: req.id, ok: true, result: {
      ok: false, code: "no_microphone", reason: "no_microphone", message: "no audio input device is available" } });
    const outPath = p.outPath || ${JSON.stringify(path.join(os.tmpdir(), "cd-fake.wav"))};
    fs.writeFileSync(outPath, buildWav(1600));
    return send({ id: req.id, ok: true, result: {
      ok: true, path: outPath, durationMs: 100, rmsPeak: 0.21,
      sampleRate: 16000, channels: 1, bitsPerSample: 16 } });
  }
  if (req.cmd === "voice_listen") {
    if (mode === "listen-nopack") return send({ id: req.id, ok: true, result: {
      ok: false, code: "speech_unavailable", message: "no on-device language pack", text: "", onDevice: false } });
    if (mode === "listen-hard") return send({ id: req.id, ok: false, error: "speech recognizer died" });
    send({ event: "voice_partial", text: "\\u6253\\u5f00" });
    send({ event: "voice_partial", text: "\\u6253\\u5f00\\u6d4f\\u89c8\\u5668" });
    return send({ id: req.id, ok: true, result: { ok: true, text: "\\u6253\\u5f00\\u6d4f\\u89c8\\u5668", onDevice: true } });
  }
  if (req.cmd === "shutdown") {
    send({ id: req.id, ok: true, result: { ok: true } });
    setTimeout(() => process.exit(0), 5);
    return;
  }
  send({ id: req.id, ok: true, result: {} });
});
`;
}

function makeDriver(mode: string, extra: Record<string, unknown> = {}): MacOsDriver {
  return new MacOsDriver({
    spawnCommand: { command: process.execPath, args: ["-e", fakeHelperScript(mode)] },
    skipCompile: true,
    ...extra,
  });
}

/* ------------------------------------------------------------------ *
 * WAV validation (independent of the helper's own claim)
 * ------------------------------------------------------------------ */

interface WavInfo {
  dataLen: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
}

function parseWav(buf: Buffer): WavInfo {
  assert.ok(buf.length >= 44, "WAV must be at least one header");
  assert.equal(buf.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(buf.readUInt32LE(4), buf.length - 8, "RIFF size = file length - 8");
  assert.equal(buf.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(buf.subarray(12, 16).toString("ascii"), "fmt ");
  assert.equal(buf.readUInt32LE(16), 16, "PCM fmt chunk size");
  assert.equal(buf.readUInt16LE(20), 1, "format tag = PCM");
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const byteRate = buf.readUInt32LE(28);
  const blockAlign = buf.readUInt16LE(32);
  const bitsPerSample = buf.readUInt16LE(34);
  assert.equal(channels, 1, "mono");
  assert.equal(sampleRate, 16000, "16 kHz");
  assert.equal(bitsPerSample, 16, "16-bit");
  assert.equal(blockAlign, (channels * bitsPerSample) / 8);
  assert.equal(byteRate, sampleRate * blockAlign);
  assert.equal(buf.subarray(36, 40).toString("ascii"), "data");
  const dataLen = buf.readUInt32LE(40);
  assert.equal(buf.length, 44 + dataLen, "data chunk fills the rest of the file");
  assert.equal(dataLen % 2, 0, "PCM16 payload is even");
  return { dataLen, sampleRate, channels, bitsPerSample };
}

/* ------------------------------------------------------------------ *
 * 1. Info.plist (the anti-SIGABRT artifact)
 * ------------------------------------------------------------------ */

test("macos voice: info.plist declares both usage descriptions", async () => {
  const plist = await fsp.readFile(plistPath, "utf8");
  assert.match(plist, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(plist, /<plist version="1\.0">/);
  assert.match(plist, /<key>NSMicrophoneUsageDescription<\/key>\s*<string>CrossDive records a short voice command for your local agent\.<\/string>/);
  assert.match(
    plist,
    /<key>NSSpeechRecognitionUsageDescription<\/key>\s*<string>CrossDive transcribes your voice on-device to drive your Mac\.<\/string>/
  );
  // The plugin path probe must resolve to a file that really exists.
  const found = findHelperPlist();
  assert.equal(found, plistPath);
  assert.equal(helperPlistCandidates(undefined, repoRoot).includes(plistPath), true);
});

/* ------------------------------------------------------------------ *
 * 2. clang wiring
 * ------------------------------------------------------------------ */

test("macos voice: compile args embed the plist and link AVFoundation + Speech", () => {
  const args = helperCompileArgs("/tmp/macos-helper.m", "/tmp/out", plistPath);
  assert.ok(HELPER_FRAMEWORKS.includes("AVFoundation"));
  assert.ok(HELPER_FRAMEWORKS.includes("Speech"));
  for (const framework of ["AppKit", "ApplicationServices", "CoreGraphics", "Foundation", "AVFoundation", "Speech"]) {
    const at = args.indexOf(framework);
    assert.ok(at > 0, `${framework} must be linked`);
    assert.equal(args[at - 1], "-framework");
  }
  const sect = args.indexOf("-sectcreate");
  assert.ok(sect >= 0, "-sectcreate missing — TCC would SIGABRT the helper");
  assert.deepEqual(args.slice(sect, sect + 4), ["-sectcreate", "__TEXT", "__info_plist", plistPath]);
  assert.equal(args[args.length - 3], "-o");
  assert.equal(args[args.length - 2], "/tmp/out");
  assert.equal(args[args.length - 1], "/tmp/macos-helper.m", "source is the last argv");
  assert.ok(args.includes("-fobjc-arc"));
  // Without the plist path the flag disappears (a bare helper is still buildable).
  assert.equal(helperCompileArgs("/tmp/a.m", "/tmp/b").includes("-sectcreate"), false);
});

/* ------------------------------------------------------------------ *
 * 3. plist participates in the cache key
 * ------------------------------------------------------------------ */

test("macos voice: helper hash covers the .m and the .plist", () => {
  const source = "int main(void){return 0;}";
  const plistA = "<plist><dict/></plist>";
  const plistB = "<plist><dict><key>NSMicrophoneUsageDescription</key></dict></plist>";
  const base = helperSourceHash(source);
  const withA = helperSourceHash(source, plistA);
  assert.equal(withA, helperSourceHash(source, plistA), "stable for the same inputs");
  assert.notEqual(base, withA, "adding the plist must change the key");
  assert.notEqual(withA, helperSourceHash(source, plistB), "editing the plist must change the key");
  assert.notEqual(helperSourceHash(source, plistB), helperSourceHash("int main(void){return 1;}", plistB));
  // The legacy single-argument call still behaves like before (compat).
  assert.match(base, /^[0-9a-f]{64}$/);
});

/* ------------------------------------------------------------------ *
 * 4. voice_record round trip + WAV header
 * ------------------------------------------------------------------ */

test("macos voice: recordVoice round-trips the protocol and yields a valid 16k/16/mono WAV", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cd-voice-"));
  const outPath = path.join(dir, "rec.wav");
  const drv = makeDriver("ok");
  try {
    const result: VoiceRecordResult = await drv.recordVoice({ outPath, maxSec: 3, silenceMs: 800 });
    assert.equal(result.ok, true);
    assert.equal(result.path, outPath);
    assert.equal(result.durationMs, 100);
    assert.equal(result.rmsPeak, 0.21);
    const buf = await fsp.readFile(outPath);
    const info = parseWav(buf);
    assert.equal(info.dataLen, 3200);
    assert.equal(info.dataLen, buf.length - 44);
  } finally {
    await drv.dispose();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("macos voice: real helper encoder produces the same header (skipped when unbuilt)", async (t) => {
  const helper = "/tmp/v1-helper";
  if (!existsSync(helper)) {
    t.skip("helpers/macos-helper.m not compiled at /tmp/v1-helper");
    return;
  }
  const out = path.join(os.tmpdir(), `cd-selftest-${process.pid}.wav`);
  const stdout = execFileSync(helper, ["--self-test-wav", out], { encoding: "utf8" });
  const parsed = JSON.parse(stdout.trim()) as { ok: boolean; bytes: number; pcmBytes: number };
  assert.equal(parsed.ok, true);
  const info = parseWav(await fsp.readFile(out));
  assert.equal(info.dataLen, parsed.pcmBytes);
  assert.equal(parsed.bytes, 44 + parsed.pcmBytes);
  await fsp.rm(out, { force: true });
});

/* ------------------------------------------------------------------ *
 * 5. structured degradation — never a throw
 * ------------------------------------------------------------------ */

test("macos voice: permission_denied and no_microphone come back as structured results", async () => {
  for (const [mode, code, reason] of [
    ["denied", "permission_denied", "permission_denied"],
    ["nomic", "no_microphone", "no_microphone"],
  ] as const) {
    const drv = makeDriver(mode);
    try {
      const result = await drv.recordVoice({ maxSec: 2 });
      assert.equal(result.ok, false, `${mode} must not succeed`);
      assert.equal(result.code, code);
      assert.equal(result.reason, reason);
      assert.match(String(result.message), /microphone|audio/i);
      assert.equal(result.path, undefined, "a failed capture writes no file");
    } finally {
      await drv.dispose();
    }
  }
});

/* ------------------------------------------------------------------ *
 * 6. voice_listen streaming + degradation
 * ------------------------------------------------------------------ */

test("macos voice: listenVoice forwards voice_partial events in order, then the final text", async () => {
  const drv = makeDriver("listen-ok");
  const partials: string[] = [];
  try {
    const result: VoiceListenResult = await drv.listenVoice({
      lang: "zh-CN",
      maxSec: 3,
      onPartial: (t) => partials.push(t),
    });
    assert.equal(result.ok, true);
    assert.equal(result.text, "打开浏览器");
    assert.equal(result.onDevice, true);
    assert.deepEqual(partials, ["打开", "打开浏览器"]);
  } finally {
    await drv.dispose();
  }
});

test("macos voice: speech_unavailable degrades instead of throwing", async () => {
  // Result-payload failure (what the real helper emits)
  const drv = makeDriver("listen-nopack");
  try {
    const result = await drv.listenVoice({ lang: "zh-CN", maxSec: 3 });
    assert.equal(result.ok, false);
    assert.equal(result.code, "speech_unavailable");
    assert.match(String(result.message), /language pack/);
    assert.equal(result.text, "");
    assert.equal(result.onDevice, false);
  } finally {
    await drv.dispose();
  }

  // Transport-level helper error (top-level ok:false) maps to code "error".
  const drv2 = makeDriver("listen-hard");
  try {
    const result = await drv2.listenVoice({ maxSec: 2 });
    assert.equal(result.ok, false);
    assert.equal(result.code, "error");
    assert.match(String(result.message), /speech recognizer died/);
  } finally {
    await drv2.dispose();
  }
});

test("macos voice: a dying helper surfaces as an error result, not an exception", async () => {
  const drv = new MacOsDriver({
    spawnCommand: { command: process.execPath, args: ["-e", "process.exit(7)"] },
    skipCompile: true,
  });
  const recorded = await drv.recordVoice({ maxSec: 1 });
  assert.equal(recorded.ok, false);
  assert.equal(recorded.code, "error");
  const listened = await drv.listenVoice({ maxSec: 1 });
  assert.equal(listened.ok, false);
  assert.equal(listened.code, "error");
});

/* ------------------------------------------------------------------ *
 * 7. permissions stays backward compatible
 * ------------------------------------------------------------------ */

test("macos voice: permissions gains microphone/speechRecognition without touching desktop semantics", async () => {
  const drv = makeDriver("ok");
  try {
    /* contracts.ts is frozen: the voice fields are an additive, driver-local
       extension, so the test reads them through the driver's own type. */
    const perms: VoicePermissions & Awaited<ReturnType<MacOsDriver["checkPermissions"]>> =
      await drv.checkPermissions();
    assert.equal(perms.accessibility, true);
    assert.equal(perms.screenRecording, false);
    assert.equal(perms.microphone, false);
    assert.equal(perms.speechRecognition, false);
    assert.equal(perms.hints?.length, 1);

    const devices = await drv.listDevices();
    assert.ok(devices[0].capabilities.includes("voice"));
  } finally {
    await drv.dispose();
  }
});
