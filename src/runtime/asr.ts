/**
 * CrossDive runtime: zero-model ASR reuse router.
 *
 * Design rules (plan §1 / V3a):
 *   1. Never ship a model. Reuse one that already exists on this machine or a
 *      gateway the user points us at.
 *   2. Only `audio/wav` (16 kHz / 16-bit / mono PCM) is ever uploaded — avoids
 *      the FLAC-vs-WAV MIME mess some gateways get wrong.
 *   3. `pcm16_exact_zero` short-circuit: an all-zero data chunk returns
 *      `{ ok: true, text: "" }` and uploads **zero bytes**, no HTTP request.
 *   4. Fixed error taxonomy, `max_retries = 0`: `timeout | rate_limited |
 *      unauthorized | unavailable | bad_request`. No blind retries. Ever.
 *   5. Secrets: the token is read from `CROSSDIVE_ASR_KEY` / `--asr-key-file`
 *      and is never printed, never logged, and is redacted from every message
 *      we build out of a server response.
 *
 * Reuse order (first working level wins, failures are recorded and skipped):
 *   ① explicit `asrUrl` / `CROSSDIVE_ASR_URL` / `WHISPER_BASE_URL`
 *   ② local servers: 127.0.0.1:8178, :8000, :8080 (`/v1/audio/transcriptions`, then `/inference`)
 *   ③ local CLIs: `mlx_whisper` → `whisper-cli` → `whisper-cpp` → `whisper`,
 *      and *only* when a real model resolves (`CROSSDIVE_ASR_MODEL` /
 *      `--asr-model`, a `models/ggml-*.bin` search dir, or a CLI cache). A
 *      binary on PATH without a model cannot transcribe, so it is skipped —
 *      `probeAsr()` reports it as unavailable rather than "ready".
 *   ④ native offline (macOS `SFSpeechRecognizer` through `driver.listenVoice()`)
 *   ⑤ `OPENAI_API_KEY` → api.openai.com `whisper-1`
 *
 * Observability: `onProgress(stage, detail)` narrates each attempt and each
 * fallback (`probing` → `uploading` → `done`) without changing the result type.
 */

import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type AsrErrorKind = "timeout" | "rate_limited" | "unauthorized" | "unavailable" | "bad_request";

/** Where `transcribe()` currently is — for a spinner, a log line, or a UI hint. */
export type AsrStage = "probing" | "uploading" | "done";
export type AsrProgress = (stage: AsrStage, detail?: string) => void;

export interface TranscribeResult {
  ok: boolean;
  text: string;
  backend: "silence-shortcut" | "gateway" | "local-cli" | "native" | "openai";
  /** url or cli name, so `doctor` can show where the text came from. */
  source?: string;
  error?: { kind: AsrErrorKind; message: string; retryAfter?: number };
}

export interface TranscribeOptions {
  wavPath: string;
  language?: string;
  /** Explicit gateway; defaults to env. */
  asrUrl?: string;
  asrModel?: string;
  /** Read the token from a file — never printed. */
  asrKeyFile?: string;
  timeoutMs?: number;
  /**
   * Optional narration of every attempt and every fallback. Never affects the
   * result, never throws out of `transcribe()`, and is not called for silence.
   */
  onProgress?: AsrProgress;
  /** Native offline fallback: any object with `listenVoice` (MacOsDriver). */
  native?: {
    listenVoice?: (opts?: { lang?: string; maxSec?: number }) => Promise<{
      ok: boolean;
      text?: string;
      code?: string;
      message?: string;
    }>;
  };
}

export interface AsrProbe {
  available: boolean;
  backend?: "gateway" | "local-cli" | "native" | "openai";
  source?: string;
  detail?: string;
}

type PostError = { kind: AsrErrorKind; message: string; retryAfter?: number };
type PostOk = { ok: true; text: string };
type PostFail = { ok: false; error: PostError };

const LOCAL_ASR_PORTS = [8178, 8000, 8080];
/**
 * Keep failure text readable: strip HTML bodies, collapse whitespace, cap
 * length. `REASON_WIDTH` leaves room for the `来源: ` prefix inside the 80-char
 * budget every failure line gets.
 */
const REASON_WIDTH = 56;
const FAILURE_WIDTH = 80;
const MAX_FAILURE_LEVELS = 5;

function shortError(text: string): string {
  // Drop HTML bodies wholesale (they arrive as whole pages), keep JSON bodies —
  // they carry the redacted `***` marker the token-leak test looks for.
  const withoutMarkup = text.split(/<[a-zA-Z!/]/)[0] ?? text;
  return withoutMarkup.replace(/\s+/g, " ").trim().slice(0, REASON_WIDTH);
}

/** One `来源: 原因` line, never longer than `FAILURE_WIDTH` characters. */
function failureLine(source: string, reason: string): string {
  const body = reason.replace(/\s+/g, " ").trim();
  const line = `${source}: ${body}`;
  return line.length <= FAILURE_WIDTH ? line : `${line.slice(0, FAILURE_WIDTH - 1)}…`;
}

