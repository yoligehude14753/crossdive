/**
 * CrossDive runtime: local model discovery, normalisation and picking.
 *
 * Same reuse doctrine as `asr.ts` (see its header): never ship a model and
 * never bundle a runtime — find the one already serving on this machine, read
 * what it can actually do, and pick by capability instead of by hope.
 *
 * Borrowed from Freefall (`first_model.py`, `cli.py::_local_servers`,
 * `catalog.py`), see `internal/research/freefall-local-models.md`:
 *   - its local-runtime table is fixed and tiny (Ollama 11434, LM Studio 1234,
 *     vLLM 8000, any OpenAI-compatible URL) and is probed with a short
 *     `GET /models` that is allowed to fail silently;
 *   - its vision answer for local models is a *name* heuristic. That is the one
 *     thing we improve on: llama.cpp serves `architecture.input_modalities` on
 *     `/v1/models` and Ollama answers `/api/show` with `capabilities`, so we
 *     trust those two before falling back to the same name regex.
 *
 * Design rules kept here:
 *   1. Every probe is independent, parallel, short (800 ms default) and silent
 *      on failure — one dead port never delays or erases another.
 *   2. Nothing is invented: a missing context length stays `undefined`
 *      (Freefall's `catalog.py` uses `or 0`, which then reads as "context 0").
 *   3. No secrets, no keys: these are loopback servers.
 *
 * Probe order (all at once):
 *   1234  → LM Studio        11434 → Ollama (+ `/api/tags`, `/api/show`)
 *   8080  → llama.cpp/Strata 8000  → vLLM          18099 → personal tunnel
 */

import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/* ------------------------------------------------------------------ *
 * Types
 * ------------------------------------------------------------------ */

export type LocalModelSource = "lmstudio" | "ollama" | "llamacpp" | "vllm" | "strata" | "generic";

/** Where the vision answer came from, in decreasing order of trust. */
export type VisionSource = "modalities" | "capabilities" | "name";

export interface LocalModel {
  id: string;
  /** Full OpenAI-compatible base URL, e.g. `http://127.0.0.1:1234/v1`. */
  endpoint: string;
  /** From the server (`meta.n_ctx`, `context_length`, Ollama `model_info`) or
   *  the id (`...-32k`). Absent when nothing said so — never a default. */
  contextLength?: number;
  vision: boolean;
  /** Which of the three checks decided `vision`. */
  visionSource?: VisionSource;
  /** Normalised parameter count, `"7B"` / `"3.3B"`. */
  parameterSize?: string;
  /** `"Q4_K_M"`, `"FP16"`, ... when the server or the id says so. */
  quantization?: string;
  source: LocalModelSource;
}

export interface LocalEndpointProbe {
  endpoint: string;
  kind: LocalModelSource;
  models: LocalModel[];
}

export interface ProbeOptions {
  /** Per-request limit. Default 800 ms. */
  timeoutMs?: number;
}

export interface DiscoverOptions extends ProbeOptions {
  /** Replace the built-in endpoint list (tests / `--base-url` extras). */
  endpoints?: ReadonlyArray<{ endpoint: string; kind?: LocalModelSource }>;
  /** Probe the built-in list *plus* these URLs (capability lookup for an
   *  explicit loopback base URL). */
  extraEndpoints?: readonly string[];
}

export const DEFAULT_PROBE_TIMEOUT_MS = 800;

/** The five places a local model actually lives on a developer machine. */
export const DEFAULT_LOCAL_ENDPOINTS: ReadonlyArray<{ endpoint: string; kind: LocalModelSource }> = [
  { endpoint: "http://127.0.0.1:1234/v1", kind: "lmstudio" },
  { endpoint: "http://127.0.0.1:11434/v1", kind: "ollama" },
  { endpoint: "http://127.0.0.1:8080/v1", kind: "llamacpp" },
  { endpoint: "http://127.0.0.1:8000/v1", kind: "vllm" },
  { endpoint: "http://127.0.0.1:18099/v1", kind: "strata" },
];

