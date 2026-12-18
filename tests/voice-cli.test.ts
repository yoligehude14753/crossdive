/**
 * `crossdive voice` + MCP `listen_voice` + doctor 第 5 项（语音/ASR，可选）。
 *
 * Run: node --import tsx --test tests/voice-cli.test.ts（仓库根目录执行）
 *
 * 全程离线：平台 registry 被 `setVoiceTestHooks()` 注入的假驱动替换，
 * ASR 客户端与 `runAgentLoop` 同样是注入的 mock —— 不录音、不联网、不点鼠标。
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { RunAgentOptions, RunResult } from "../src/agent/loop.js";
import { type AsrTranscribeOptions, main, setVoiceTestHooks } from "../src/cli.js";
import { formatDoctor, runDoctor } from "../src/commands/doctor.js";
import type { ActionResult, DeviceDriver, DeviceInfo, ScreenState } from "../src/contracts.js";
import { DriverRegistry } from "../src/drivers/registry.js";
import { TOOL_NAMES, buildServer } from "../src/mcp/server.js";
import { globalStop } from "../src/runtime/stop.js";

/* ------------------------------------------------------------------ *
 * Mock desktop driver with the duck-typed voice surface
 * ------------------------------------------------------------------ */

type ListenFn = (opts?: {
  lang?: string;
  maxSec?: number;
  onPartial?: (t: string) => void;
}) => Promise<{ ok: boolean; text?: string; onDevice?: boolean; code?: string; message?: string }>;

type RecordFn = (opts?: {
  outPath?: string;
  maxSec?: number;
  silenceMs?: number;
}) => Promise<{ ok: boolean; path?: string; durationMs?: number; reason?: string; code?: string; message?: string }>;

interface VoiceSurface {
  listenVoice?: ListenFn;
  recordVoice?: RecordFn;
}

const ACTION_OK: ActionResult = { ok: true, deviceId: "desktop", action: "mock", message: "ok" };

function makeDriver(surface: VoiceSurface = {}, log: string[] = []): DeviceDriver {
  const state: ScreenState = {
    deviceId: "desktop",
    kind: "desktop",
    activeApp: "MockApp",
    width: 1440,
    height: 900,
    elements: [],
    elementSummary: "",
  };
  const base = {
    kind: "desktop" as const,
    async listDevices(): Promise<DeviceInfo[]> {
      return [{ id: "desktop", kind: "desktop", name: "Mock", os: "mock", online: true, capabilities: [] }];
    },
    async getScreenState(): Promise<ScreenState> {
      return state;
    },
    async takeScreenshot() {
      return { base64: "", mimeType: "image/jpeg" as const, width: 1, height: 1, logicalWidth: 1, logicalHeight: 1 };
    },
    async click(): Promise<ActionResult> {
      return ACTION_OK;
    },
    async typeText(): Promise<ActionResult> {
      return ACTION_OK;
    },
    async keyPress(): Promise<ActionResult> {
      return ACTION_OK;
    },
    async scroll(): Promise<ActionResult> {
      return ACTION_OK;
    },
  };
  const driver = { ...base } as unknown as DeviceDriver & VoiceSurface;
  if (surface.listenVoice) {
    driver.listenVoice = (opts) => {
      log.push("listen");
      return surface.listenVoice!(opts);
    };
  }
  if (surface.recordVoice) {
    driver.recordVoice = (opts) => {
      log.push("record");
      return surface.recordVoice!(opts);
    };
  }
  return driver;
}

/** Run `main()` in-process while capturing stdout/stderr (the CLI writes directly). */
async function runCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const stdout = process.stdout as unknown as { write: (chunk: unknown) => boolean };
  const stderr = process.stderr as unknown as { write: (chunk: unknown) => boolean };
  const originalOut = stdout.write;
  const originalErr = stderr.write;
  stdout.write = (chunk: unknown) => {
    outChunks.push(String(chunk));
    return true;
  };
  stderr.write = (chunk: unknown) => {
    errChunks.push(String(chunk));
    return true;
  };
  try {
    const code = await main(argv);
    return { code, stdout: outChunks.join(""), stderr: errChunks.join("") };
  } finally {
    stdout.write = originalOut;
    stderr.write = originalErr;
    setVoiceTestHooks(null);
  }
}

/* ------------------------------------------------------------------ *
 * voice CLI
 * ------------------------------------------------------------------ */