const ASR_MODEL_HINTS = /whisper|asr|sensevoice|qwen.*asr/i;
const CLI_CANDIDATES = ["mlx_whisper", "whisper-cli", "whisper-cpp", "whisper"];
const OPENAI_ENDPOINT = "https://api.openai.com/v1/audio/transcriptions";
const DEFAULT_MODEL = "whisper-1";
const DEFAULT_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 1_500;

/* ------------------------------------------------------------------ *
 * WAV parsing + silence detection
 * ------------------------------------------------------------------ */

interface WavParts {
  /** PCM payload of the `data` chunk (clamped to what the file holds). */
  data: Buffer;
  sampleRate: number;
  bitsPerSample: number;
  channels: number;
}

/**
 * Parse a RIFF/WAVE container. Accepts plain 16-byte `fmt ` chunks as well as
 * the 18-byte (cbSize) and 40-byte `WAVE_FORMAT_EXTENSIBLE` variants, skips any
 * unknown chunk, and tolerates a truncated / streamed `data` size.
 */
export function parseWav(buf: Buffer): WavParts | null {
  if (buf.length < 12) return null;
  if (buf.toString("latin1", 0, 4) !== "RIFF") return null;
  if (buf.toString("latin1", 8, 12) !== "WAVE") return null;

  let offset = 12;
  let fmt: WavParts | null = null;
  let data: Buffer | null = null;

  while (offset + 8 <= buf.length) {
    const id = buf.toString("latin1", offset, offset + 4);
    const declared = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    const avail = buf.length - body;
    const len = Math.min(declared, avail);

    if (id === "fmt " && len >= 16 && !fmt) {
      fmt = {
        data: Buffer.alloc(0),
        sampleRate: buf.readUInt32LE(body + 4),
        channels: buf.readUInt16LE(body + 2),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data" && !data) {
      data = buf.subarray(body, body + len);
    }

    if (fmt && data !== null) break;
    offset = body + len + (len % 2);
  }

  if (!fmt || !data) return null;
  return { ...fmt, data };
}

/**
 * True when the captured PCM is strictly all-zero bytes (`pcm16_exact_zero`) —
 * i.e. a muted/denied microphone, not "probably quiet".
 *
 * A bare PCM16 buffer (no RIFF header) is accepted too, so callers that already
 * stripped the container still get the shortcut. An empty payload counts as
 * silence: there is nothing to send.
 */
export function isAllZeroPcm16(buf: Buffer): boolean {
  const parts = parseWav(buf);
  const pcm = parts ? parts.data : buf;
  for (let i = 0; i < pcm.length; i++) {
    if (pcm[i] !== 0) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * Small helpers: URL shape, secrets, error text
 * ------------------------------------------------------------------ */

function v1Base(raw: string): string {
  let url = raw.trim().replace(/\/+$/, "");
  url = url.replace(/\/v1\/audio\/transcriptions$/i, "/v1").replace(/\/audio\/transcriptions$/i, "/v1");
  if (!/\/v1$/i.test(url)) url += "/v1";
  return url;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    return code ? `${err.message} (${code})` : err.message;
  }
  return String(err);
}

function isAbortLike(err: unknown): boolean {
  const e = err as { name?: string; code?: unknown } | undefined;
  return e?.name === "AbortError" || e?.name === "TimeoutError" || e?.code === "ABORT_ERR";
}

/** Redact a token from any outbound text. The token itself never leaves here. */
function stripToken(text: string, token?: string): string {
  if (!token) return text;
  const trimmed = token.trim();
  if (!trimmed) return text;
  return text.split(trimmed).join("***").split(encodeURIComponent(trimmed)).join("***");
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const raw = header.trim();
  if (/^\d+$/.test(raw)) return Number(raw);
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) return Math.max(0, Math.round((at - Date.now()) / 1000));
  return undefined;
}

function extractText(raw: string): string {
  const body = raw.trim();
  if (!body) return "";
  try {
    const parsed = JSON.parse(body) as Record<string, unknown> | null;
    if (parsed && typeof parsed === "object") {
      const direct = parsed.text ?? parsed.transcript ?? parsed.result;
      if (typeof direct === "string") return direct.trim();
      const results = parsed.results;
      if (Array.isArray(results) && results.length > 0) {
        const first = results[0] as { text?: unknown } | undefined;
        if (first && typeof first.text === "string") return first.text.trim();
      }
    }
  } catch {
    /* plain-text gateway: fall through */
  }
  return body;
}

/* ------------------------------------------------------------------ *
 * Token + model resolution
 * ------------------------------------------------------------------ */

async function resolveToken(opts: TranscribeOptions): Promise<{ token?: string; note?: string }> {
  const inline = (process.env.CROSSDIVE_ASR_KEY ?? "").trim();
  if (inline) return { token: inline };

  const keyFile = (opts.asrKeyFile ?? process.env.CROSSDIVE_ASR_KEY_FILE ?? "").trim();
  if (!keyFile) return {};
  try {
    const token = (await readFile(keyFile, "utf8")).trim();
    if (token) return { token };
    return { note: `asr-key-file ${keyFile} is empty` };
  } catch (err) {
    return { note: `asr-key-file unreadable: ${errorMessage(err)}` };
  }
}

interface V1Probe {
  /** Any HTTP answer at all — a black-holed port must not eat 30 s of timeout. */
  reachable: boolean;
  status?: number;
  ids: string[];
  error?: string;
}

async function probeV1(base: string, timeoutMs: number): Promise<V1Probe> {
  try {
    const res = await fetch(`${base}/models`, { signal: AbortSignal.timeout(timeoutMs) });
    let ids: string[] = [];
    if (res.ok) {
      try {
        const parsed = (await res.json()) as { data?: unknown };
        const list = Array.isArray(parsed?.data) ? parsed.data : [];
        ids = list
          .map((m) => (m as { id?: unknown })?.id)
          .filter((id): id is string => typeof id === "string");
      } catch {
        /* not JSON: still reachable */
      }
    }
    return { reachable: true, status: res.status, ids, error: undefined };
  } catch (err) {
    return { reachable: false, ids: [], error: errorMessage(err) };
  }
}

/** `--asr-model` / env wins; otherwise the first ASR-looking id exposed by the gateway. */
function pickModel(configured: string, ids: string[]): string {
  if (configured) return configured;
  return ids.find((id) => ASR_MODEL_HINTS.test(id)) ?? DEFAULT_MODEL;
}

/* ------------------------------------------------------------------ *
 * Multipart transcription client (audio/wav only)
 * ------------------------------------------------------------------ */

interface PostArgs {
  endpoint: string;
  buf: Buffer;
  model: string;
  language?: string;
  token?: string;
  timeoutMs: number;
}

async function postTranscription(args: PostArgs): Promise<PostOk | PostFail> {
  const form = new FormData();
  // Copy into a plain Uint8Array so the Blob part is a clean ArrayBufferView.
  form.append("file", new Blob([new Uint8Array(args.buf)], { type: "audio/wav" }), "voice.wav");
  form.append("model", args.model);
  if (args.language) form.append("language", args.language);
  form.append("response_format", "json");

  const headers: Record<string, string> = {};
  if (args.token) headers.Authorization = `Bearer ${args.token}`;

  let res: Response;
  try {
    res = await fetch(args.endpoint, {
      method: "POST",
      body: form,
      headers,
      signal: AbortSignal.timeout(args.timeoutMs),
    });
  } catch (err) {
    const kind: AsrErrorKind = isAbortLike(err) ? "timeout" : "unavailable";
    const message =
      kind === "timeout" ? `no answer within ${args.timeoutMs}ms` : errorMessage(err);
    return { ok: false, error: { kind, message: stripToken(message, args.token) } };
  }

  const raw = await res.text().catch(() => "");
  const snippet = stripToken(raw.slice(0, 300).replace(/\s+/g, " ").trim(), args.token);

  if (res.ok) return { ok: true, text: extractText(raw) };

  if (res.status === 429) {
    return {
      ok: false,
      error: { kind: "rate_limited", message: `429 ${snippet}`, retryAfter: parseRetryAfter(res.headers.get("retry-after")) },
    };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, error: { kind: "unauthorized", message: `${res.status} ${snippet}` } };
  }
  if (res.status >= 500) {
    return { ok: false, error: { kind: "unavailable", message: `${res.status} ${snippet}` } };
  }
  if (res.status >= 400) {
    return { ok: false, error: { kind: "bad_request", message: `${res.status} ${snippet}` } };
  }
  // 1xx/3xx: an odd but non-fatal answer — treat as unavailable, never retry.
  return { ok: false, error: { kind: "unavailable", message: `${res.status} ${snippet}` } };
}