/* ------------------------------------------------------------------ *
 * Small parsing helpers (unknown JSON in, typed values out)
 * ------------------------------------------------------------------ */

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function asArray(v: unknown): unknown[] | undefined {
  return Array.isArray(v) ? v : undefined;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function asPositiveInt(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

/** The regex Freefall uses for local vision (`first_model.py: VISION_HINTS`). */
const VISION_NAME_RE = /vl|vision|llava|mllama|gemma3|qwen.*vl/i;
/** `qwen3:32b`, `-7b-instruct`, `gemma3:4b` → the parameter count. */
const PARAM_NAME_RE = /(?:^|[:_-])(\d+(?:\.\d+)?)b(?![a-z0-9])/i;
/** `...-32k`, `:128K` → a context window written in the id. */
const CONTEXT_NAME_RE = /(?:^|[^a-z0-9])(\d{1,4}(?:\.\d+)?)k(?![a-z0-9])/i;
/** `Q4_K_M`, `IQ2_XXS`, `FP16`. */
const QUANT_NAME_RE = /(?:^|[^a-z0-9])(iq\d[_a-z0-9]*|q\d[_a-z0-9]*|fp16|bf16|f16)(?![a-z0-9])/i;

/** `"8.0B"` → `"8B"`, `"3.30B"` → `"3.3B"`, `"512M"` → `undefined`. */
export function normalizeParameterSize(raw?: string): string | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  const m = /^(\d+(?:\.\d+)?)\s*([bm])$/i.exec(text);
  if (!m) return undefined;
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  if (m[2].toLowerCase() === "m") return `${Math.round(value)}M`;
  const trimmed = value.toFixed(1).replace(/\.0$/, "");
  return `${trimmed}B`;
}

/** `"32B"` → 32, `"3.3B"` → 3.3, unusable → undefined (sorts last). */
export function parameterBillions(size?: string): number | undefined {
  if (!size) return undefined;
  const m = /^(\d+(?:\.\d+)?)([bm])$/i.exec(size.trim());
  if (!m) return undefined;
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return m[2].toLowerCase() === "m" ? value / 1000 : value;
}

function paramFromName(id: string): string | undefined {
  const m = PARAM_NAME_RE.exec(id);
  return m ? normalizeParameterSize(`${m[1]}B`) : undefined;
}

function quantFromName(id: string): string | undefined {
  const m = QUANT_NAME_RE.exec(id);
  return m ? m[1].toUpperCase() : undefined;
}

/** `qwen3:32b-32k` → 32768. Values outside a sane range are ignored. */
function contextFromName(id: string): number | undefined {
  const m = CONTEXT_NAME_RE.exec(id);
  if (!m) return undefined;
  const tokens = Number(m[1]) * 1024;
  return Number.isFinite(tokens) && tokens >= 1024 && tokens <= 4_000_000 ? tokens : undefined;
}

/** `http://127.0.0.1:1234/v1/` → `http://127.0.0.1:1234/v1`; junk → undefined. */
export function normalizeEndpoint(raw?: string): string | undefined {
  const text = raw?.trim().replace(/\/+$/, "");
  if (!text) return undefined;
  return text;
}

/** Port → source, so a `--base-url` on a known port is still classified. */
export function kindForEndpoint(endpoint: string): LocalModelSource {
  const m = /^https?:\/\/[^/:]+:(\d+)/i.exec(endpoint.trim());
  switch (m?.[1]) {
    case "1234":
      return "lmstudio";
    case "11434":
      return "ollama";
    case "8080":
      return "llamacpp";
    case "8000":
      return "vllm";
    case "18099":
      return "strata";
    default:
      return "generic";
  }
}

/** Ollama may answer `qwen3-vl:4b-instruct` where `/v1/models` says `...:latest`. */
function normalizeModelId(id: string): string {
  return id.trim().toLowerCase().replace(/:latest$/, "");
}

/* ------------------------------------------------------------------ *
 * HTTP (short, silent, never throws)
 * ------------------------------------------------------------------ */

async function getJson(url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) return undefined;
    const text = await res.text();
    return text ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * Capability reading
 * ------------------------------------------------------------------ */

/** ① `/v1/models` `architecture.input_modalities` (llama.cpp serves it).
 *  Present means decisive: `["text"]` is a real "no", not "unknown". */
function modalitiesFromEntry(entry: Record<string, unknown>): boolean | undefined {
  const arch = asRecord(entry.architecture);
  const inputs = asArray(arch?.input_modalities)?.map((m) => String(m).toLowerCase());
  if (!inputs?.length) return undefined;
  return inputs.includes("image") || inputs.includes("vision");
}

/** Context length as the OpenAI-compatible list reports it. */
function contextFromEntry(entry: Record<string, unknown>): number | undefined {
  const direct = asPositiveInt(entry.context_length) ?? asPositiveInt(entry.max_model_len);
  if (direct) return direct;
  const meta = asRecord(entry.meta);
  return asPositiveInt(meta?.n_ctx) ?? asPositiveInt(meta?.n_ctx_train);
}

interface Draft {
  id: string;
  entry?: Record<string, unknown>;
  parameterSize?: string;
  quantization?: string;
  contextLength?: number;
  vision?: boolean;
  visionSource?: VisionSource;
}

function draftFromEntry(entry: Record<string, unknown>): Draft | undefined {
  const id = asString(entry.id);
  if (!id) return undefined;
  const details = asRecord(entry.details);
  const draft: Draft = {
    id,
    entry,
    parameterSize:
      normalizeParameterSize(asString(details?.parameter_size)) ?? normalizeParameterSize(asString(entry.parameter_size)),
    quantization: asString(details?.quantization_level) ?? asString(entry.quantization),
    contextLength: contextFromEntry(entry),
  };
  const modalities = modalitiesFromEntry(entry);
  if (modalities !== undefined) {
    draft.vision = modalities;
    draft.visionSource = "modalities";
  }
  return draft;
}

interface OllamaTag {
  id: string;
  parameterSize?: string;
  quantization?: string;
}

function draftsFromOllamaTags(payload: unknown): OllamaTag[] {
  const rows = asArray(asRecord(payload)?.models);
  if (!rows) return [];
  const out: OllamaTag[] = [];
  for (const row of rows) {
    const entry = asRecord(row);
    if (!entry) continue;
    const id = asString(entry.name) ?? asString(entry.model);
    if (!id) continue;
    const details = asRecord(entry.details);
    out.push({
      id,
      parameterSize: normalizeParameterSize(asString(details?.parameter_size)),
      quantization: asString(details?.quantization_level),
    });
  }
  return out;
}

/** ② Ollama `/api/show`: `capabilities: ["completion","vision"]` + `model_info.*.context_length`. */
interface OllamaShow {
  vision?: boolean;
  contextLength?: number;
}

function readShow(payload: unknown): OllamaShow {
  const body = asRecord(payload);
  if (!body) return {};
  const out: OllamaShow = {};
  const caps = asArray(body.capabilities)?.map((c) => String(c).toLowerCase());
  if (caps?.length) out.vision = caps.includes("vision");
  const info = asRecord(body.model_info);
  if (info) {
    const lengths = Object.entries(info)
      .filter(([key]) => key.endsWith(".context_length"))
      .map(([, value]) => asPositiveInt(value))
      .filter((n): n is number => typeof n === "number");
    if (lengths.length) out.contextLength = Math.max(...lengths);
  }
  return out;
}

/** Cap on `/api/show` calls: a machine with 40 pulled models should not pay 40 round trips. */
const MAX_SHOW_CALLS = 12;

function finalize(draft: Draft, endpoint: string, kind: LocalModelSource): LocalModel {
  const vision = draft.vision ?? VISION_NAME_RE.test(draft.id);
  const source: VisionSource = draft.visionSource ?? "name";
  const model: LocalModel = { id: draft.id, endpoint, vision, source: kind };
  model.visionSource = source;
  const contextLength = draft.contextLength ?? contextFromName(draft.id);
  if (contextLength) model.contextLength = contextLength;
  const parameterSize = draft.parameterSize ?? paramFromName(draft.id);
  if (parameterSize) model.parameterSize = parameterSize;
  const quantization = draft.quantization ?? quantFromName(draft.id);
  if (quantization) model.quantization = quantization;
  return model;
}

/* ------------------------------------------------------------------ *
 * Probing
 * ------------------------------------------------------------------ */

/**
 * Ask one endpoint what it serves. Returns `undefined` when it answered
 * nothing usable — callers treat that as "not running", never as an error.
 */
export async function probeLocalEndpoint(
  endpoint: string,
  kind: LocalModelSource = "generic",
  opts: ProbeOptions = {}
): Promise<LocalEndpointProbe | undefined> {
  const base = normalizeEndpoint(endpoint);
  if (!base) return undefined;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const headers = { accept: "application/json" };
  const root = base.replace(/\/v\d+$/i, "");

  const [list, tags] = await Promise.all([
    getJson(`${base}/models`, { headers }, timeoutMs),
    kind === "ollama" ? getJson(`${root}/api/tags`, { headers }, timeoutMs) : Promise.resolve(undefined),
  ]);

  const drafts = new Map<string, Draft>();
  for (const row of asArray(asRecord(list)?.data) ?? asArray(list) ?? []) {
    // Tolerate both `{"id": ...}` and a bare `["model-name"]` list.
    if (typeof row === "string") {
      const id = asString(row);
      if (id) drafts.set(normalizeModelId(id), { id });
      continue;
    }
    const entry = asRecord(row);
    const draft = entry ? draftFromEntry(entry) : undefined;
    if (draft) drafts.set(normalizeModelId(draft.id), draft);
  }

  // `/api/tags` fills parameter size / quantization, and lists models when the
  // OpenAI-compatible surface answered with nothing (an old Ollama).
  for (const tag of draftsFromOllamaTags(tags)) {
    const key = normalizeModelId(tag.id);
    const draft = drafts.get(key);
    if (draft) {
      draft.parameterSize ??= tag.parameterSize;
      draft.quantization ??= tag.quantization;
    } else {
      drafts.set(key, { id: tag.id, parameterSize: tag.parameterSize, quantization: tag.quantization });
    }
  }

  if (!drafts.size) return undefined;

  // ② Only Ollama can answer this, and only for models ① left undecided.
  const unknown = [...drafts.values()].filter((d) => d.vision === undefined && d.contextLength === undefined);
  const ask = kind === "ollama" ? unknown.slice(0, MAX_SHOW_CALLS) : [];
  if (ask.length) {
    const shows = await Promise.all(
      ask.map((d) =>
        getJson(
          `${root}/api/show`,
          { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ model: d.id }) },
          timeoutMs
        )
      )
    );
    ask.forEach((draft, i) => {
      const show = readShow(shows[i]);
      if (show.vision !== undefined) {
        draft.vision = show.vision;
        draft.visionSource = "capabilities";
      }
      if (show.contextLength !== undefined) draft.contextLength ??= show.contextLength;
    });
  }

  const models = [...drafts.values()].map((draft) => finalize(draft, base, kind));
  return { endpoint: base, kind, models };
}

