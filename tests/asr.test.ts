/**
 * ASR reuse router tests (Worker V3a — `src/runtime/asr.ts`).
 *
 * Run: node --import tsx --test tests/asr.test.ts   (from the repo root)
 *
 * Everything here is hermetic: HTTP is either a loopback `http.Server` we own
 * or a monkey-patched `fetch`; no test touches the real internet, and every
 * test that must not find a local CLI sets `PATH` to an empty directory.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { isAllZeroPcm16, isUsableGgmlModel, parseWav, probeAsr, transcribe } from "../src/runtime/asr.js";

const WORK = mkdtempSync(path.join(tmpdir(), "crossdive-asr-test-"));
const EMPTY_BIN = path.join(WORK, "empty-bin");
mkdirSync(EMPTY_BIN, { recursive: true });

after(() => {
  rmSync(WORK, { recursive: true, force: true });
});

const TOUCHED_ENV = [
  "CROSSDIVE_ASR_URL",
  "CROSSDIVE_ASR_KEY",
  "CROSSDIVE_ASR_KEY_FILE",
  "CROSSDIVE_ASR_MODEL",
  "CROSSDIVE_ASR_MODEL_DIR",
  "CROSSDIVE_TEST_ARGS_FILE",
  "CROSSDIVE_TEST_WHISPER_MODEL",
  "WHISPER_BASE_URL",
  "OPENAI_API_KEY",
  "PATH",
];

/** Captured before any test nukes `PATH` — the real-model test needs it back. */
const ORIGINAL_PATH = process.env.PATH ?? "";

/** A real ggml model is >1 MiB and starts with the ggml magic (`lmgg` on disk). */
function fakeGgmlModel(file: string, bytes = 1_048_576): string {
  const buf = Buffer.alloc(bytes);
  buf.write("lmgg", 0, "latin1");
  writeFileSync(file, buf);
  return file;
}

/** Drop every ASR-related env var; returns a restore thunk. */
function isolateEnv(): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of TOUCHED_ENV) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** Make sure `mlx_whisper` / `whisper-cli` / ... can never be found. */
function hideLocalClis(): void {
  process.env.PATH = EMPTY_BIN;
}

let fileSeq = 0;
function writeWav(pcm: Buffer, label = "voice"): string {
  const file = path.join(WORK, `${label}-${fileSeq++}.wav`);
  writeFileSync(file, wav(pcm));
  return file;
}

/* ------------------------------------------------------------------ *
 * WAV fixtures
 * ------------------------------------------------------------------ */

function riff(chunks: Array<{ id: string; body: Buffer }>): Buffer {
  const parts: Buffer[] = [];
  for (const chunk of chunks) {
    const head = Buffer.alloc(8);
    head.write(chunk.id, 0, "latin1");
    head.writeUInt32LE(chunk.body.length, 4);
    parts.push(head, chunk.body);
    if (chunk.body.length % 2 === 1) parts.push(Buffer.alloc(1));
  }
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length + 4, 4);
  head.write("WAVE", 8, "latin1");
  return Buffer.concat([head, body]);
}

function fmtChunk(): Buffer {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); // PCM
  fmt.writeUInt16LE(1, 2); // mono
  fmt.writeUInt32LE(16_000, 4);
  fmt.writeUInt32LE(32_000, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14);
  return fmt;
}

/** Extended `WAVE_FORMAT_EXTENSIBLE` fmt chunk (40 bytes) — must parse too. */
function fmtChunkExtensible(): Buffer {
  const fmt = Buffer.alloc(40);
  fmt.writeUInt16LE(0xfffe, 0);
  fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(16_000, 4);
  fmt.writeUInt32LE(32_000, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14);
  fmt.writeUInt16LE(22, 16);
  fmt.writeUInt16LE(16, 18);
  fmt.writeUInt32LE(0, 20);
  Buffer.from("0100000000001000800000aa00389b71", "hex").copy(fmt, 24);
  return fmt;
}

function wav(pcm: Buffer): Buffer {
  return riff([
    { id: "fmt ", body: fmtChunk() },
    { id: "data", body: pcm },
  ]);
}

function silentPcm(bytes = 3200): Buffer {
  return Buffer.alloc(bytes);
}

/** 100 ms of 440 Hz at 16 kHz — unmistakably "not silence". */
function tonePcm(samples = 1600): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 16_000) * 8000), i * 2);
  }
  return buf;
}

/* ------------------------------------------------------------------ *
 * HTTP + fetch helpers
 * ------------------------------------------------------------------ */

interface MockServer {
  base: string;
  close: () => Promise<void>;
}