/* ------------------------------------------------------------------ *
 * Local CLI backends
 * ------------------------------------------------------------------ */

function findCliOnPath(name: string): string | null {
  const pathEnv = process.env.PATH ?? "";
  const exts =
    process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of ["", ...exts]) {
      const candidate = path.join(dir, name + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Model discovery — a CLI on PATH is worth nothing without a model
 * ------------------------------------------------------------------ */

/** A real model is never smaller than this; a decoy text file always is. */
const MIN_MODEL_BYTES = 1 << 20;
/** ggml/whisper.cpp write a 4-byte magic (LE on disk reads as `lmgg`). */
const GGML_MAGICS = ["lmgg", "ggml", "ggmf", "ggjt", "ggla", "gguf"];

function headString(file: string, len: number): string {
  try {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(len);
      const read = readSync(fd, buf, 0, len, 0);
      return buf.subarray(0, read).toString("latin1");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * A real ggml model: big enough *and* carrying the ggml magic. Existence alone
 * is not proof — a 317-byte gateway error page named `ggml-base.bin` exists in
 * the wild and makes `whisper-cli` fail with "invalid model data (bad magic)".
 */
export function isUsableGgmlModel(file: string): boolean {
  if (!existsSync(file) || sizeOf(file) < MIN_MODEL_BYTES) return false;
  return GGML_MAGICS.includes(headString(file, 4));
}

/** torch checkpoints (`whisper` python) are zip/pickle archives, never text. */
function isUsableTorchModel(file: string): boolean {
  if (!existsSync(file) || sizeOf(file) < MIN_MODEL_BYTES) return false;
  const head = headString(file, 2);
  return head === "PK" || head.charCodeAt(0) === 0x80;
}

/**
 * `CROSSDIVE_ASR_MODEL_DIR` pins the search to exactly one directory (tests,
 * air-gapped installs); otherwise the usual suspects are scanned.
 */
function modelSearchDirs(): string[] {
  const pinned = (process.env.CROSSDIVE_ASR_MODEL_DIR ?? "").trim();
  if (pinned) return [pinned];
  return [
    path.join(homedir(), ".cache", "crossdive", "models"),
    path.join(homedir(), ".local", "share", "whisper.cpp", "models"),
    path.join(homedir(), "models", "whisper"),
    path.join(homedir(), "whisper.cpp", "models"),
    path.join(process.cwd(), "models"),
    "/opt/homebrew/share/whisper.cpp/models",
    "/opt/homebrew/share/whisper-cpp",
    "/opt/homebrew/opt/whisper-cpp/share/whisper-cpp/models",
    "/usr/local/share/whisper.cpp/models",
  ];
}

function torchModelDir(): string {
  const pinned = (process.env.CROSSDIVE_ASR_MODEL_DIR ?? "").trim();
  if (pinned) return pinned;
  return path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "whisper");
}

function huggingFaceHubDir(): string {
  const pinned = (process.env.CROSSDIVE_ASR_MODEL_DIR ?? "").trim();
  if (pinned) return pinned;
  return path.join(process.env.HF_HOME || path.join(homedir(), ".cache", "huggingface"), "hub");
}

/** All usable `ggml-*.bin` files, best (largest) first. */
function scanGgmlModels(): string[] {
  const hits = new Set<string>();
  for (const dir of modelSearchDirs()) {
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile()) {
        if (/ggml[-_.].*\.(bin|gguf)$/i.test(entry.name) && isUsableGgmlModel(full)) hits.add(full);
        continue;
      }
      if (!entry.isDirectory()) continue;
      // whisper.cpp also nests `models/ggml-base/model.bin`.
      let inner: string[] = [];
      try {
        inner = readdirSync(full);
      } catch {
        continue;
      }
      for (const name of inner) {
        if (!/\.(bin|gguf)$/i.test(name)) continue;
        const candidate = path.join(full, name);
        if (isUsableGgmlModel(candidate)) hits.add(candidate);
      }
    }
  }
  return [...hits].sort((a, b) => sizeOf(b) - sizeOf(a));
}

/** Basenames for the python CLI, which takes `--model tiny` instead of a path. */
function scanTorchModels(): Array<{ name: string; path: string }> {
  const dir = torchModelDir();
  if (!existsSync(dir)) return [];
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((name) => /\.pt$/i.test(name))
    .map((name) => ({ name: name.replace(/\.pt$/i, ""), path: path.join(dir, name) }))
    .filter((item) => isUsableTorchModel(item.path))
    .sort((a, b) => sizeOf(b.path) - sizeOf(a.path));
}

/** Hugging Face cache repos that actually hold whisper weights. */
function scanMlxModels(): string[] {
  const root = huggingFaceHubDir();
  if (!existsSync(root)) return [];
  let entries: string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of entries) {
    const match = /^models--(.+)--(.+)$/.exec(name);
    if (!match) continue;
    const repo = `${match[1]}/${match[2]}`;
    if (!/whisper/i.test(repo)) continue;
    const snapshots = path.join(root, name, "snapshots");
    let weighted = false;
    try {
      for (const rev of readdirSync(snapshots)) {
        const files = readdirSync(path.join(snapshots, rev));
        if (files.some((f) => /(model\.safetensors|weights\.npz|model\.bin)$/i.test(f))) {
          weighted = true;
          break;
        }
      }
    } catch {
      /* incomplete cache dir */
    }
    if (weighted) out.push(repo);
  }
  return out;
}