/**
 * Probe every known local runtime at once. Each probe has its own timeout and
 * its own failure budget: a hung port costs one `timeoutMs`, the rest still
 * report. Endpoints that answer with no model are dropped.
 */
export async function discoverLocalModels(opts: DiscoverOptions = {}): Promise<LocalEndpointProbe[]> {
  const targets: Array<{ endpoint: string; kind: LocalModelSource }> = [];
  const seen = new Set<string>();
  const wanted = opts.endpoints ?? DEFAULT_LOCAL_ENDPOINTS;
  for (const target of wanted) {
    const endpoint = normalizeEndpoint(target.endpoint);
    if (!endpoint || seen.has(endpoint)) continue;
    seen.add(endpoint);
    targets.push({ endpoint, kind: target.kind ?? kindForEndpoint(endpoint) });
  }
  for (const extra of opts.extraEndpoints ?? []) {
    const endpoint = normalizeEndpoint(extra);
    if (!endpoint || seen.has(endpoint)) continue;
    seen.add(endpoint);
    targets.push({ endpoint, kind: kindForEndpoint(endpoint) });
  }
  if (!targets.length) return [];

  const probes = await Promise.all(
    targets.map((target) =>
      probeLocalEndpoint(target.endpoint, target.kind, { timeoutMs: opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS })
    )
  );
  return probes.filter((probe): probe is LocalEndpointProbe => Boolean(probe?.models.length));
}