async function startServer(
  handler: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void,
): Promise<MockServer> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => handler(req, Buffer.concat(chunks), res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function requestUrl(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return String((input as { url?: string })?.url ?? input);
}

/**
 * Let only `allowed` prefixes hit the network; every other loopback request
 * fails immediately so a stray local service can never answer a test.
 */
function guardLoopback(...allowed: string[]): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    const url = requestUrl(input);
    if (/127\.0\.0\.1|localhost/.test(url) && !allowed.some((p) => url.startsWith(p))) {
      return Promise.reject(new TypeError("loopback probing disabled in tests"));
    }
    return real(input as RequestInfo, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

function formField(body: Buffer, name: string): string | undefined {
  const text = body.toString("latin1");
  const match = text.match(new RegExp(`name="${name}"\\r\\n\\r\\n([\\s\\S]*?)\\r\\n--`));
  return match?.[1];
}

interface AsrGatewayState {
  posts: number;
  /** Every request line the server saw — silence must leave this empty. */
  requests: string[];
  bodies: Buffer[];
  headers: http.IncomingHttpHeaders[];
}

/**
 * A *real* OpenAI-compatible ASR server on loopback: `POST /v1/audio/transcriptions`
 * reads the multipart body and answers `{ text }`. No fetch patching — this is
 * the end-to-end contract a gateway has to satisfy.
 */
async function startAsrGateway(text = "打开设置"): Promise<MockServer & { state: AsrGatewayState }> {
  const state: AsrGatewayState = { posts: 0, requests: [], bodies: [], headers: [] };
  const server = await startServer((req, body, res) => {
    state.requests.push(`${req.method ?? "?"} ${req.url ?? "?"}`);
    if (req.method === "POST" && req.url === "/v1/audio/transcriptions") {
      state.posts++;
      state.bodies.push(body);
      state.headers.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "whisper-1" }] }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  return { ...server, state };
}

/** Drop an executable stub CLI into its own directory on PATH. */
function installStubCli(dirName: string, name: string, body: string): { binDir: string; binPath: string } {
  const binDir = path.join(WORK, dirName);
  mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, name);
  writeFileSync(binPath, body, { mode: 0o755 });
  return { binDir, binPath };
}

/* ------------------------------------------------------------------ *
 * 1. Silence short-circuit — zero bytes, zero requests
 * ------------------------------------------------------------------ */

test("全零 PCM16 WAV：silence-shortcut 且不发任何 HTTP 请求", async () => {
  const restoreEnv = isolateEnv();
  const wavPath = writeWav(silentPcm(), "silent");
  let requests = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_input: unknown) => {
    requests++;
    return Promise.reject(new TypeError("no network allowed in the silence test"));
  }) as typeof fetch;
  try {
    const res = await transcribe({ wavPath, asrUrl: "http://127.0.0.1:9/v1", asrModel: "whisper-1" });
    assert.equal(res.ok, true);
    assert.equal(res.text, "");
    assert.equal(res.backend, "silence-shortcut");
    assert.equal(res.error, undefined);
    assert.equal(requests, 0, "静音短路必须一个字节都不上传");
  } finally {
    globalThis.fetch = realFetch;
    restoreEnv();
  }
});

test("长度为 0 的 data 段同样短路（空音频不上传）", async () => {
  const restoreEnv = isolateEnv();
  const wavPath = writeWav(Buffer.alloc(0), "empty");
  let requests = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_input: unknown) => {
    requests++;
    return Promise.reject(new TypeError("no network allowed"));
  }) as typeof fetch;
  try {
    const res = await transcribe({ wavPath, asrUrl: "http://127.0.0.1:9/v1" });
    assert.equal(res.backend, "silence-shortcut");
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = realFetch;
    restoreEnv();
  }
});

/* ------------------------------------------------------------------ *
 * 2. Multipart contract + key-file auth
 * ------------------------------------------------------------------ */

test("multipart：file=voice.wav / model / response_format，Authorization 来自 key 文件", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const keyFile = path.join(WORK, "asr.key");
  writeFileSync(keyFile, "  sk-live-token-abc123  \n", { mode: 0o600 });

  const bodies: Buffer[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  const server = await startServer((_req, body, res) => {
    bodies.push(body);
    headers.push(_req.headers);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ text: "  今天天气不错  " }));
  });
  const restoreFetch = guardLoopback(server.base);
  try {
    const wavPath = writeWav(tonePcm(), "tone");
    const res = await transcribe({
      wavPath,
      asrUrl: server.base,
      asrModel: "qwen3-asr-1.7b",
      language: "zh-CN",
      asrKeyFile: keyFile,
      timeoutMs: 8000,
    });

    assert.equal(res.ok, true);
    assert.equal(res.text, "今天天气不错");
    assert.equal(res.backend, "gateway");
    assert.equal(res.source, `${server.base}/v1/audio/transcriptions`);
    assert.equal(bodies.length, 1);

    const body = bodies[0];
    const contentType = String(headers[0]["content-type"] ?? "");
    assert.match(contentType, /^multipart\/form-data; boundary=/);
    assert.equal(headers[0].authorization, "Bearer sk-live-token-abc123");
    assert.match(body.toString("latin1"), /name="file"; filename="voice\.wav"/);
    assert.match(body.toString("latin1"), /Content-Type: audio\/wav/);
    assert.equal(formField(body, "model"), "qwen3-asr-1.7b");
    assert.equal(formField(body, "response_format"), "json");
    assert.equal(formField(body, "language"), "zh-CN");
  } finally {
    restoreFetch();
    await server.close();
    restoreEnv();
  }
});