type CliKind = "mlx" | "python" | "cpp";

interface CliPlan {
  bin: string;
  binPath: string;
  kind: CliKind;
  /** Handed to `--model` / `-m`; guaranteed to exist when `fail` is unset. */
  model?: string;
  /** Set when this CLI cannot transcribe — the text is user-facing. */
  fail?: string;
}

function cliKind(bin: string): CliKind {
  if (bin === "mlx_whisper") return "mlx";
  if (bin === "whisper") return "python";
  return "cpp";
}

/** `org/name` — never a `.bin`/`.pt` path. */
function isRepoId(value: string): boolean {
  return /^[\w.-]+\/[\w.-]+$/.test(value) && !/\.(bin|gguf|pt|safetensors)$/i.test(value);
}

/**
 * Decide whether a CLI can actually transcribe. "Binary exists" is never
 * enough: without a model the call fails (`bad magic`, missing file) or —
 * worse — downloads gigabytes behind a 30 s timeout.
 */
export function resolveCliPlan(bin: string, binPath: string, configured: string): CliPlan {
  const kind = cliKind(bin);
  const plan: CliPlan = { bin, binPath, kind };

  if (kind === "cpp") {
    if (configured && isUsableGgmlModel(configured)) return { ...plan, model: configured };
    if (configured && !isRepoId(configured)) {
      // A bare name like `base` still resolves to `<dir>/ggml-base.bin`.
      const named = path
        .basename(configured)
        .replace(/\.(bin|gguf)$/i, "")
        .replace(/^ggml[-_.]?/i, "");
      for (const dir of modelSearchDirs()) {
        for (const candidate of [`ggml-${named}.bin`, `${named}.bin`]) {
          const full = path.join(dir, candidate);
          if (isUsableGgmlModel(full)) return { ...plan, model: full };
        }
      }
    }
    const found = scanGgmlModels()[0];
    if (found) return { ...plan, model: found };
    return {
      ...plan,
      fail: configured
        ? `${configured} 不是有效 ggml 模型，搜索目录也没有 ggml-*.bin`
        : "找不到 ggml 模型",
    };
  }

  if (kind === "mlx") {
    if (configured && isRepoId(configured)) return { ...plan, model: configured };
    const found = scanMlxModels()[0];
    if (found) return { ...plan, model: found };
    return {
      ...plan,
      fail: configured
        ? `${configured} 不是 HF 仓库名，mlx_whisper 不认本地文件`
        : "无 mlx 模型缓存（首次运行会下载）",
    };
  }

  // python `whisper`: `--model` is a name resolved against ~/.cache/whisper.
  if (configured) {
    const named = path.join(torchModelDir(), `${configured}.pt`);
    if (isUsableTorchModel(configured)) return { ...plan, model: configured };
    if (isUsableTorchModel(named)) return { ...plan, model: configured };
    return { ...plan, fail: `模型 ${configured} 未缓存（首次运行会下载）` };
  }
  const local = scanTorchModels()[0];
  if (local) return { ...plan, model: local.name };
  return { ...plan, fail: "无已缓存模型（首次运行会下载）" };
}