/* ------------------------------------------------------------------ *
 * Picking
 * ------------------------------------------------------------------ */

export interface PickModelOptions {
  /** Drop models that cannot see the screen. */
  needVision?: boolean;
  /** `largest` = most parameters first (default); `fastest` = smallest window first. */
  prefer?: "largest" | "fastest";
}

function rank(models: LocalModel[], prefer: "largest" | "fastest"): LocalModel[] {
  const byId = (a: LocalModel, b: LocalModel) => a.id.localeCompare(b.id);
  return [...models].sort((a, b) => {
    if (prefer === "fastest") {
      // Small window first: prefill and attention cost scale with context, and
      // a tight window is the honest proxy for "answers fast on this machine".
      const ctxA = a.contextLength ?? Number.POSITIVE_INFINITY;
      const ctxB = b.contextLength ?? Number.POSITIVE_INFINITY;
      if (ctxA !== ctxB) return ctxA - ctxB;
      const pA = parameterBillions(a.parameterSize) ?? Number.POSITIVE_INFINITY;
      const pB = parameterBillions(b.parameterSize) ?? Number.POSITIVE_INFINITY;
      if (pA !== pB) return pA - pB;
      return byId(a, b);
    }
    const pA = parameterBillions(a.parameterSize) ?? Number.NEGATIVE_INFINITY;
    const pB = parameterBillions(b.parameterSize) ?? Number.NEGATIVE_INFINITY;
    if (pA !== pB) return pB - pA;
    const ctxA = a.contextLength ?? Number.NEGATIVE_INFINITY;
    const ctxB = b.contextLength ?? Number.NEGATIVE_INFINITY;
    if (ctxA !== ctxB) return ctxB - ctxA;
    return byId(a, b);
  });
}

