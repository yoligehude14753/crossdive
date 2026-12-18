/**
 * Local model discovery + capability normalisation (Worker W6/L1).
 *
 * Run: node --import tsx --test tests/local-models.test.ts   (from the repo root)
 *
 * Everything is hermetic: three loopback `http.Server`s impersonate the three
 * shapes that matter (LM Studio / Ollama / llama.cpp), plus one server that
 * never answers. No test touches the real machine's runtimes, and
 * `hardwareProfile` is exercised through injected platform/sysctl hooks so the
 * suite behaves the same on macOS, Linux and Windows.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";

import type { ActionResult, DeviceDriver, DeviceInfo, ScreenState, ScreenshotData } from "../src/contracts.js";
import { runAgentLoop } from "../src/agent/loop.js";
import {
  DEFAULT_LOCAL_ENDPOINTS,
  discoverLocalModels,
  flattenModels,
  hardwareProfile,
  kindForEndpoint,
  looksLikeVisionModel,
  normalizeParameterSize,
  parameterBillions,
  pickModel,
  pickModelReason,
  probeLocalEndpoint,
  sameModelId,
} from "../src/runtime/local-models.js";

/* ------------------------------------------------------------------ *
 * Mock runtimes
 * ------------------------------------------------------------------ */

type Handler = (req: IncomingMessage, body: string) => { status?: number; json?: unknown } | undefined;

interface MockServer {
  base: string;
  server: Server;
  requests: Array<{ method: string; url: string; body: string }>;
}

const servers: MockServer[] = [];