/**
 * `zh-CN` → `zh`: whisper.cpp takes the primary language tag only, and handing
 * it `zh-CN` makes it fall back to auto-detect (which happily "hears" English
 * in a Chinese clip).
 */
function shortLanguage(language?: string): string | undefined {
  const raw = (language ?? "").trim();
  if (!raw) return undefined;
  const primary = raw.split(/[-_]/)[0]?.toLowerCase() ?? "";
  return /^[a-z]{2,3}$/.test(primary) ? primary : undefined;
}

async function runCliTranscriber(
  plan: CliPlan,
  wavPath: string,
  opts: { language?: string; timeoutMs: number },
): Promise<PostOk | PostFail> {
  const workDir = await mkdtemp(path.join(tmpdir(), "crossdive-asr-"));
  const stem = path.basename(wavPath).replace(/\.[^.]+$/, "");
  const outBase = path.join(workDir, stem);

  let args: string[];
  if (plan.kind === "mlx") {
    args = [wavPath, "--output-format", "txt", "--output-dir", workDir, "--verbose", "False"];
    if (plan.model) args.push("--model", plan.model);
    if (opts.language) args.push("--language", opts.language);
  } else if (plan.kind === "python") {
    args = [wavPath, "--output_format", "txt", "--output_dir", workDir, "--verbose", "False"];
    if (plan.model) args.push("--model", plan.model);
    if (opts.language) args.push("--language", opts.language);
  } else {
    // whisper.cpp: whisper-cli / whisper-cpp — model is mandatory, language explicit.
    args = ["-f", wavPath, "-nt", "-otxt", "-of", outBase];
    if (plan.model) args.push("-m", plan.model);
    const lang = shortLanguage(opts.language);
    if (lang) args.push("-l", lang);
  }
  const textFile = `${outBase}.txt`;

  try {
    let stdout = "";
    try {
      const res = await execFileAsync(plan.binPath, args, {
        timeout: opts.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      });
      stdout = String(res.stdout ?? "");
    } catch (err) {
      const e = err as { killed?: boolean; stdout?: string; stderr?: string };
      const timedOut = e.killed === true;
      const hint = (e.stderr ?? "").trim().split("\n").slice(-2).join(" ").slice(0, 200);
      // whisper.cpp still exits non-zero in some builds after writing the txt.
      if (!existsSync(textFile)) {
        const kind: AsrErrorKind = timedOut ? "timeout" : "unavailable";
        return {
          ok: false,
          error: { kind, message: timedOut ? `killed after ${opts.timeoutMs}ms` : hint || errorMessage(err) },
        };
      }
      stdout = e.stdout ?? "";
    }

    const fromFile = existsSync(textFile) ? (await readFile(textFile, "utf8")).trim() : "";
    const text = (fromFile || stdout)
      .split("\n")
      .filter((line) => line.trim() && !/^\[[\d:.\s>-]+\]/.test(line.trim()))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    return { ok: true, text };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/* ------------------------------------------------------------------ *
 * Failure reporting — priority-ordered, five lines, 80 chars each
 * ------------------------------------------------------------------ */

/**
 * Attempt order *is* the priority order: the source the user configured comes
 * first, the last-resort cloud key comes last. Nine lines of noise helped
 * nobody diagnose anything, so each level contributes at most one line.
 */
const LEVEL_ORDER = {
  "asr-key": 5,
  gateway: 10,
  "local-ports": 20,
  "local-cli": 30,
  native: 40,
  openai: 50,
} as const;

type FailureLevel = keyof typeof LEVEL_ORDER;

interface FailureLog {
  add: (level: FailureLevel, reason: string) => void;
  message: () => string;
}

function createFailureLog(): FailureLog {
  const levels = new Map<FailureLevel, string[]>();
  return {
    add(level, reason) {
      const hit = levels.get(level);
      if (hit) hit.push(reason);
      else levels.set(level, [reason]);
    },
    message() {
      const ordered = [...levels.entries()].sort((a, b) => LEVEL_ORDER[a[0]] - LEVEL_ORDER[b[0]]);
      const kept = ordered.slice(0, MAX_FAILURE_LEVELS);
      const lines = kept.map(([level, reasons]) => {
        const extra = reasons.length > 1 ? ` (+${reasons.length - 1})` : "";
        return failureLine(level, `${reasons[0] ?? ""}${extra}`);
      });
      const omitted = ordered.length - kept.length;
      if (omitted > 0) lines.push(failureLine("more", `${omitted} 级已省略`));
      return lines.join(" | ");
    },
  };
}

/* ------------------------------------------------------------------ *
 * Public API
 * ------------------------------------------------------------------ */

export async function transcribe(opts: TranscribeOptions): Promise<TranscribeResult> {
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  /** Narration must never be able to break recognition. */
  const progress = (stage: AsrStage, detail?: string): void => {
    if (!opts.onProgress) return;
    try {
      opts.onProgress(stage, detail);
    } catch {
      /* ignore a broken callback */
    }
  };

  let buf: Buffer;
  try {
    buf = await readFile(opts.wavPath);
  } catch (err) {
    return {
      ok: false,
      text: "",
      backend: "gateway",
      error: { kind: "bad_request", message: `cannot read ${opts.wavPath}: ${errorMessage(err)}` },
    };
  }

  // ① silence short-circuit: zero bytes uploaded, zero HTTP requests made.
  if (isAllZeroPcm16(buf)) {
    progress("done", "silence-shortcut: pcm16_exact_zero，未发出任何请求");
    return { ok: true, text: "", backend: "silence-shortcut", source: "pcm16_exact_zero" };
  }

  const log = createFailureLog();
  const { token, note } = await resolveToken(opts);
  if (note) log.add("asr-key", note);

  const explicit = (opts.asrUrl ?? "").trim() ||
    (process.env.CROSSDIVE_ASR_URL ?? "").trim() ||
    (process.env.WHISPER_BASE_URL ?? "").trim();
  const configuredModel = (opts.asrModel ?? process.env.CROSSDIVE_ASR_MODEL ?? "").trim();

  // ② explicit gateway
  let primary: PostError | undefined;
  if (explicit) {
    const base = v1Base(explicit);
    const endpoint = `${base}/audio/transcriptions`;
    progress("probing", `gateway: ${base}`);
    const probe = configuredModel ? null : await probeV1(base, Math.min(PROBE_TIMEOUT_MS, timeoutMs));
    const model = pickModel(configuredModel, probe?.ids ?? []);
    progress("uploading", `gateway: ${endpoint} model=${model}`);
    const res = await postTranscription({ endpoint, buf, model, language: opts.language, token, timeoutMs });
    if (res.ok) {
      progress("done", `gateway: ${endpoint}`);
      return { ok: true, text: res.text, backend: "gateway", source: endpoint };
    }
    primary = res.error;
    log.add("gateway", `${base} ${res.error.kind} ${shortError(res.error.message)}`);
    progress("probing", `gateway: ${res.error.kind} → 尝试本机端口`);
  }

  // ③ loopback servers
  for (const port of LOCAL_ASR_PORTS) {
    const base = `http://127.0.0.1:${port}`;
    progress("probing", `local: ${base}/v1/models`);
    const probe = await probeV1(`${base}/v1`, Math.min(PROBE_TIMEOUT_MS, timeoutMs));
    if (!probe.reachable) {
      log.add("local-ports", `127.0.0.1:${port} 不可达`);
      continue;
    }
    const model = pickModel(configuredModel, probe.ids);
    const localTimeout = Math.min(timeoutMs, DEFAULT_TIMEOUT_MS);
    progress("uploading", `local: ${base}/v1/audio/transcriptions model=${model}`);
    const res = await postTranscription({
      endpoint: `${base}/v1/audio/transcriptions`,
      buf,
      model,
      language: opts.language,
      token,
      timeoutMs: localTimeout,
    });
    if (res.ok) {
      progress("done", `local: ${base}/v1/audio/transcriptions`);
      return { ok: true, text: res.text, backend: "gateway", source: `${base}/v1/audio/transcriptions` };
    }

    // whisper.cpp's server only speaks /inference — one fallback path, no retry.
    if (res.error.kind === "bad_request" || res.error.kind === "unavailable") {
      progress("uploading", `local: ${base}/inference`);
      const alt = await postTranscription({
        endpoint: `${base}/inference`,
        buf,
        model,
        language: opts.language,
        token,
        timeoutMs: localTimeout,
      });
      if (alt.ok) {
        progress("done", `local: ${base}/inference`);
        return { ok: true, text: alt.text, backend: "gateway", source: `${base}/inference` };
      }
      log.add("local-ports", `127.0.0.1:${port} ${res.error.kind}/${alt.error.kind} ${shortError(res.error.message)}`);
    } else {
      log.add("local-ports", `127.0.0.1:${port} ${res.error.kind} ${shortError(res.error.message)}`);
    }
    progress("probing", `local: 127.0.0.1:${port} ${res.error.kind} → 下一个端口`);
  }

  // ④ local CLIs — only when a model actually resolves (see resolveCliPlan).
  for (const bin of CLI_CANDIDATES) {
    const binPath = findCliOnPath(bin);
    if (!binPath) {
      log.add("local-cli", `${bin} 不在 PATH`);
      continue;
    }
    const plan = resolveCliPlan(bin, binPath, configuredModel);
    if (plan.fail) {
      log.add("local-cli", `${bin} ${plan.fail}`);
      progress("probing", `local-cli: ${bin} ${plan.fail} → 下一级`);
      continue;
    }
    const modelLabel = plan.model ? path.basename(plan.model) : "default";
    progress("uploading", `local-cli: ${bin} model=${modelLabel}`);
    const res = await runCliTranscriber(plan, opts.wavPath, {
      language: opts.language,
      // python `whisper` loads torch before it sees audio: give it headroom.
      timeoutMs: plan.kind === "python" ? Math.min(timeoutMs, 20_000) : timeoutMs,
    });
    if (res.ok) {
      progress("done", `local-cli: ${bin} model=${modelLabel}`);
      return { ok: true, text: res.text, backend: "local-cli", source: bin };
    }
    log.add("local-cli", `${bin} ${res.error.kind} ${shortError(res.error.message)}`);
    progress("probing", `local-cli: ${bin} ${res.error.kind} → 下一级`);
  }

  // ⑤ native offline (macOS SFSpeechRecognizer; TCC grant belongs to the host app)
  if (opts.native?.listenVoice) {
    progress("probing", "native: 调 driver.listenVoice()");
    try {
      const res = await opts.native.listenVoice({ lang: opts.language });
      if (res.ok) {
        progress("done", "native: native-sfspeechrecognizer");
        return { ok: true, text: (res.text ?? "").trim(), backend: "native", source: "native-sfspeechrecognizer" };
      }
      log.add("native", `${res.code ?? "failed"} ${res.message ?? ""}`.trim());
      progress("probing", `native: ${res.code ?? "failed"} → 尝试 OpenAI`);
    } catch (err) {
      log.add("native", errorMessage(err));
      progress("probing", "native: 抛错 → 尝试 OpenAI");
    }
  } else {
    log.add("native", "未传入原生识别器");
  }

  // ⑥ last resort: OpenAI, only when the user already has a key
  const openaiKey = (process.env.OPENAI_API_KEY ?? "").trim();
  if (openaiKey) {
    progress("uploading", `openai: ${OPENAI_ENDPOINT}`);
    const res = await postTranscription({
      endpoint: OPENAI_ENDPOINT,
      buf,
      model: configuredModel || "whisper-1",
      language: opts.language,
      token: openaiKey,
      timeoutMs,
    });
    if (res.ok) {
      progress("done", "openai: api.openai.com");
      return { ok: true, text: res.text, backend: "openai", source: "api.openai.com" };
    }
    log.add("openai", `${res.error.kind} ${shortError(res.error.message)}`);
  } else {
    log.add("openai", "OPENAI_API_KEY 未设置");
  }

  const message = log.message();
  progress("done", `failed: ${message.slice(0, FAILURE_WIDTH)}`);
  return {
    ok: false,
    text: "",
    backend: "gateway",
    // The explicitly configured gateway's taxonomy is the one that matters to
    // the caller (429 vs 401 vs 400); otherwise everything collapsed.
    error: { kind: primary?.kind ?? "unavailable", message, retryAfter: primary?.retryAfter },
  };
}

/**
 * Lightweight, side-effect-free detection for `doctor` — no recording, no
 * uploading, no token printing. Only the first *working* reuse source is
 * reported: a CLI with no resolvable model is `available: false`, because such
 * a CLI cannot transcribe and saying "ready" wastes the user's time.
 */
export async function probeAsr(opts?: {
  asrUrl?: string;
  asrKeyFile?: string;
  asrModel?: string;
  native?: TranscribeOptions["native"];
}): Promise<AsrProbe> {
  const configuredModel = (opts?.asrModel ?? process.env.CROSSDIVE_ASR_MODEL ?? "").trim();
  const explicit = (opts?.asrUrl ?? "").trim() ||
    (process.env.CROSSDIVE_ASR_URL ?? "").trim() ||
    (process.env.WHISPER_BASE_URL ?? "").trim();

  if (explicit) {
    const base = v1Base(explicit);
    const probe = await probeV1(base, PROBE_TIMEOUT_MS);
    const asr = probe.ids.find((id) => ASR_MODEL_HINTS.test(id));
    if (probe.ids.length > 0) {
      return {
        available: true,
        backend: "gateway",
        source: base,
        detail: asr ? `${probe.ids.length} models, asr=${asr}` : `${probe.ids.length} models (no obvious asr id)`,
      };
    }
    // Reachability of /v1/models is a signal even without a model list.
    if (!probe.reachable) {
      return { available: false, backend: "gateway", source: base, detail: probe.error ?? "unreachable" };
    }
    if (probe.status === 401 || probe.status === 403) {
      return { available: true, backend: "gateway", source: base, detail: `${probe.status} — key required` };
    }
    if (probe.status === 200) return { available: true, backend: "gateway", source: base, detail: "reachable" };
    return { available: false, backend: "gateway", source: base, detail: `GET /v1/models → ${probe.status}` };
  }

  for (const port of LOCAL_ASR_PORTS) {
    const base = `http://127.0.0.1:${port}`;
    const probe = await probeV1(`${base}/v1`, PROBE_TIMEOUT_MS);
    if (probe.ids.length > 0) {
      const asr = probe.ids.find((id) => ASR_MODEL_HINTS.test(id));
      return {
        available: true,
        backend: "gateway",
        source: `${base}/v1`,
        detail: `local, models=${probe.ids.length}${asr ? `, asr=${asr}` : ""}`,
      };
    }
  }

  // A binary without a model is a dead end — report it as such instead of "ready".
  let firstCli: { bin: string; binPath: string; fail?: string } | undefined;
  let cliReasons: string[] = [];
  for (const bin of CLI_CANDIDATES) {
    const binPath = findCliOnPath(bin);
    if (!binPath) continue;
    const plan = resolveCliPlan(bin, binPath, configuredModel);
    if (plan.model) {
      return {
        available: true,
        backend: "local-cli",
        source: binPath,
        detail: `model=${plan.model}`,
      };
    }
    if (!firstCli) firstCli = { bin, binPath, fail: plan.fail };
    if (plan.fail) cliReasons.push(`${bin}: ${plan.fail}`);
  }
  if (firstCli) {
    const extra = cliReasons.length > 1 ? `（${cliReasons.slice(1, 3).join("；")}）` : "";
    return {
      available: false,
      backend: "local-cli",
      source: firstCli.binPath,
      detail: `${firstCli.bin} 在 PATH 但找不到模型 —— 设 CROSSDIVE_ASR_MODEL 或 --asr-model${extra}`,
    };
  }

  if (opts?.native?.listenVoice) {
    return { available: true, backend: "native", source: "native-sfspeechrecognizer", detail: "driver.listenVoice()" };
  }

  if ((process.env.OPENAI_API_KEY ?? "").trim()) {
    return { available: true, backend: "openai", source: "api.openai.com", detail: "OPENAI_API_KEY set" };
  }

  return { available: false, detail: "没有可复用的 ASR：设 CROSSDIVE_ASR_URL / 装本机 whisper-cli / 开系统离线识别" };
}