/** The model to run, or `undefined` with the reason available from `pickModelReason`. */
export function pickModel(models: LocalModel[], opts: PickModelOptions = {}): LocalModel | undefined {
  const eligible = opts.needVision ? models.filter((m) => m.vision) : models;
  if (!eligible.length) return undefined;
  return rank(eligible, opts.prefer ?? "largest")[0];
}

/** Why `pickModel` returned what it did — shown by `doctor` and in run logs. */
export function pickModelReason(models: LocalModel[], opts: PickModelOptions = {}): string {
  const prefer = opts.prefer ?? "largest";
  if (!models.length) return "no local model answered on any known runtime";
  if (opts.needVision) {
    const seeing = models.filter((m) => m.vision);
    if (!seeing.length) {
      return `no vision-capable model among ${models.length} discovered (${models.map((m) => m.id).join(", ")})`;
    }
    const chosen = rank(seeing, prefer)[0];
    return `picked ${chosen.id} from ${chosen.endpoint} (${prefer}, vision required, ${seeing.length} capable)`;
  }
  const chosen = rank(models, prefer)[0];
  return `picked ${chosen.id} from ${chosen.endpoint} (${prefer} of ${models.length})`;
}

/* ------------------------------------------------------------------ *
 * Hardware
 * ------------------------------------------------------------------ */

export type HardwareTier = "compact" | "balanced" | "large" | "flagship";

export interface HardwareProfile {
  totalRamGb: number;
  chip: string;
  gpu: "metal" | "cuda" | "cpu";
  /** The whole ladder, so a caller can show it. Values are quantised sizes. */
  recommended: { compact: string; balanced: string; large: string; flagship: string };
  /** The rung this machine falls on. */
  tier: HardwareTier;
  recommendedModel: string;
}

export interface HardwareProfileOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  totalmem?: () => number;
  cpuModel?: () => string | undefined;
  /** `sysctl -n <key>`; injected in tests. */
  sysctl?: (key: string) => Promise<string | undefined>;
  /** `nvidia-smi --query-gpu=name --format=csv,noheader`; injected in tests. */
  nvidiaSmi?: () => Promise<string | undefined>;
}

/**
 * RAM → rung. Thresholds are industry rules of thumb, NOT taken from Freefall:
 * Freefall has no hardware table at all — it hard-codes one 4B Ollama model
 * (`first_model.py: LOCAL_DEFAULT = "qwen3-vl:4b-instruct"`) and never reads
 * RAM, VRAM or the GPU (`grep sysctl|memsize|physicalMemory` → nothing). So:
 *   <16 GB  compact   7B at 4-bit   (~4.5 GB weights + ~4 GB KV/OS headroom)
 *   16–31   balanced  13B at 4-bit  (~8 GB weights)
 *   32–63   large     32B at 4-bit  (~19 GB weights)
 *   ≥64     flagship  70B at 4-bit  (~40 GB weights; Apple Silicon shares RAM
 *                                    with the GPU, Metal's wired limit is ~2/3
 *                                    of RAM by default, so 64 GB is the floor)
 */