test("没有 token 时不发 Authorization 头", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const seen: http.IncomingHttpHeaders[] = [];
  const server = await startServer((req, _body, res) => {
    seen.push(req.headers);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ text: "ok" }));
  });
  const restoreFetch = guardLoopback(server.base);
  try {
    const res = await transcribe({ wavPath: writeWav(tonePcm(), "tone2"), asrUrl: server.base, asrModel: "whisper-1", timeoutMs: 8000 });
    assert.equal(res.ok, true);
    assert.equal(seen[0].authorization, undefined);
  } finally {
    restoreFetch();
    await server.close();
    restoreEnv();
  }
});

/* ------------------------------------------------------------------ *
 * 3. Fixed error mapping, max_retries = 0
 * ------------------------------------------------------------------ */

const ERROR_CASES: Array<{ status: number; headers?: Record<string, string>; kind: string; retryAfter?: number }> = [
  { status: 429, headers: { "retry-after": "7" }, kind: "rate_limited", retryAfter: 7 },
  { status: 401, kind: "unauthorized" },
  { status: 503, kind: "unavailable" },
  { status: 400, kind: "bad_request" },
];

for (const item of ERROR_CASES) {
  test(`错误映射 ${item.status} → ${item.kind}`, async () => {
    const restoreEnv = isolateEnv();
    hideLocalClis();
    let hits = 0;
    const server = await startServer((_req, _body, res) => {
      hits++;
      res.writeHead(item.status, { "content-type": "application/json", ...(item.headers ?? {}) });
      res.end(JSON.stringify({ error: { message: "upstream says no" } }));
    });
    const restoreFetch = guardLoopback(server.base);
    try {
      const res = await transcribe({
        wavPath: writeWav(tonePcm(), `err-${item.status}`),
        asrUrl: `${server.base}/v1`,
        asrModel: "whisper-1",
        timeoutMs: 8000,
      });
      assert.equal(res.ok, false);
      assert.equal(res.text, "");
      assert.equal(res.backend, "gateway");
      assert.equal(res.error?.kind, item.kind);
      if (item.kind === "rate_limited") assert.equal(res.error?.retryAfter, item.retryAfter);
      else assert.equal(res.error?.retryAfter, undefined);
      assert.equal(hits, 1, "同一个网关绝不盲目重试");
    } finally {
      restoreFetch();
      await server.close();
      restoreEnv();
    }
  });
}

test("超时 → timeout（AbortSignal.timeout 生效）", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const server = await startServer(() => {
    /* never answer: let the AbortSignal fire */
  });
  const restoreFetch = guardLoopback(server.base);
  try {
    const res = await transcribe({
      wavPath: writeWav(tonePcm(), "slow"),
      asrUrl: server.base,
      asrModel: "whisper-1",
      timeoutMs: 300,
    });
    assert.equal(res.ok, false);
    assert.equal(res.error?.kind, "timeout");
  } finally {
    restoreFetch();
    await server.close();
    restoreEnv();
  }
});

test("错误消息里绝不出现 token 明文", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const secret = "sk-do-not-leak-me-987";
  const server = await startServer((_req, _body, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `bad key ${secret}` }));
  });
  const restoreFetch = guardLoopback(server.base);
  try {
    process.env.CROSSDIVE_ASR_KEY = secret;
    const res = await transcribe({ wavPath: writeWav(tonePcm(), "leak"), asrUrl: server.base, asrModel: "whisper-1", timeoutMs: 8000 });
    assert.equal(res.error?.kind, "unauthorized");
    assert.ok(!(res.error?.message ?? "").includes(secret), `token 泄漏：${res.error?.message}`);
    assert.match(res.error?.message ?? "", /\*\*\*/);
  } finally {
    restoreFetch();
    await server.close();
    restoreEnv();
  }
});

/* ------------------------------------------------------------------ *
 * 4. Five-level reuse order
 * ------------------------------------------------------------------ */

