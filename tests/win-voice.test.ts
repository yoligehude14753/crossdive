/**
 * Windows voice recording: `voice_record` protocol + WAV header contract
 * + degradation paths (Windows no microphone / helper error, Linux no recorder).
 *
 * The fake helper is generated into the OS temp dir at run time so this test
 * never touches tests/fixtures (shared with the other worker's protocol tests)
 * and can be run on any host:
 *
 *   node --import tsx --test tests/win-voice.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  WindowsDriver,
  parseWavHeader,
  readWavHeader,
  type VoiceRecordResult,
  type WindowsDriverOptions,
} from "../src/drivers/windows.js";
import { LinuxDriver } from "../src/drivers/linux.js";

/* ------------------------------------------------------------------ *
 * Fake helper: speaks the JSON-lines protocol, writes a real WAV file
 * ------------------------------------------------------------------ */

const FAKE_HELPER = `import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";

const mode = process.env.FAKE_VOICE ?? "ok";

function wav(samples) {
  const data = Buffer.alloc(samples * 2); // 16-bit mono silence
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVE", 8, "ascii");
  head.write("fmt ", 12, "ascii");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16000, 24);
  head.writeUInt32LE(32000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36, "ascii");
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const emit = (p) => process.stdout.write(JSON.stringify(p) + "\\n");

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const id = String(req.id ?? "0");
  const cmd = String(req.cmd ?? "");
  const params = req.params ?? {};

  if (cmd === "ping") {
    emit({ event: "ready", detail: "fake voice helper" });
    emit({ id, ok: true, result: {
      name: "crossdive-win-helper", version: "0.1.0", os: "windows", sessionId: 1,
      screen: { left: 0, top: 0, width: 1024, height: 768 },
      overlay: { available: true, error: null, uiThreadId: 9, statusHwnd: 1, statusExStyle: 0, statusFlags: {} },
      escHook: { installed: true, error: null, handle: 1, doubleTaps: 0 },
    }});
    return;
  }
  if (cmd === "voice_record") {
    if (process.env.FAKE_VOICE_LOG) {
      writeFileSync(process.env.FAKE_VOICE_LOG, JSON.stringify({ cmd, params }) + "\\n", { flag: "a" });
    }
    if (mode === "no_mic") {
      emit({ id, ok: true, result: { ok: false, code: "no_microphone", message: "waveInGetNumDevs()=0: no capture device" } });
      return;
    }
    if (mode === "error") {
      emit({ id, ok: false, error: "System.AccessViolationException: waveInStart", code: "exception" });
      return;
    }
    const out = params.outPath ?? "voice.wav";
    writeFileSync(out, wav(16000)); // 1.000 s @ 16 kHz / mono / 16-bit
    emit({ id, ok: true, result: {
      ok: true, path: out,
      durationMs: 1,              // deliberately wrong: the driver must trust the header
      rmsPeak: 0.04213,
      reason: mode === "esc" ? "esc" : "silence_timeout",
      echo: { maxSec: params.maxSec, silenceMs: params.silenceMs, outPath: params.outPath ?? null },
    }});
    return;
  }
  if (cmd === "shutdown") {
    emit({ id, ok: true, result: { bye: true } });
    process.exit(0);
  }
  emit({ id, ok: false, error: "unknown cmd: " + cmd, code: "unknown_command" });
});
`;

let dir = "";
let helperPath = "";

async function setup(): Promise<void> {
  if (helperPath) return;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "crossdive-voice-test-"));
  helperPath = path.join(dir, "fake-voice-helper.mjs");
  await fs.writeFile(helperPath, FAKE_HELPER, "utf8");
}

async function readCalls(): Promise<Array<{ cmd: string; params: Record<string, unknown> }>> {
  const file = path.join(dir, "calls.jsonl");
  try {
    const text = await fs.readFile(file, "utf8");
    return text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { cmd: string; params: Record<string, unknown> });
  } catch {
    return [];
  }
}

function makeDriver(env: Record<string, string> = {}, options: Partial<WindowsDriverOptions> = {}): WindowsDriver {
  return new WindowsDriver({
    launch: { command: process.execPath, args: [helperPath], env: { ...env, FAKE_VOICE_LOG: path.join(dir, "calls.jsonl") } },
    requestTimeoutMs: 5000,
    screenTimeoutMs: 5000,
    logger: () => undefined,
    ...options,
  });
}

async function withDriver<T>(
  fn: (driver: WindowsDriver) => Promise<T>,
  env: Record<string, string> = {}
): Promise<T> {
  await setup();
  await fs.rm(path.join(dir, "calls.jsonl"), { force: true });
  const driver = makeDriver(env);
  try {
    return await fn(driver);
  } finally {
    await driver.dispose();
  }
}

/* ------------------------------------------------------------------ *
 * 1. Protocol round-trip
 * ------------------------------------------------------------------ */

test("voice_record: round-trips through the helper and defaults maxSec=20 / silenceMs=1500", async () => {
  await setup();
  const out = path.join(dir, "round-trip.wav");
  await withDriver(async (driver) => {
    const res: VoiceRecordResult = await driver.recordVoice({ outPath: out });
    assert.equal(res.ok, true);
    assert.equal(res.path, out);
    assert.equal(res.reason, "silence_timeout");
    assert.equal(res.rmsPeak, 0.0421);
    // durationMs comes from the real 44-byte header, not the helper's claim of 1ms.
    assert.equal(res.durationMs, 1000);
    assert.equal(res.code, undefined);
  });
  const calls = await readCalls();
  assert.deepEqual(calls, [{ cmd: "voice_record", params: { maxSec: 20, silenceMs: 1500, outPath: out } }]);
});