test("voice: 原生 listenVoice 成功时不再调 recordVoice", async () => {
  const calls: string[] = [];
  setVoiceTestHooks({
    driver: makeDriver(
      {
        listenVoice: async () => ({ ok: true, text: "打开浏览器搜索今天的天气", onDevice: true }),
        recordVoice: async () => {
          calls.push("record-should-not-run");
          return { ok: true, path: "/tmp/nope.wav" };
        },
      },
      calls
    ),
    transcribe: async () => {
      calls.push("transcribe-should-not-run");
      return { ok: true, text: "wrong", backend: "mock" };
    },
  });

  const run = await runCli(["voice", "--lang", "zh-CN"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, "打开浏览器搜索今天的天气\n", "默认只打印纯文本");
  assert.deepEqual(calls, ["listen"], "原生识别成功就不该再录音/转写");
});

test("voice: 原生失败（speech_unavailable）回落 recordVoice + transcribe，stdout 是纯文本", async () => {
  const calls: string[] = [];
  const transcribeArgs: AsrTranscribeOptions[] = [];
  setVoiceTestHooks({
    driver: makeDriver(
      {
        listenVoice: async () => ({ ok: false, code: "speech_unavailable", message: "no on-device recognizer" }),
        recordVoice: async () => ({ ok: true, path: "/tmp/voice-1.wav", durationMs: 1234 }),
      },
      calls
    ),
    transcribe: async (opts) => {
      calls.push("transcribe");
      transcribeArgs.push(opts);
      return { ok: true, text: "把窗口最大化", backend: "gateway" };
    },
  });

  const run = await runCli([
    "voice",
    "--lang",
    "zh-CN",
    "--max-sec",
    "12",
    "--silence-ms",
    "900",
    "--asr-url",
    "http://127.0.0.1:9999/v1",
    "--asr-model",
    "whisper-1",
  ]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, "把窗口最大化\n");
  assert.deepEqual(calls, ["listen", "record", "transcribe"]);
  assert.equal(transcribeArgs.length, 1);
  assert.equal(transcribeArgs[0].wavPath, "/tmp/voice-1.wav");
  assert.equal(transcribeArgs[0].language, "zh-CN");
  assert.equal(transcribeArgs[0].asrUrl, "http://127.0.0.1:9999/v1");
  assert.equal(transcribeArgs[0].asrModel, "whisper-1");
  assert.equal(transcribeArgs[0].native instanceof Object, true, "转写器收得到 driver 作为 native 复用源");
});

test("voice --run: 转写文本当作 goal 交给 runAgentLoop 并打印摘要", async () => {
  let captured: RunAgentOptions | undefined;
  setVoiceTestHooks({
    driver: makeDriver({ listenVoice: async () => ({ ok: true, text: "打开设置并搜索蓝牙" }) }),
    runAgent: async (opts): Promise<RunResult> => {
      captured = opts;
      return {
        ok: true,
        goal: opts.goal,
        steps: [{ index: 1, tool: "click", args: {}, ok: true, message: "ok" }],
        stoppedReason: "completed",
        finalAnswer: "已在设置里搜索蓝牙",
      };
    },
  });

  const run = await runCli(["voice", "--run", "--max-steps", "7", "--model", "mock-model"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(captured?.goal, "打开设置并搜索蓝牙");
  assert.equal(captured?.maxSteps, 7);
  assert.equal(captured?.model, "mock-model");
  assert.match(run.stdout, /结果: 成功/);
  assert.match(run.stdout, /目标: 打开设置并搜索蓝牙/);
  assert.match(run.stdout, /回答: 已在设置里搜索蓝牙/);
});

test("voice: 静音短路 → （没有听到语音）+ exit 1", async () => {
  const calls: string[] = [];
  setVoiceTestHooks({
    driver: makeDriver(
      {
        listenVoice: async () => ({ ok: false, code: "speech_unavailable" }),
        recordVoice: async () => ({ ok: true, path: "/tmp/silent.wav", durationMs: 400 }),
      },
      calls
    ),
    transcribe: async () => ({ ok: true, text: "   ", backend: "silence-shortcut" }),
  });

  const run = await runCli(["voice"]);
  assert.equal(run.code, 1);
  assert.equal(run.stdout.trim(), "（没有听到语音）");
});

test("voice --json: 结构字段齐全", async () => {
  setVoiceTestHooks({
    driver: makeDriver({
      listenVoice: async () => ({ ok: false, code: "permission_denied" }),
      recordVoice: async () => ({ ok: true, path: "/tmp/voice-2.wav", durationMs: 1500 }),
    }),
    transcribe: async () => ({ ok: true, text: "打开终端", backend: "gateway" }),
  });

  const run = await runCli(["voice", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout.trim().split("\n").length, 1, "必须是单行 JSON");
  const payload = JSON.parse(run.stdout.trim()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(payload).sort(), ["backend", "durationMs", "ok", "path", "text"]);
  assert.equal(payload.ok, true);
  assert.equal(payload.text, "打开终端");
  assert.equal(payload.backend, "gateway");
  assert.equal(payload.durationMs, 1500);
  assert.equal(payload.path, "/tmp/voice-2.wav");
});

test("voice: 没有桌面驱动 / 没有录音能力时给出可读错误而不是堆栈", async () => {
  setVoiceTestHooks({ driver: makeDriver({}) });
  const run = await runCli(["voice", "--json"]);
  assert.equal(run.code, 1);
  const payload = JSON.parse(run.stdout.trim()) as { ok: boolean; error: string; fix?: string };
  assert.equal(payload.ok, false);
  assert.match(payload.error, /当前平台（.*）不支持录音/);
  assert.ok(payload.fix && payload.fix.length > 0, "必须给一条可复制的修复命令");
});

test("voice: 录音中触发 Esc×2（globalStop）→ exit 130 + 中止提示", async () => {
  setVoiceTestHooks({
    driver: makeDriver({
      listenVoice: () => {
        globalStop.trigger("esc_double_tap");
        return new Promise((resolve) => setTimeout(() => resolve({ ok: true, text: "late" }), 200));
      },
    }),
  });

  const run = await runCli(["voice"]);
  assert.equal(run.code, 130);
  assert.match(run.stdout, /已按 Esc×2 中止/);
  globalStop.reset();
});

/* ------------------------------------------------------------------ *
 * MCP 第 9 工具
 * ------------------------------------------------------------------ */

test("mcp: tools/list 含 listen_voice 且总数 9", async () => {
  assert.equal(TOOL_NAMES.length, 9);
  assert.ok((TOOL_NAMES as readonly string[]).includes("listen_voice"));

  const registry = new DriverRegistry();
  registry.register(makeDriver(), "mock", 10);
  const built = buildServer(registry);
  assert.deepEqual(built.toolNames, [...TOOL_NAMES]);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await built.server.connect(serverTransport);
  const client = new Client({ name: "voice-test", version: "0.0.1" }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 9);
    assert.ok(listed.tools.some((t) => t.name === "listen_voice"), "tools/list 必须出现 listen_voice");
    assert.deepEqual(listed.tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort());

    // 没有麦克风后端时：可读文本 + isError，而不是抛异常
    const res = await client.callTool({ name: "listen_voice", arguments: { lang: "zh-CN", max_sec: 5 } });
    assert.equal(res.isError, true);
    const body = (res.content as Array<{ type: string; text?: string }>)[0].text ?? "";
    assert.match(body, /microphone backend|speech recognition unavailable/i);
  } finally {
    await client.close();
    await built.server.close();
  }
});

/* ------------------------------------------------------------------ *
 * doctor 第 5 项（可选）
 * ------------------------------------------------------------------ */

test("doctor: 第 5 项 voice 存在、标记 optional，且永远不影响 report.ok", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "crossdive-doctor-voice-"));
  const driver = makeDriver();
  const base = { offline: true, home, platform: "linux" as const, desktopDriver: driver, timeoutMs: 300 };

  const withoutAsr = await runDoctor({ ...base, probeAsr: async () => ({ available: false }) });
  assert.equal(withoutAsr.checks.length, 6, "checks 变 6 项（第 6 项是 W5B 的 connectivity）");
  const voice = withoutAsr.checks[4];
  assert.equal(voice.id, "voice");
  assert.equal(voice.title, "语音/ASR（可选）");
  assert.equal(voice.optional, true);
  assert.equal(voice.ok, false);
  assert.match(voice.detail, /none — set CROSSDIVE_ASR_URL/);
  assert.equal(withoutAsr.ok, withoutAsr.checks.slice(0, 4).every((c) => c.ok), "ok 只看前 4 项");
  assert.match(formatDoctor(withoutAsr), /○ 语音\/ASR（可选）/);
  assert.match(formatDoctor(withoutAsr), /结论: \d\/4 通过/);

  const withAsr = await runDoctor({
    ...base,
    probeAsr: async () => ({ available: true, backend: "gateway", source: "gateway http://127.0.0.1:8000/v1" }),
  });
  assert.equal(withAsr.checks.length, 6);
  assert.equal(withAsr.checks[4].ok, true);
  assert.match(withAsr.checks[4].detail, /gateway http:\/\/127\.0\.0\.1:8000\/v1/);
  assert.equal(withAsr.ok, withoutAsr.ok, "ASR 可用与否不改变总 ok");
});