export const RANKS: ReadonlyArray<{ minRamGb: number; tier: HardwareTier; model: string }> = [
  { minRamGb: 64, tier: "flagship", model: "70B" },
  { minRamGb: 32, tier: "large", model: "32B" },
  { minRamGb: 16, tier: "balanced", model: "13B" },
  { minRamGb: 0, tier: "compact", model: "7B-4bit" },
];

function defaultSysctl(key: string): Promise<string | undefined> {
  return execFileAsync("sysctl", ["-n", key], { timeout: 1_500 })
    .then(({ stdout }) => stdout.trim() || undefined)
    .catch(() => undefined);
}

function defaultNvidiaSmi(): Promise<string | undefined> {
  return execFileAsync("nvidia-smi", ["--query-gpu=name", "--format=csv,noheader"], { timeout: 1_500 })
    .then(({ stdout }) => stdout.trim() || undefined)
    .catch(() => undefined);
}

/**
 * What this machine can hold. Reads `os.totalmem()` and the platform/arch
 * first; on Apple Silicon it refines both from `sysctl` (`hw.memsize` is exact,
 * `machdep.cpu.brand_string` names the chip). Any sysctl failure falls back to
 * the Node values, so this never throws and never blocks longer than 1.5 s.
 */
export async function hardwareProfile(opts: HardwareProfileOptions = {}): Promise<HardwareProfile> {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const totalmem = opts.totalmem ?? os.totalmem;
  const cpuModel = opts.cpuModel ?? (() => os.cpus()[0]?.model);
  const sysctl = opts.sysctl ?? defaultSysctl;
  const nvidiaSmi = opts.nvidiaSmi ?? defaultNvidiaSmi;

  let bytes = totalmem();
  let chip = cpuModel()?.trim() ?? "";

  if (platform === "darwin") {
    const [memsize, brand] = await Promise.all([sysctl("hw.memsize"), sysctl("machdep.cpu.brand_string")]);
    const parsed = memsize ? Number(memsize) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) bytes = parsed;
    if (brand) chip = brand;
  }

  const totalRamGb = Math.round((bytes / 1024 ** 3) * 10) / 10;

  // Every Mac GPU speaks Metal; CUDA needs an NVIDIA driver present; else CPU.
  let gpu: HardwareProfile["gpu"] = "cpu";
  if (platform === "darwin") gpu = "metal";
  else if (platform === "linux" || platform === "win32") gpu = (await nvidiaSmi()) ? "cuda" : "cpu";

  if (!chip) chip = arch === "arm64" ? "arm64" : "unknown";

  const rung = RANKS.find((r) => totalRamGb >= r.minRamGb) ?? RANKS[RANKS.length - 1];
  return {
    totalRamGb,
    chip,
    gpu,
    recommended: { compact: "7B-4bit", balanced: "13B", large: "32B", flagship: "70B" },
    tier: rung.tier,
    recommendedModel: rung.model,
  };
}

/* ------------------------------------------------------------------ *
 * Convenience
 * ------------------------------------------------------------------ */

/** Every model from every probe, for `pickModel`. */
export function flattenModels(probes: ReadonlyArray<LocalEndpointProbe>): LocalModel[] {
  return probes.flatMap((probe) => probe.models);
}

/**
 * The name heuristic alone (step ③). Exposed so a caller with no probe data —
 * an explicit `--model` on a cold endpoint — can still make the same call.
 */
export function looksLikeVisionModel(id: string): boolean {
  return VISION_NAME_RE.test(id);
}

/** `qwen3-vl:4b-instruct` and `qwen3-vl:4b-instruct:latest` are the same model. */
export function sameModelId(a: string, b: string): boolean {
  return normalizeModelId(a) === normalizeModelId(b);
}

/** One-line summary for logs: `lmstudio:1234 (2) · strata:18099 (1)`. */
export function describeProbes(probes: ReadonlyArray<LocalEndpointProbe>): string {
  if (!probes.length) return "no local runtime answered";
  return probes
    .map((probe) => {
      const port = /:(\d+)(?:\/|$)/.exec(probe.endpoint)?.[1];
      return `${port ? `${probe.kind}:${port}` : probe.kind} (${probe.models.length})`;
    })
    .join(" · ");
}