test("voice_record: custom maxSec/silenceMs are forwarded verbatim", async () => {
  await setup();
  const out = path.join(dir, "forwarded.wav");
  await withDriver(async (driver) => {
    const res = await driver.recordVoice({ outPath: out, maxSec: 3, silenceMs: 800 });
    assert.equal(res.ok, true);
    assert.equal(res.durationMs, 1000);
  });
  const calls = await readCalls();
  assert.deepEqual(calls, [{ cmd: "voice_record", params: { maxSec: 3, silenceMs: 800, outPath: out } }]);
});

test("voice_record: esc abort keeps the partial file and reports reason esc", async () => {
  await setup();
  const out = path.join(dir, "esc.wav");
  await withDriver(
    async (driver) => {
      const res = await driver.recordVoice({ outPath: out, maxSec: 5 });
      assert.equal(res.ok, true);
      assert.equal(res.reason, "esc");
      assert.equal(res.path, out);
    },
    { FAKE_VOICE: "esc" }
  );
});

/* ------------------------------------------------------------------ *
 * 2. WAV 44-byte header contract
 * ------------------------------------------------------------------ */

test("wav: the recorded file carries a standard 44-byte RIFF/WAVE PCM header", async () => {
  await setup();
  const out = path.join(dir, "header.wav");
  await withDriver(async (driver) => {
    await driver.recordVoice({ outPath: out });
  });
  const buf = await fs.readFile(out);
  assert.equal(buf.length, 44 + 32000);
  assert.equal(buf.toString("ascii", 0, 4), "RIFF");
  assert.equal(buf.readUInt32LE(4), 36 + 32000);
  assert.equal(buf.toString("ascii", 8, 12), "WAVE");
  assert.equal(buf.toString("ascii", 12, 16), "fmt ");
  assert.equal(buf.readUInt32LE(16), 16);
  assert.equal(buf.readUInt16LE(20), 1, "PCM format tag");
  assert.equal(buf.readUInt16LE(22), 1, "mono");
  assert.equal(buf.readUInt32LE(24), 16000, "16 kHz");
  assert.equal(buf.readUInt32LE(28), 32000, "byte rate");
  assert.equal(buf.readUInt16LE(32), 2, "block align");
  assert.equal(buf.readUInt16LE(34), 16, "16-bit");
  assert.equal(buf.toString("ascii", 36, 40), "data");
  assert.equal(buf.readUInt32LE(40), 32000);

  const info = parseWavHeader(buf);
  assert.ok(info);
  assert.deepEqual(
    { ...info },
    {
      riff: true,
      wave: true,
      pcm: true,
      channels: 1,
      sampleRate: 16000,
      bitsPerSample: 16,
      dataBytes: 32000,
      durationMs: 1000,
    }
  );
  assert.equal(parseWavHeader(buf.subarray(0, 43)), null, "short buffer is rejected");
  assert.equal(parseWavHeader(Buffer.alloc(64)), null, "non-RIFF buffer is rejected");
  assert.equal((await readWavHeader(out))?.durationMs, 1000);
  assert.equal(await readWavHeader(path.join(dir, "missing.wav")), null);
});

/* ------------------------------------------------------------------ *
 * 3. Degradation
 * ------------------------------------------------------------------ */

test("windows: no microphone degrades to ok:false + reason no_microphone (never throws)", async () => {
  await setup();
  await withDriver(
    async (driver) => {
      const res = await driver.recordVoice({ maxSec: 2 });
      assert.equal(res.ok, false);
      assert.equal(res.code, "no_microphone");
      assert.equal(res.reason, "no_microphone");
      assert.match(res.message ?? "", /no capture device/);
      assert.equal(res.path, undefined);
    },
    { FAKE_VOICE: "no_mic" }
  );
});

test("windows: a helper-side exception degrades to ok:false + reason error (never throws)", async () => {
  await setup();
  await withDriver(
    async (driver) => {
      const res = await driver.recordVoice({ maxSec: 2 });
      assert.equal(res.ok, false);
      assert.equal(res.reason, "error");
      assert.match(res.message ?? "", /AccessViolation/);
    },
    { FAKE_VOICE: "error" }
  );
});

test("linux: with no recorder on PATH voice recording explains what to install", async () => {
  const empty = await fs.mkdtemp(path.join(os.tmpdir(), "crossdive-empty-bin-"));
  const savedPath = process.env.PATH;
  process.env.PATH = empty;
  try {
    const driver = new LinuxDriver();
    const res: VoiceRecordResult = await driver.recordVoice({ maxSec: 1 });
    assert.equal(res.ok, false);
    assert.equal(res.code, "no_recorder");
    assert.equal(res.reason, "no_microphone");
    assert.match(res.message ?? "", /pulseaudio-utils \/ alsa-utils \/ ffmpeg/);
    assert.equal(res.path, undefined);
  } finally {
    process.env.PATH = savedPath;
  }
});