async function startMock(routes: Record<string, Handler>): Promise<MockServer> {
  const requests: MockServer["requests"] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = req.url ?? "/";
      requests.push({ method: req.method ?? "GET", url, body });
      const handler = routes[`${req.method} ${url}`];
      if (!handler) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const out = handler(req, body);
      if (!out) {
        res.writeHead(500);
        res.end();
        return;
      }
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(out.json ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const mock: MockServer = { base: `http://127.0.0.1:${port}/v1`, server, requests };
  servers.push(mock);
  return mock;
}

/** LM Studio: a plain `/v1/models` list, no capability metadata at all. */
async function lmStudioMock(): Promise<MockServer> {
  return startMock({
    "GET /v1/models": () => ({
      json: {
        object: "list",
        data: [
          { id: "qwen2.5-coder-7b-instruct", object: "model" },
          { id: "llava-1.6-mistral-7b", object: "model" },
        ],
      },
    }),
  });
}

/** Ollama: OpenAI-compatible list + `/api/tags` details + `/api/show` capabilities. */
async function ollamaMock(): Promise<MockServer> {
  return startMock({
    "GET /v1/models": () => ({
      json: {
        object: "list",
        data: [{ id: "qwen3-vl:4b-instruct", object: "model" }, { id: "llama3:8b", object: "model" }],
      },
    }),
    "GET /api/tags": () => ({
      json: {
        models: [
          { name: "qwen3-vl:4b-instruct", model: "qwen3-vl:4b-instruct", details: { parameter_size: "4.0B", quantization_level: "Q4_K_M" } },
          { name: "llama3:8b", model: "llama3:8b", details: { parameter_size: "8.0B", quantization_level: "Q4_0" } },
        ],
      },
    }),
    "POST /api/show": (_req, body) => {
      const model = (JSON.parse(body) as { model?: string }).model ?? "";
      if (model.startsWith("qwen3-vl")) {
        return {
          json: {
            capabilities: ["completion", "vision"],
            model_info: { "general.architecture": "qwen3vl", "qwen3vl.context_length": 262144, "qwen3vl.block_count": 36 },
          },
        };
      }
      return { json: { capabilities: ["completion"], model_info: { "general.architecture": "llama" } } };
    },
  });
}

/** llama.cpp / Strata: `meta.n_ctx` + `architecture.input_modalities`. */
async function llamaCppMock(): Promise<MockServer> {
  return startMock({
    "GET /v1/models": () => ({
      json: {
        object: "list",
        data: [
          {
            id: "qwen3.8-flash",
            object: "model",
            meta: { n_ctx: 32768 },
            architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
          },
          { id: "tiny-chat", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, context_length: 8192 },
          { id: "mystery-model" },
          { id: "coder-7b-32k" },
        ],
      },
    }),
  });
}

/** Answers TCP, never sends a byte: the timeout path. */
async function hangingMock(): Promise<MockServer> {
  const server = createServer(() => {
    /* deliberately never respond */
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const mock: MockServer = { base: `http://127.0.0.1:${port}/v1`, server, requests: [] };
  servers.push(mock);
  return mock;
}

after(() => {
  for (const mock of servers) {
    mock.server.closeAllConnections?.();
    mock.server.close();
  }
});

/* ------------------------------------------------------------------ *
 * Tiny driver for the loop-level vision assertions
 * ------------------------------------------------------------------ */

function makeDriver(withTree: boolean): DeviceDriver & { shots: number } {
  const driver = {
    kind: "desktop" as const,
    shots: 0,
    async listDevices(): Promise<DeviceInfo[]> {
      return [{ id: "desktop:mock", kind: "desktop", name: "Mock", os: "macos", width: 800, height: 600, online: true, capabilities: ["tree"] }];
    },
    async getScreenState(deviceId: string, opts?: { includeImage?: boolean }): Promise<ScreenState> {
      return {
        deviceId,
        kind: "desktop",
        width: 800,
        height: 600,
        elements: withTree ? [{ id: 1, role: "AXButton", label: "OK", x: 10, y: 20, bounds: [0, 0, 20, 40], clickable: true }] : [],
        elementSummary: withTree ? '[1] AXButton "OK" @(10,20)' : "",
        screenshotBase64: opts?.includeImage ? "SU1BR0U=" : undefined,
        screenshotMime: opts?.includeImage ? "image/jpeg" : undefined,
      };
    },
    async takeScreenshot(): Promise<ScreenshotData> {
      driver.shots += 1;
      return {
        base64: "U0hPVA==",
        mimeType: "image/jpeg",
        width: 800,
        height: 600,
        logicalWidth: 800,
        logicalHeight: 600,
      };
    },
    async click(): Promise<ActionResult> {
      return { ok: true, deviceId: "desktop:mock", action: "click", message: "ok" };
    },
    async typeText(): Promise<ActionResult> {
      return { ok: true, deviceId: "desktop:mock", action: "type", message: "ok" };
    },
    async keyPress(): Promise<ActionResult> {
      return { ok: true, deviceId: "desktop:mock", action: "key", message: "ok" };
    },
    async scroll(): Promise<ActionResult> {
      return { ok: true, deviceId: "desktop:mock", action: "scroll", message: "ok" };
    },
  };
  return driver;
}

/* ------------------------------------------------------------------ *
 * Discovery
 * ------------------------------------------------------------------ */

test("discoverLocalModels aggregates three runtimes in one pass", async () => {
  const [lm, ol, lc] = await Promise.all([lmStudioMock(), ollamaMock(), llamaCppMock()]);
  const probes = await discoverLocalModels({
    endpoints: [
      { endpoint: lm.base, kind: "lmstudio" },
      { endpoint: ol.base, kind: "ollama" },
      { endpoint: lc.base, kind: "llamacpp" },
    ],
  });

  assert.equal(probes.length, 3);
  assert.deepEqual(
    probes.map((p) => p.kind),
    ["lmstudio", "ollama", "llamacpp"]
  );
  assert.deepEqual(probes.map((p) => p.models.length), [2, 2, 4]);
  assert.ok(probes.every((p) => p.endpoint.endsWith("/v1")));
  assert.ok(probes.every((p) => p.models.every((m) => m.endpoint === p.endpoint)));

  const all = flattenModels(probes);
  assert.deepEqual(
    all.map((m) => m.id).sort(),
    ["coder-7b-32k", "llama3:8b", "llava-1.6-mistral-7b", "mystery-model", "qwen2.5-coder-7b-instruct", "qwen3-vl:4b-instruct", "qwen3.8-flash", "tiny-chat"].sort()
  );
});

test("the default probe table covers the five documented runtimes", () => {
  assert.deepEqual(
    DEFAULT_LOCAL_ENDPOINTS.map((e) => [e.kind, new URL(e.endpoint).port]),
    [
      ["lmstudio", "1234"],
      ["ollama", "11434"],
      ["llamacpp", "8080"],
      ["vllm", "8000"],
      ["strata", "18099"],
    ]
  );
  assert.equal(kindForEndpoint("http://127.0.0.1:11434/v1"), "ollama");
  assert.equal(kindForEndpoint("http://10.0.0.9:9000/v1"), "generic");
});

/* ------------------------------------------------------------------ *
 * Vision — the three decision paths, in order
 * ------------------------------------------------------------------ */

test("vision: modalities beat capabilities beat the name", async () => {
  const [lm, ol, lc] = await Promise.all([lmStudioMock(), ollamaMock(), llamaCppMock()]);
  const probes = await discoverLocalModels({
    endpoints: [
      { endpoint: lm.base, kind: "lmstudio" },
      { endpoint: ol.base, kind: "ollama" },
      { endpoint: lc.base, kind: "llamacpp" },
    ],
  });
  const byId = new Map(flattenModels(probes).map((m) => [m.id, m]));

  // ① architecture.input_modalities (llama.cpp): decisive, both ways.
  assert.equal(byId.get("qwen3.8-flash")?.vision, true);
  assert.equal(byId.get("qwen3.8-flash")?.visionSource, "modalities");
  assert.equal(byId.get("tiny-chat")?.vision, false);
  assert.equal(byId.get("tiny-chat")?.visionSource, "modalities", "explicit ['text'] must not fall through to the name regex");

  // ② Ollama /api/show capabilities.
  assert.equal(byId.get("qwen3-vl:4b-instruct")?.vision, true);
  assert.equal(byId.get("qwen3-vl:4b-instruct")?.visionSource, "capabilities");
  assert.equal(byId.get("llama3:8b")?.vision, false);
  assert.equal(byId.get("llama3:8b")?.visionSource, "capabilities");

  // ③ name heuristic, when the server says nothing at all.
  assert.equal(byId.get("llava-1.6-mistral-7b")?.vision, true);
  assert.equal(byId.get("llava-1.6-mistral-7b")?.visionSource, "name");
  assert.equal(byId.get("qwen2.5-coder-7b-instruct")?.vision, false);
  assert.equal(looksLikeVisionModel("gemma3:12b"), true);
  assert.equal(looksLikeVisionModel("mllama-11b"), true);
  assert.equal(looksLikeVisionModel("deepseek-coder-6.7b"), false);
});

/* ------------------------------------------------------------------ *
 * Context length — read, or absent; never invented
 * ------------------------------------------------------------------ */

test("contextLength is read from the server or the id, and stays undefined otherwise", async () => {
  const lc = await llamaCppMock();
  const probe = await probeLocalEndpoint(lc.base, "llamacpp");
  assert.ok(probe);
  const byId = new Map(probe.models.map((m) => [m.id, m]));

  assert.equal(byId.get("qwen3.8-flash")?.contextLength, 32768, "meta.n_ctx");
  assert.equal(byId.get("tiny-chat")?.contextLength, 8192, "context_length");
  assert.equal(byId.get("coder-7b-32k")?.contextLength, 32768, "…32k in the id");
  assert.equal(byId.get("mystery-model")?.contextLength, undefined, "nothing said so — no default");
  assert.ok(!("contextLength" in (byId.get("mystery-model") as object)), "the field must be absent, not 0");
});

test("Ollama model_info supplies context and /api/tags supplies size", async () => {
  const ol = await ollamaMock();
  const probe = await probeLocalEndpoint(ol.base, "ollama");
  assert.ok(probe);
  const byId = new Map(probe.models.map((m) => [m.id, m]));

  assert.equal(byId.get("qwen3-vl:4b-instruct")?.contextLength, 262144);
  assert.equal(byId.get("qwen3-vl:4b-instruct")?.parameterSize, "4B");
  assert.equal(byId.get("qwen3-vl:4b-instruct")?.quantization, "Q4_K_M");
  assert.equal(byId.get("llama3:8b")?.parameterSize, "8B");
  assert.equal(byId.get("llama3:8b")?.quantization, "Q4_0");
  assert.equal(byId.get("llama3:8b")?.contextLength, undefined, "no model_info.context_length, no id hint");
  assert.equal(byId.get("llama3:8b")?.source, "ollama");
});

test("parameter size normalisation", () => {
  assert.equal(normalizeParameterSize("8.0B"), "8B");
  assert.equal(normalizeParameterSize("3.30B"), "3.3B");
  assert.equal(normalizeParameterSize("0.5B"), "0.5B");
  assert.equal(normalizeParameterSize("512M"), "512M");
  assert.equal(normalizeParameterSize("nope"), undefined);
  assert.equal(parameterBillions("32B"), 32);
  assert.equal(parameterBillions("3.3B"), 3.3);
  assert.equal(parameterBillions("512M"), 0.512);
  assert.equal(parameterBillions(undefined), undefined);
});

/* ------------------------------------------------------------------ *
 * pickModel
 * ------------------------------------------------------------------ */

test("pickModel honours needVision, largest and fastest", async () => {
  const [lm, ol, lc] = await Promise.all([lmStudioMock(), ollamaMock(), llamaCppMock()]);
  const probes = await discoverLocalModels({
    endpoints: [
      { endpoint: lm.base, kind: "lmstudio" },
      { endpoint: ol.base, kind: "ollama" },
      { endpoint: lc.base, kind: "llamacpp" },
    ],
  });
  const all = flattenModels(probes);

  // largest of everything: 8B beats the 7B pair.
  assert.equal(pickModel(all)?.id, "llama3:8b");
  assert.equal(pickModel(all, { prefer: "largest" })?.id, "llama3:8b");

  // Tie on size (7B): the wider context wins, an unknown context loses.
  const tie = all.filter((m) => m.id === "coder-7b-32k" || m.id === "llava-1.6-mistral-7b");
  assert.equal(pickModel(tie, { prefer: "largest" })?.id, "coder-7b-32k");

  // needVision + largest: llava 7B is the biggest model that can see.
  const seeing = pickModel(all, { needVision: true, prefer: "largest" });
  assert.equal(seeing?.id, "llava-1.6-mistral-7b");
  assert.equal(seeing?.vision, true);

  // needVision + fastest: qwen3.8-flash has the smallest window among the
  // vision-capable three (32k vs 262k vs unknown).
  const quick = pickModel(all, { needVision: true, prefer: "fastest" });
  assert.equal(quick?.id, "qwen3.8-flash");

  // fastest of everything: 8k window beats every other known window.
  assert.equal(pickModel(all, { prefer: "fastest" })?.id, "tiny-chat");

  assert.match(pickModelReason(all, { needVision: true, prefer: "fastest" }), /picked qwen3\.8-flash .*vision required, 3 capable/);
});

test("pickModel returns undefined with a reason when nothing qualifies", () => {
  const textOnly = [
    { id: "llama3:8b", endpoint: "http://127.0.0.1:11434/v1", vision: false, source: "ollama" as const, parameterSize: "8B" },
  ];
  assert.equal(pickModel(textOnly, { needVision: true }), undefined);
  assert.match(pickModelReason(textOnly, { needVision: true }), /no vision-capable model among 1 discovered \(llama3:8b\)/);
  assert.equal(pickModel([]), undefined);
  assert.equal(pickModelReason([]), "no local model answered on any known runtime");
});

test("sameModelId tolerates the :latest suffix", () => {
  assert.equal(sameModelId("qwen3-vl:4b-instruct", "qwen3-vl:4b-instruct:latest"), true);
  assert.equal(sameModelId("Qwen3-VL:4B", "qwen3-vl:4b"), true);
  assert.equal(sameModelId("qwen3-vl:4b", "qwen3-vl:8b"), false);
});

/* ------------------------------------------------------------------ *
 * Failure isolation
 * ------------------------------------------------------------------ */

test("a hanging endpoint costs one timeout and does not hide the others", async () => {
  const [lm, ol, hang] = await Promise.all([lmStudioMock(), ollamaMock(), hangingMock()]);
  const started = Date.now();
  const probes = await discoverLocalModels({
    timeoutMs: 400,
    endpoints: [
      { endpoint: hang.base, kind: "llamacpp" },
      { endpoint: lm.base, kind: "lmstudio" },
      { endpoint: ol.base, kind: "ollama" },
    ],
  });
  const elapsed = Date.now() - started;

  assert.equal(probes.length, 2, "the hang is dropped, not propagated");
  assert.deepEqual(probes.map((p) => p.kind).sort(), ["lmstudio", "ollama"]);
  assert.ok(elapsed < 1_500, `parallel probes should finish near one timeout, took ${elapsed}ms`);
});

test("a port that refuses the connection is simply skipped", async () => {
  const dead = await hangingMock();
  await new Promise<void>((resolve) => { dead.server.close(() => resolve()); });
  const probes = await discoverLocalModels({ timeoutMs: 300, endpoints: [{ endpoint: dead.base, kind: "generic" }] });
  assert.deepEqual(probes, []);
});

/* ------------------------------------------------------------------ *
 * Hardware
 * ------------------------------------------------------------------ */

test("hardwareProfile degenerates cleanly where there is no sysctl", async () => {
  const profile = await hardwareProfile({
    platform: "linux",
    arch: "x64",
    totalmem: () => 16 * 1024 ** 3,
    cpuModel: () => "AMD Ryzen 9 5900X",
    nvidiaSmi: async () => undefined,
  });

  assert.equal(profile.totalRamGb, 16);
  assert.equal(profile.chip, "AMD Ryzen 9 5900X");
  assert.equal(profile.gpu, "cpu");
  assert.equal(profile.tier, "balanced");
  assert.equal(profile.recommendedModel, "13B");
  assert.deepEqual(profile.recommended, { compact: "7B-4bit", balanced: "13B", large: "32B", flagship: "70B" });
});

test("hardwareProfile maps RAM to the documented rungs", async () => {
  const at = async (gb: number) =>
    hardwareProfile({ platform: "linux", totalmem: () => gb * 1024 ** 3, cpuModel: () => "cpu", nvidiaSmi: async () => undefined });
  assert.equal((await at(8)).tier, "compact");
  assert.equal((await at(8)).recommendedModel, "7B-4bit");
  assert.equal((await at(16)).tier, "balanced");
  assert.equal((await at(31)).recommendedModel, "13B");
  assert.equal((await at(32)).tier, "large");
  assert.equal((await at(64)).tier, "flagship");
  assert.equal((await at(96)).recommendedModel, "70B");
});

test("hardwareProfile reads Apple Silicon through sysctl and reports metal", async () => {
  const sysctl = async (key: string) =>
    key === "hw.memsize" ? String(64 * 1024 ** 3) : key === "machdep.cpu.brand_string" ? "Apple M3 Max" : undefined;
  const profile = await hardwareProfile({
    platform: "darwin",
    arch: "arm64",
    totalmem: () => 16 * 1024 ** 3, // stale/rounded os value
    cpuModel: () => "arm",
    sysctl,
  });
  assert.equal(profile.totalRamGb, 64, "hw.memsize wins over os.totalmem");
  assert.equal(profile.chip, "Apple M3 Max");
  assert.equal(profile.gpu, "metal");
  assert.equal(profile.tier, "flagship");
});

test("hardwareProfile falls back to os values when sysctl fails", async () => {
  const profile = await hardwareProfile({
    platform: "darwin",
    arch: "arm64",
    totalmem: () => 18 * 1024 ** 3,
    cpuModel: () => "Apple M2 Pro",
    sysctl: async () => undefined,
  });
  assert.equal(profile.totalRamGb, 18);
  assert.equal(profile.chip, "Apple M2 Pro");
  assert.equal(profile.gpu, "metal");
});

/* ------------------------------------------------------------------ *
 * Loop integration: images only for a model that can see
 * ------------------------------------------------------------------ */

async function chatCapture(id: string, visionModalities: string[] | undefined): Promise<{ base: string; bodies: Array<Record<string, unknown>> }> {
  const bodies: Array<Record<string, unknown>> = [];
  const mock = await startMock({
    "GET /v1/models": () => ({
      json: {
        object: "list",
        data: [visionModalities ? { id, object: "model", architecture: { input_modalities: visionModalities }, meta: { n_ctx: 32768 } } : { id, object: "model" }],
      },
    }),
    "POST /v1/chat/completions": (_req, body) => {
      bodies.push(JSON.parse(body) as Record<string, unknown>);
      return { json: { choices: [{ message: { content: "done: nothing to do" } }] } };
    },
  });
  return { base: mock.base, bodies };
}

test("loop sends no image to a text-only model (tree empty)", async () => {
  const { base, bodies } = await chatCapture("mystery-model", ["text"]);
  const driver = makeDriver(false);
  const result = await runAgentLoop({ goal: "look around", baseUrl: base, driver, maxSteps: 1 });

  assert.equal(result.ok, true);
  assert.equal(driver.shots, 0, "no screenshot is captured for a model that cannot see");
  const first = JSON.stringify(bodies[0]?.messages ?? []);
  assert.ok(!first.includes("image_url"), `no image part expected, got ${first.slice(0, 300)}`);
  assert.match(first, /no vision capability/);
});

test("loop attaches the screenshot when the model declares vision", async () => {
  const { base, bodies } = await chatCapture("qwen3.8-flash", ["text", "image"]);
  const driver = makeDriver(false);
  const result = await runAgentLoop({ goal: "look around", baseUrl: base, driver, maxSteps: 1 });

  assert.equal(result.ok, true);
  assert.equal(driver.shots, 1);
  const first = JSON.stringify(bodies[0]?.messages ?? []);
  assert.ok(first.includes("image_url"), "vision model gets the frame");
});

test("loop runs off the tree with no image at all when the tree is populated", async () => {
  const { base, bodies } = await chatCapture("qwen3.8-flash", ["text", "image"]);
  const driver = makeDriver(true);
  await runAgentLoop({ goal: "read the screen", baseUrl: base, driver, maxSteps: 1 });
  assert.equal(driver.shots, 0, "a readable tree means no capture");
  assert.ok(!JSON.stringify(bodies[0]?.messages ?? []).includes("image_url"));
});