test("复用顺序：显式网关 400 → 本机 8178 接管并沿用探测到的模型", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  let sentModel: unknown = null;
  let sentFileType: unknown = null;

  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = requestUrl(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.startsWith("http://gateway.test")) {
      return new Response("no such gateway", { status: 400 });
    }
    if (url === "http://127.0.0.1:8178/v1/models") {
      return new Response(JSON.stringify({ data: [{ id: "whisper-large-v3-turbo" }, { id: "gpt-4o-mini" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "http://127.0.0.1:8178/v1/audio/transcriptions") {
      const form = init?.body as FormData;
      sentModel = form.get("model");
      sentFileType = (form.get("file") as Blob).type;
      return new Response(JSON.stringify({ text: "local-hello" }), { status: 200 });
    }
    return Promise.reject(new TypeError(`unexpected request ${url}`));
  }) as typeof fetch;

  try {
    const res = await transcribe({
      wavPath: writeWav(tonePcm(), "order"),
      asrUrl: "http://gateway.test/v1",
      language: "en-US",
      timeoutMs: 8000,
    });

    assert.equal(res.ok, true);
    assert.equal(res.text, "local-hello");
    assert.equal(res.backend, "gateway");
    assert.equal(res.source, "http://127.0.0.1:8178/v1/audio/transcriptions");
    assert.ok(calls[0].includes("gateway.test"), `先试显式网关，实际顺序：${calls.join(" → ")}`);
    assert.ok(
      calls.findIndex((c) => c.includes("127.0.0.1:8178/v1/audio/transcriptions")) > calls.findIndex((c) => c.includes("gateway.test")),
      `显式网关必须先于本机端口：${calls.join(" → ")}`,
    );
    assert.equal(sentModel, "whisper-large-v3-turbo");
    assert.equal(sentFileType, "audio/wav");
  } finally {
    globalThis.fetch = realFetch;
    restoreEnv();
  }
});

test("全失败：error.message 串起各级原因，kind=unavailable", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
  try {
    const res = await transcribe({
      wavPath: writeWav(tonePcm(), "allfail"),
      asrUrl: "http://gateway.invalid/v1",
      timeoutMs: 1000,
    });
    assert.equal(res.ok, false);
    assert.equal(res.backend, "gateway");
    assert.equal(res.error?.kind, "unavailable");
    const message = res.error?.message ?? "";
    for (const fragment of ["gateway.invalid", "127.0.0.1:8178", "local-cli", "native", "openai"]) {
      assert.ok(message.includes(fragment), `缺少「${fragment}」：${message}`);
    }
  } finally {
    globalThis.fetch = realFetch;
    restoreEnv();
  }
});

test("native 兜底：网关/本机/CLI 全挂后由 listenVoice 出字", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const restoreFetch = guardLoopback();
  try {
    const seen: Array<{ lang?: string }> = [];
    const res = await transcribe({
      wavPath: writeWav(tonePcm(), "native"),
      timeoutMs: 500,
      native: {
        listenVoice: async (opts) => {
          seen.push({ lang: opts?.lang });
          return { ok: true, text: "打开设置" };
        },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.backend, "native");
    assert.equal(res.text, "打开设置");
    assert.equal(seen[0].lang, undefined);
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test("OPENAI_API_KEY 存在时才走最后一级", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = requestUrl(input);
    calls.push(url);
    if (url === "https://api.openai.com/v1/audio/transcriptions") {
      return new Response(JSON.stringify({ text: "openai result" }), { status: 200 });
    }
    return Promise.reject(new TypeError("refused"));
  }) as typeof fetch;
  try {
    process.env.OPENAI_API_KEY = "sk-openai-test";
    const res = await transcribe({ wavPath: writeWav(tonePcm(), "openai"), timeoutMs: 500 });
    assert.equal(res.ok, true);
    assert.equal(res.backend, "openai");
    assert.equal(res.text, "openai result");
    assert.ok(calls.includes("https://api.openai.com/v1/audio/transcriptions"));
  } finally {
    globalThis.fetch = realFetch;
    restoreEnv();
  }
});

/* ------------------------------------------------------------------ *
 * 5. isAllZeroPcm16 / parseWav edges
 * ------------------------------------------------------------------ */

test("isAllZeroPcm16：空 data / 全 0x00 / 含 0x01", () => {
  assert.equal(isAllZeroPcm16(wav(Buffer.alloc(0))), true, "空 data 视为静音");
  assert.equal(isAllZeroPcm16(wav(Buffer.alloc(4096))), true, "全 0x00 是静音");
  const withOne = Buffer.alloc(4096);
  withOne[2048] = 0x01;
  assert.equal(isAllZeroPcm16(wav(withOne)), false, "含 0x01 就不是静音");
  assert.equal(isAllZeroPcm16(Buffer.alloc(0)), true, "空缓冲视为静音");
  assert.equal(isAllZeroPcm16(Buffer.from([0, 0, 0, 1])), false);
});

test("parseWav：扩展 fmt（WAVE_FORMAT_EXTENSIBLE）与截断 data 都能解析", () => {
  const ext = riff([
    { id: "fmt ", body: fmtChunkExtensible() },
    { id: "data", body: Buffer.alloc(64) },
  ]);
  const parsed = parseWav(ext);
  assert.ok(parsed, "扩展 fmt 应当解析成功");
  assert.equal(parsed?.sampleRate, 16_000);
  assert.equal(parsed?.bitsPerSample, 16);
  assert.equal(parsed?.channels, 1);
  assert.equal(parsed?.data.length, 64);
  assert.equal(isAllZeroPcm16(ext), true);

  // 声明 0xFFFFFFFF 但实际只有 8 字节（流式录音被中断）
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(0xffffffff, 4);
  head.write("WAVE", 8, "latin1");
  const fmtHead = Buffer.alloc(8);
  fmtHead.write("fmt ", 0, "latin1");
  fmtHead.writeUInt32LE(16, 4);
  const dataHead = Buffer.alloc(8);
  dataHead.write("data", 0, "latin1");
  dataHead.writeUInt32LE(0xffffffff, 4);
  const truncated = Buffer.concat([head, fmtHead, fmtChunk(), dataHead, Buffer.alloc(8)]);
  const truncParsed = parseWav(truncated);
  assert.ok(truncParsed, "截断的 data 段应当被裁剪而不是报错");
  assert.equal(truncParsed?.data.length, 8);

  assert.equal(parseWav(Buffer.from("not a wav at all")), null);
});

/* ------------------------------------------------------------------ *
 * 6. probeAsr — doctor's lightweight, side-effect-free check
 * ------------------------------------------------------------------ */

test("probeAsr：无任何复用源时 available=false", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const restoreFetch = guardLoopback();
  try {
    const probe = await probeAsr();
    assert.equal(probe.available, false);
    assert.equal(probe.backend, undefined);
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test("probeAsr：本机网关可探测到 asr 模型", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const restoreFetch = guardLoopback();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = requestUrl(input);
    if (url === "http://127.0.0.1:8178/v1/models") {
      return new Response(JSON.stringify({ data: [{ id: "sensevoice-small" }] }), { status: 200 });
    }
    return Promise.reject(new TypeError("refused"));
  }) as typeof fetch;
  try {
    const probe = await probeAsr();
    assert.equal(probe.available, true);
    assert.equal(probe.backend, "gateway");
    assert.equal(probe.source, "http://127.0.0.1:8178/v1");
    assert.match(probe.detail ?? "", /sensevoice-small/);
  } finally {
    globalThis.fetch = realFetch;
    restoreFetch();
    restoreEnv();
  }
});

test("probeAsr：只有 native 识别器时报 native", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const restoreFetch = guardLoopback();
  try {
    const probe = await probeAsr({ native: { listenVoice: async () => ({ ok: true, text: "" }) } });
    assert.equal(probe.available, true);
    assert.equal(probe.backend, "native");
    assert.equal(probe.source, "native-sfspeechrecognizer");
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

/* ------------------------------------------------------------------ *
 * 7. Local CLI level — real child process, fake `mlx_whisper` on PATH
 * ------------------------------------------------------------------ */

test(
  "本机 CLI：mlx_whisper 输出 txt 被正确读回，argv 契约正确",
  { skip: process.platform === "win32" ? "POSIX 脚本桩，Windows 上跳过" : false },
  async () => {
    const restoreEnv = isolateEnv();
    const binDir = path.join(WORK, "fake-bin");
    mkdirSync(binDir, { recursive: true });
    const argsFile = path.join(WORK, "cli-args.txt");
    const fake = [
      "#!/bin/sh",
      "wav=\"$1\"; printf '%s\\n' \"$@\" > \"${CROSSDIVE_TEST_ARGS_FILE:-/dev/null}\"",
      "outdir=\"\"",
      "while [ $# -gt 0 ]; do",
      "  case \"$1\" in",
      "    --output-dir) outdir=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "base=${wav##*/}; base=${base%.*}",
      "printf 'fake whisper text\\n' > \"$outdir/$base.txt\"",
      "",
    ].join("\n");
    const binPath = path.join(binDir, "mlx_whisper");
    writeFileSync(binPath, fake, { mode: 0o755 });
    // PATH 里只放桩目录 + 系统目录：既能命中 mlx_whisper 桩，又保证 sh 内置命令可用
    process.env.PATH = [binDir, "/usr/bin", "/bin"].join(path.delimiter);
    process.env.CROSSDIVE_TEST_ARGS_FILE = argsFile;
    process.env.CROSSDIVE_ASR_MODEL = "mlx-community/whisper-base";

    const restoreFetch = guardLoopback();
    try {
      const res = await transcribe({ wavPath: writeWav(tonePcm(), "cli"), language: "zh-CN", timeoutMs: 10_000 });
      assert.equal(res.ok, true);
      assert.equal(res.backend, "local-cli");
      assert.equal(res.source, "mlx_whisper");
      assert.equal(res.text, "fake whisper text");

      const argv = readFileSync(argsFile, "utf8");
      assert.match(argv, /--output-format\s*\ntxt|--output-format[\s\S]*txt/);
      assert.match(argv, /--model[\s\S]*mlx-community\/whisper-base/);
      assert.match(argv, /--language[\s\S]*zh-CN/);
      assert.match(argv, /--output-dir/);
    } finally {
      restoreFetch();
      restoreEnv();
    }
  },
);

/* ------------------------------------------------------------------ *
 * 8. Mock OpenAI-compatible gateway — real HTTP, end to end
 * ------------------------------------------------------------------ */

test("mock 端到端：真 HTTP 网关收 multipart → gateway + text=打开设置", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const gw = await startAsrGateway("打开设置");
  const restoreFetch = guardLoopback(gw.base);
  try {
    const res = await transcribe({
      wavPath: writeWav(tonePcm(), "mock-gw"),
      asrUrl: gw.base,
      asrModel: "whisper-1",
      language: "zh-CN",
      timeoutMs: 8000,
    });

    assert.equal(res.ok, true);
    assert.equal(res.backend, "gateway");
    assert.equal(res.text, "打开设置");
    assert.equal(res.source, `${gw.base}/v1/audio/transcriptions`);
    assert.equal(res.error, undefined);

    assert.equal(gw.state.posts, 1, `只该打一发：${gw.state.requests.join(" → ")}`);
    const body = gw.state.bodies[0];
    assert.match(String(gw.state.headers[0]["content-type"] ?? ""), /^multipart\/form-data; boundary=/);
    assert.match(body.toString("latin1"), /name="file"; filename="voice\.wav"/);
    assert.equal(formField(body, "model"), "whisper-1");
    assert.equal(formField(body, "language"), "zh-CN");
    assert.equal(formField(body, "response_format"), "json");
  } finally {
    restoreFetch();
    await gw.close();
    restoreEnv();
  }
});

test("mock 端到端：全零 WAV 对上同一个真服务器 → 0 请求（连 /v1/models 都不探）", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const gw = await startAsrGateway("这段文本不该出现");
  const restoreFetch = guardLoopback(gw.base);
  try {
    const res = await transcribe({
      wavPath: writeWav(silentPcm(), "mock-silent"),
      asrUrl: gw.base,
      asrModel: "whisper-1",
      timeoutMs: 8000,
    });
    assert.equal(res.ok, true);
    assert.equal(res.text, "");
    assert.equal(res.backend, "silence-shortcut");
    assert.equal(gw.state.requests.length, 0, `静音却发了请求：${gw.state.requests.join(" → ")}`);
    assert.equal(gw.state.posts, 0);
  } finally {
    restoreFetch();
    await gw.close();
    restoreEnv();
  }
});

/* ------------------------------------------------------------------ *
 * 9. Root cause: a CLI without a model is NOT available
 * ------------------------------------------------------------------ */

test("probeAsr：whisper-cli 在 PATH 但没模型 → available:false + 可执行提示", async () => {
  const restoreEnv = isolateEnv();
  const { binDir, binPath } = installStubCli("cli-only-bin", "whisper-cli", "#!/bin/sh\nexit 1\n");
  const emptyModels = path.join(WORK, "no-models");
  mkdirSync(emptyModels, { recursive: true });
  process.env.PATH = [binDir, "/usr/bin", "/bin"].join(path.delimiter);
  process.env.CROSSDIVE_ASR_MODEL_DIR = emptyModels; // 把模型搜索钉死在空目录
  const restoreFetch = guardLoopback();
  try {
    const probe = await probeAsr();
    assert.equal(probe.available, false, "只有二进制不算可用");
    assert.equal(probe.backend, "local-cli");
    assert.equal(probe.source, binPath);
    assert.match(probe.detail ?? "", /whisper-cli 在 PATH 但找不到模型/);
    assert.match(probe.detail ?? "", /CROSSDIVE_ASR_MODEL 或 --asr-model/);
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

test("probeAsr：ggml magic 校验——真模型可用，317 字节的假模型被拒", async () => {
  const restoreEnv = isolateEnv();
  const { binDir } = installStubCli("magic-bin", "whisper-cli", "#!/bin/sh\nexit 1\n");
  const modelDir = path.join(WORK, "model-magic");
  mkdirSync(modelDir, { recursive: true });
  // 真机现场的真实假货：网关错误页被存成 ggml-base.bin
  const decoy = path.join(modelDir, "ggml-base.bin");
  writeFileSync(decoy, Buffer.from("We had to rate limit you, you hit the quota of 100000 resolvers ", "latin1"));
  const real = fakeGgmlModel(path.join(modelDir, "ggml-test.bin"));

  process.env.PATH = [binDir, "/usr/bin", "/bin"].join(path.delimiter);
  process.env.CROSSDIVE_ASR_MODEL_DIR = modelDir;
  const restoreFetch = guardLoopback();
  try {
    assert.equal(isUsableGgmlModel(decoy), false, "317 字节的文本不是模型");
    assert.equal(isUsableGgmlModel(real), true);

    const probe = await probeAsr();
    assert.equal(probe.available, true);
    assert.equal(probe.backend, "local-cli");
    assert.equal(probe.detail, `model=${real}`);

    // CROSSDIVE_ASR_MODEL 指向假货时也必须落到真模型，而不是相信"文件存在"
    process.env.CROSSDIVE_ASR_MODEL = decoy;
    const fallback = await probeAsr();
    assert.equal(fallback.available, true);
    assert.equal(fallback.detail, `model=${real}`);
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

/* ------------------------------------------------------------------ *
 * 10. whisper.cpp argv — the `-l` regression guard
 * ------------------------------------------------------------------ */

test(
  "whisper-cli：argv 必带 -m <模型> 与 -l 主语言标签（zh-CN → zh）",
  { skip: process.platform === "win32" ? "POSIX 脚本桩，Windows 上跳过" : false },
  async () => {
    const restoreEnv = isolateEnv();
    const argsFile = path.join(WORK, "cpp-args.txt");
    const stub = [
      "#!/bin/sh",
      "printf '%s\\n' \"$@\" > \"$CROSSDIVE_TEST_ARGS_FILE\"",
      "of=\"\"",
      "while [ $# -gt 0 ]; do",
      "  case \"$1\" in",
      "    -of) of=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "printf '打开设置\\n' > \"$of.txt\"",
      "",
    ].join("\n");
    const { binDir } = installStubCli("cpp-bin", "whisper-cli", stub);
    const modelDir = path.join(WORK, "cpp-model");
    mkdirSync(modelDir, { recursive: true });
    const model = fakeGgmlModel(path.join(modelDir, "ggml-stub.bin"));
    process.env.PATH = [binDir, "/usr/bin", "/bin"].join(path.delimiter);
    process.env.CROSSDIVE_ASR_MODEL_DIR = modelDir;
    process.env.CROSSDIVE_TEST_ARGS_FILE = argsFile;

    const restoreFetch = guardLoopback();
    try {
      const res = await transcribe({ wavPath: writeWav(tonePcm(), "cpp"), language: "zh-CN", timeoutMs: 10_000 });
      assert.equal(res.ok, true);
      assert.equal(res.backend, "local-cli");
      assert.equal(res.source, "whisper-cli");
      assert.equal(res.text, "打开设置");

      const argv = readFileSync(argsFile, "utf8").split("\n").filter(Boolean);
      const modelAt = argv.indexOf("-m");
      assert.ok(modelAt >= 0 && argv[modelAt + 1] === model, `argv 缺少 -m <model>：${argv.join(" ")}`);
      const langAt = argv.indexOf("-l");
      assert.ok(
        langAt >= 0 && argv[langAt + 1] === "zh",
        `language 没传进 whisper.cpp（zh-CN 应传 -l zh）：${argv.join(" ")}`,
      );
      assert.ok(argv.includes("-nt") && argv.includes("-otxt"), `输出格式契约变了：${argv.join(" ")}`);
    } finally {
      restoreFetch();
      restoreEnv();
    }
  },
);

/* ------------------------------------------------------------------ *
 * 11. onProgress — every level and every fallback is narrated
 * ------------------------------------------------------------------ */

test("onProgress：probing → uploading → done，回落点写明原因", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const gw = await startAsrGateway("不该被接受");
  // 网关直接 500，逼出一条完整的回落链，最后 native 出字
  const failing = await startServer((_req, _body, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "upstream down" }));
  });
  const restoreFetch = guardLoopback(failing.base);
  const events: Array<{ stage: string; detail: string }> = [];
  try {
    const res = await transcribe({
      wavPath: writeWav(tonePcm(), "progress"),
      asrUrl: failing.base,
      asrModel: "whisper-1",
      timeoutMs: 1000,
      onProgress: (stage, detail) => events.push({ stage, detail: detail ?? "" }),
      native: { listenVoice: async () => ({ ok: true, text: "打开设置" }) },
    });

    assert.equal(res.ok, true);
    assert.equal(res.backend, "native");
    assert.ok(events.length >= 4, `回调太少：${JSON.stringify(events)}`);
    assert.equal(events[0].stage, "probing");
    assert.match(events[0].detail, /gateway: /);
    assert.ok(events.some((e) => e.stage === "uploading" && /\/v1\/audio\/transcriptions/.test(e.detail)));
    assert.ok(
      events.some((e) => e.stage === "probing" && /gateway: unavailable → 尝试本机端口/.test(e.detail)),
      `缺少网关回落到端口的说明：${JSON.stringify(events)}`,
    );
    assert.ok(events.some((e) => e.stage === "probing" && /native/.test(e.detail)));
    assert.equal(events[events.length - 1].stage, "done");
    assert.match(events[events.length - 1].detail, /native/);
  } finally {
    restoreFetch();
    await failing.close();
    await gw.close();
    restoreEnv();
  }
});

test("onProgress 回调抛错不影响转写结果", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const restoreFetch = guardLoopback();
  try {
    const res = await transcribe({
      wavPath: writeWav(tonePcm(), "progress-throw"),
      timeoutMs: 300,
      onProgress: () => {
        throw new Error("UI 挂了");
      },
      native: { listenVoice: async () => ({ ok: true, text: "打开设置" }) },
    });
    assert.equal(res.ok, true);
    assert.equal(res.text, "打开设置");
  } finally {
    restoreFetch();
    restoreEnv();
  }
});

/* ------------------------------------------------------------------ *
 * 12. Failure message shape: priority order, ≤5 lines, ≤80 chars
 * ------------------------------------------------------------------ */

test("全失败：error.message 按优先级排序、最多 5 条、每条 ≤80 字符「来源: 原因」", async () => {
  const restoreEnv = isolateEnv();
  hideLocalClis();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
  try {
    const res = await transcribe({
      wavPath: writeWav(tonePcm(), "shape"),
      asrUrl: "http://gateway.invalid/v1",
      timeoutMs: 400,
    });
    assert.equal(res.ok, false);
    const message = res.error?.message ?? "";
    const parts = message.split(" | ");
    assert.ok(parts.length <= 5, `最多 5 条，实际 ${parts.length}：${message}`);
    for (const part of parts) {
      assert.ok(part.length <= 80, `超过 80 字符：「${part}」`);
      assert.match(part, /^[a-z-]+: \S/, `不是「来源: 原因」：「${part}」`);
    }
    assert.match(parts[0], /^gateway: http:\/\/gateway\.invalid/, `优先级第一应是显式网关：${message}`);
    assert.match(parts[parts.length - 1], /^openai: /, `优先级最后应是 openai：${message}`);
    // 同级多余的原因折叠成 (+N)，而不是把 message 拉成 9 条
    assert.match(message, /\(\+\d+\)/);
  } finally {
    globalThis.fetch = realFetch;
    restoreEnv();
  }
});

/* ------------------------------------------------------------------ *
 * 13. Real-model integration — skips cleanly when assets are absent
 * ------------------------------------------------------------------ */

const REAL_MODEL =
  process.env.CROSSDIVE_TEST_WHISPER_MODEL ?? path.join(homedir(), ".cache", "crossdive", "models", "ggml-tiny.bin");
const JFK_WAV = "/opt/homebrew/share/whisper-cpp/jfk.wav";

test(
  "真模型集成：whisper-cli + ggml 模型 转写 jfk.wav 得到 fellow Americans",
  {
    skip:
      process.platform === "win32"
        ? "需要 POSIX + whisper-cli"
        : !existsSync(REAL_MODEL)
          ? `缺少模型 ${REAL_MODEL}`
          : !existsSync(JFK_WAV)
            ? `缺少样例 ${JFK_WAV}`
            : false,
  },
  async () => {
    const restoreEnv = isolateEnv();
    process.env.PATH = ORIGINAL_PATH;
    const restoreFetch = guardLoopback();
    const events: string[] = [];
    try {
      const res = await transcribe({
        wavPath: JFK_WAV,
        asrModel: REAL_MODEL,
        language: "en",
        timeoutMs: 120_000,
        onProgress: (stage, detail) => events.push(`${stage}:${detail ?? ""}`),
      });
      assert.equal(res.ok, true, `真转写失败：${res.error?.message}｜${events.join(" → ")}`);
      assert.equal(res.backend, "local-cli");
      assert.equal(res.source, "whisper-cli");
      assert.match(res.text, /fellow Americans/i);
    } finally {
      restoreFetch();
      restoreEnv();
    }
  },
);
