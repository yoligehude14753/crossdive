/**
 * Single owner of the adb server.
 *
 * Why this exists (two problems it fixes at once):
 *
 *  1. `adb` has **no authentication**: any local process that can reach the server
 *     port talks to every authorised device, and `adb -a` publishes that to the whole
 *     network. So the connector never sits on the well-known 5037: it picks a random
 *     port in 18000..19000 (unless ANDROID_ADB_SERVER_PORT pins one), records it in
 *     ~/.cache/crossdive/adb-server.json (mode 0600) and reuses it next time.
 *     It also refuses a server that ended up bound to `*` / `0.0.0.0` / `[::]`:
 *     that one is killed and restarted on loopback, and the reason is kept as a note.
 *
 *  2. Every host (MCP, CLI, run) used to hold its own adb path/port/forward state and
 *     they fought over `forward tcp:27190` and the virtual display. Now there is one
 *     connector instance per process, all adb calls go through it, and calls are
 *     serialised so two callers can never interleave their argv/output.
 *
 * Every command is an argv array — never a shell string. Serials on real devices
 * contain spaces and parentheses (`adb-xxxx (2)._adb-tls-connect._tcp`), so a shell
 * round-trip would be a bug *and* an injection vector.
 *
 * doctor / phone-net only read the state through `adbServerInfo()` / `adbServerState()`.
 */

import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const ADB_TIMEOUT_MS = 20_000;
/** Random-port window: outside the range of anything a human would have pinned. */
export const ADB_PORT_MIN = 18_000;
export const ADB_PORT_MAX = 19_000;
const PROBE_TIMEOUT_MS = 3_000;

export type AdbServerSource = "env" | "explicit" | "cache" | "fresh" | "legacy";

export interface AdbServerInfo {
  port: number;
  adbPath: string;
  /** ISO timestamp of the moment this process decided on the port. */
  createdAt: string;
  source: AdbServerSource;
  /** Human readable note about a self-heal (`-a` relink, stale cache, ...). */
  note?: string;
}

export interface AdbExecOptions {
  /** Insert `-s <serial>` before the command. */
  serial?: string;
  timeoutMs?: number;
}

export interface AdbExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface AdbExecBufferResult {
  ok: boolean;
  buf: Buffer;
  stderr: string;
  code: number | null;
}

export class AdbNotFoundError extends Error {
  readonly searched: string[];
  constructor(searched: string[]) {
    super("adb not found — install Android platform-tools or set ADB_PATH.");
    this.name = "AdbNotFoundError";
    this.searched = searched;
  }
}

export interface AdbConnectorOptions {
  /** Override discovery (tests point this at a fake adb script). */
  adbPath?: string;
  /** Force this port; wins over everything else. */
  port?: number;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Override the adb-server.json path (tests). */
  stateFile?: string;
  portRange?: [number, number];
  /** Injectable: can this port be bound locally? Default: real bind probe. */
  portFree?: (port: number) => Promise<boolean>;
  /** Injectable: LISTEN addresses on the port. Default: lsof (netstat on Windows). */
  listeners?: (port: number) => Promise<string[]>;
  /** Skip the "adopt transports from the legacy 5037 server" step (tests). */
  noSeed?: boolean;
}

/* ------------------------------------------------------------------ *
 * paths / discovery
 * ------------------------------------------------------------------ */

/** `$CROSSDIVE_HOME` or `~/.cache/crossdive` — one home for every crossdive artefact. */
export function crossdiveHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CROSSDIVE_HOME;
  if (override && override.trim()) return path.resolve(override.trim());
  return path.join(os.homedir(), ".cache", "crossdive");
}

export function adbServerStateFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(crossdiveHome(env), "adb-server.json");
}

export function candidateAdbPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  if (env.ADB_PATH) out.push(env.ADB_PATH);
  if (process.platform === "darwin") out.push(path.join(os.homedir(), "Library/Android/sdk/platform-tools/adb"));
  if (process.platform === "win32") {
    const local = env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData/Local");
    out.push(path.join(local, "Android", "Sdk", "platform-tools", "adb.exe"));
  }
  out.push(path.join(os.homedir(), "Android/Sdk/platform-tools/adb"));
  out.push("/usr/local/bin/adb", "/usr/bin/adb", "/opt/homebrew/bin/adb");
  return out;
}

/* ------------------------------------------------------------------ *
 * low level process helpers
 * ------------------------------------------------------------------ */

interface RawResult {
  ok: boolean;
  stdout: string;
  buf: Buffer;
  stderr: string;
  code: number | null;
}

function rawExec(file: string, argv: string[], timeoutMs: number): Promise<RawResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      argv,
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: "buffer" },
      (err, stdout, stderr) => {
        const out = Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0);
        const errBuf = Buffer.isBuffer(stderr) ? stderr : Buffer.alloc(0);
        const code = err && typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : err ? 1 : 0;
        const stderrText = errBuf.toString() || (err ? String(err.message) : "");
        resolve({ ok: !err, stdout: out.toString(), buf: out, stderr: stderrText, code });
      }
    );
  });
}

/** stdout/stderr/exit code, still argv-only. */
function rawExecText(file: string, argv: string[], timeoutMs: number): Promise<RawResult & { stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, argv, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = String(stdout ?? "");
      const errText = String(stderr ?? "") || (err ? String(err.message) : "");
      const code = err && typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
      resolve({ ok: !err, stdout: out, buf: Buffer.from(out), code, stderr: errText });
    });
  });
}

function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    const done = (ok: boolean) => {
      srv.removeAllListeners();
      srv.close(() => resolve(ok));
    };
    srv.once("error", () => resolve(false));
    srv.once("listening", () => done(true));
    try {
      srv.listen(port, "127.0.0.1");
    } catch {
      resolve(false);
    }
  });
}

function probeTcp(port: number, host = "127.0.0.1", timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    const finish = (ok: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

/* ------------------------------------------------------------------ *
 * listener inspection (`-a` detection)
 * ------------------------------------------------------------------ */

/** `127.0.0.1:5037` → false, `*:5037` / `0.0.0.0:5037` / `[::]:5037` → true. */
export function isWildcardListener(address: string): boolean {
  const addr = address.trim();
  if (!addr) return false;
  return (
    addr.startsWith("*:") ||
    addr.startsWith("0.0.0.0:") ||
    addr.startsWith("[::]:") ||
    addr.startsWith(":::")
  );
}

/** Pull `addr:port` out of an `lsof -nP -iTCP:<port> -sTCP:LISTEN` output. */
export function parseLsofListeners(stdout: string, port: number): string[] {
  const out: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim() || /^COMMAND\s/.test(line)) continue;
    if (!/\(LISTEN\)/.test(line)) continue;
    const m = /(\S+):(\d+)\s+\(LISTEN\)/.exec(line);
    if (m && Number(m[2]) === port) out.push(`${m[1]}:${m[2]}`);
  }
  return out;
}

/** Pull `addr:port` out of `netstat -ano | findstr :<port>` output (Windows). */
export function parseNetstatListeners(stdout: string, port: number): string[] {
  const out: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!/LISTEN/i.test(line)) continue;
    const cols = line.trim().split(/\s+/);
    const local = cols.length >= 2 && /^TCP/i.test(cols[0]) ? cols[1] : cols.find((c) => c.includes(`:${port}`));
    if (!local) continue;
    const m = /^(.+):(\d+)$/.exec(local);
    if (m && Number(m[2]) === port) out.push(`${m[1]}:${m[2]}`);
  }
  return out;
}

async function systemListeners(port: number): Promise<string[]> {
  try {
    if (process.platform === "win32") {
      const res = await rawExecText("netstat", ["-ano"], 5_000);
      return parseNetstatListeners(res.stdout, port);
    }
    const res = await rawExecText("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], 5_000);
    return parseLsofListeners(res.stdout, port);
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ *
 * connector
 * ------------------------------------------------------------------ */

export class AdbConnector {
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly stateFile: string;
  private readonly forcedPort?: number;
  private readonly adbPathOverride?: string;
  private readonly portRange: [number, number];
  private readonly portFreeProbe: (port: number) => Promise<boolean>;
  private readonly listenerProbe: (port: number) => Promise<string[]>;
  private readonly noSeed: boolean;

  private adbPath?: string;
  private info?: AdbServerInfo;
  private pending?: Promise<AdbServerInfo>;
  /** Serialises every public adb call: no two `exec()` argv can interleave. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(opts: AdbConnectorOptions = {}) {
    this.env = opts.env ?? process.env;
    this.timeoutMs = opts.timeoutMs ?? ADB_TIMEOUT_MS;
    this.stateFile = opts.stateFile ?? adbServerStateFile(this.env);
    this.forcedPort = opts.port;
    this.adbPathOverride = opts.adbPath;
    this.portRange = opts.portRange ?? [ADB_PORT_MIN, ADB_PORT_MAX];
    this.portFreeProbe = opts.portFree ?? canBind;
    this.listenerProbe = opts.listeners ?? systemListeners;
    this.noSeed = opts.noSeed ?? false;
  }

  /* ---------------- adb binary ---------------- */

  async resolveAdbPath(): Promise<string> {
    if (this.adbPath) return this.adbPath;
    if (this.adbPathOverride) {
      this.adbPath = this.adbPathOverride;
      return this.adbPath;
    }
    for (const candidate of candidateAdbPaths(this.env)) {
      if (candidate && existsSync(candidate)) {
        this.adbPath = candidate;
        return candidate;
      }
    }
    const which = process.platform === "win32" ? "where" : "which";
    const res = await rawExecText(which, ["adb"], 3_000).catch(() => undefined);
    const first = res?.ok ? res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) : undefined;
    if (first && existsSync(first)) {
      this.adbPath = first;
      return first;
    }
    throw new AdbNotFoundError(candidateAdbPaths(this.env));
  }

  /** The resolved path without throwing / without side effects. */
  adbPathOrUndefined(): string | undefined {
    return this.adbPath ?? this.adbPathOverride;
  }

  /* ---------------- server lifecycle ---------------- */

  async ensureServer(): Promise<AdbServerInfo> {
    if (this.info) return this.info;
    if (!this.pending) {
      this.pending = this.bootstrap().catch((err) => {
        this.pending = undefined;
        throw err;
      });
    }
    return this.pending;
  }

  private async bootstrap(): Promise<AdbServerInfo> {
    const adbPath = await this.resolveAdbPath();
    const notes: string[] = [];

    const envPort = this.env.ANDROID_ADB_SERVER_PORT?.trim();
    const cached = this.readStateFile();
    let port: number;
    let source: AdbServerSource;

    if (this.forcedPort && this.forcedPort > 0) {
      port = this.forcedPort;
      source = "explicit";
    } else if (envPort && /^\d+$/.test(envPort) && Number(envPort) > 0) {
      port = Number(envPort);
      source = "env";
    } else if (cached && (await this.reusable(adbPath, cached.port))) {
      port = cached.port;
      source = "cache";
    } else {
      if (cached) notes.push(`cached adb port ${cached.port} is gone — picked a new one`);
      port = await this.pickFreePort();
      source = "fresh";
    }

    const started = await this.startServer(adbPath, port);
    if (!started.ok) {
      // A pinned port can be taken by something else; only the fresh path may move.
      if (source === "fresh") {
        const retry = await this.pickFreePort(port);
        port = retry;
        const second = await this.startServer(adbPath, port);
        if (!second.ok) {
          throw new Error(`adb -P ${port} start-server failed: ${second.stderr.slice(0, 200) || "no output"}`);
        }
      } else {
        throw new Error(`adb -P ${port} start-server failed: ${started.stderr.slice(0, 200) || "no output"}`);
      }
    }

    const relink = await this.enforceLoopback(adbPath, port);
    if (relink) notes.push(relink);

    if (!this.noSeed && port !== 5037) {
      const seeded = await this.adoptLegacyTransports(adbPath, port).catch(() => 0);
      if (seeded > 0) notes.push(`adopted ${seeded} transport(s) from the 127.0.0.1:5037 server`);
    }

    const info: AdbServerInfo = {
      port,
      adbPath,
      createdAt: new Date().toISOString(),
      source,
      ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
    };
    this.info = info;
    this.writeStateFile(info);
    return info;
  }

  private async reusable(adbPath: string, port: number): Promise<boolean> {
    if (!(port > 0 && port < 65536)) return false;
    const listening = await probeTcp(port);
    if (!listening) {
      // Nothing there (reboot, kill): the port is still ours to re-open.
      return await this.portFreeProbe(port);
    }
    const res = await this.rawAdb(adbPath, port, ["version"], PROBE_TIMEOUT_MS);
    return res.ok && /Android Debug Bridge/i.test(res.stdout);
  }

  private async pickFreePort(avoid?: number): Promise<number> {
    const [min, max] = this.portRange;
    const span = max - min + 1;
    const offset = Math.floor(Math.random() * span);
    for (let i = 0; i < span; i++) {
      const port = min + ((offset + i) % span);
      if (avoid !== undefined && port === avoid) continue;
      if (await this.portFreeProbe(port)) return port;
    }
    throw new Error(`no free adb port in ${min}..${max}`);
  }

  private async startServer(adbPath: string, port: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return this.rawAdb(adbPath, port, ["start-server"], this.timeoutMs);
  }

  /**
   * A server bound to `*` / `0.0.0.0` is the =="adb -a"== case: every host on the LAN
   * can drive the phone. Kill it and start again; loopback bind is the default for a
   * plain `start-server`, so one retry is enough.
   */
  private async enforceLoopback(adbPath: string, port: number): Promise<string | undefined> {
    const before = await this.listenerProbe(port);
    const unsafe = before.filter(isWildcardListener);
    if (unsafe.length === 0) return undefined;
    await this.rawAdb(adbPath, port, ["kill-server"], this.timeoutMs);
    await this.startServer(adbPath, port);
    const after = await this.listenerProbe(port);
    if (after.filter(isWildcardListener).length === 0) {
      return `relink: adb server was listening on ${unsafe.join(", ")} — killed and restarted on 127.0.0.1:${port}`;
    }
    return `relink: adb server still listens on ${after.join(", ")} after restart — set ANDROID_ADB_SERVER_PORT and check adb -a in your startup script`;
  }

  /**
   * A brand-new server does not know about `adb connect` transports that the user's
   * old server held. Read them (read only!) from a loopback-bound 5037 and re-issue
   * `connect` so the private port sees the same phones.
   */
  private async adoptLegacyTransports(adbPath: string, port: number): Promise<number> {
    if (!(await probeTcp(5037))) return 0;
    const legacyListeners = await this.listenerProbe(5037);
    if (legacyListeners.some(isWildcardListener)) return 0;
    const res = await this.rawAdb(adbPath, 5037, ["devices"], PROBE_TIMEOUT_MS);
    if (!res.ok) return 0;
    let adopted = 0;
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = /^(\S+:\d+)\s+(\S+)/.exec(line.trim());
      if (!m) continue;
      const target = m[1];
      const conn = await this.rawAdb(adbPath, port, ["connect", target], 5_000);
      if (conn.ok && /connected to/i.test(conn.stdout)) adopted += 1;
    }
    return adopted;
  }

  private async rawAdb(
    adbPath: string,
    port: number,
    args: string[],
    timeoutMs: number
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    const res = await rawExecText(adbPath, ["-P", String(port), ...args], timeoutMs);
    return { ok: res.ok, stdout: res.stdout, stderr: res.stderr };
  }

  /* ---------------- state file ---------------- */

  private readStateFile(): { port: number; adbPath?: string; createdAt?: string } | undefined {
    try {
      const raw = readFileSync(this.stateFile, "utf8").trim();
      if (!raw) return undefined;
      const parsed = JSON.parse(raw) as { port?: unknown; adbPath?: unknown; createdAt?: unknown };
      const port = Number(parsed.port);
      if (!Number.isInteger(port) || port <= 0) return undefined;
      return {
        port,
        adbPath: typeof parsed.adbPath === "string" ? parsed.adbPath : undefined,
        createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : undefined,
      };
    } catch {
      return undefined;
    }
  }

  private writeStateFile(info: AdbServerInfo): void {
    try {
      const dir = path.dirname(this.stateFile);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(this.stateFile, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
      chmodSync(this.stateFile, 0o600);
    } catch {
      // A read-only home must not stop the driver from working.
    }
  }

  /* ---------------- public exec ---------------- */

  /** Serialise: the whole adb call (argv + output) is atomic per connector. */
  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async argvFor(args: string[], serial?: string): Promise<{ argv: string[]; adbPath: string }> {
    const info = await this.ensureServer();
    const argv = ["-P", String(info.port)];
    if (serial) argv.push("-s", serial);
    argv.push(...args);
    return { argv, adbPath: info.adbPath };
  }

  async exec(args: string[], opts: AdbExecOptions = {}): Promise<AdbExecResult> {
    const { argv, adbPath } = await this.argvFor(args, opts.serial);
    return this.serialized(async () => {
      const res = await rawExecText(adbPath, argv, opts.timeoutMs ?? this.timeoutMs);
      return { ok: res.ok, stdout: res.stdout, stderr: res.stderr, code: res.code };
    });
  }

  async execBuffer(args: string[], opts: AdbExecOptions = {}): Promise<AdbExecBufferResult> {
    const { argv, adbPath } = await this.argvFor(args, opts.serial);
    return this.serialized(async () => {
      const res = await rawExec(adbPath, argv, opts.timeoutMs ?? this.timeoutMs);
      return {
        ok: res.ok,
        buf: res.buf,
        stderr: res.stderr || (res.ok ? "" : `adb exited ${res.code ?? "?"}`),
        code: res.code,
      };
    });
  }

  /** Explicit teardown — never called from `dispose()`: the server is shared. */
  async killServer(): Promise<void> {
    if (!this.info) return;
    await this.rawAdb(this.info.adbPath, this.info.port, ["kill-server"], this.timeoutMs).catch(() => undefined);
    this.info = undefined;
    this.pending = undefined;
  }

  /** Snapshot for doctor / phone-net (never starts anything). */
  current(): AdbServerInfo | undefined {
    return this.info;
  }
}

/* ------------------------------------------------------------------ *
 * process-wide singleton
 * ------------------------------------------------------------------ */

let singleton: AdbConnector | undefined;

export function getAdbConnector(opts?: AdbConnectorOptions): AdbConnector {
  if (!singleton) singleton = new AdbConnector(opts);
  return singleton;
}

/** Test hook: drop the singleton (also lets a test pick up a new CROSSDIVE_HOME). */
export function resetAdbConnector(): void {
  singleton = undefined;
}

/** Sync view for doctor / phone-net: in-memory first, then adb-server.json. */
export function adbServerInfo(env: NodeJS.ProcessEnv = process.env): AdbServerInfo | undefined {
  const current = singleton?.current();
  if (current) return current;
  try {
    const file = adbServerStateFile(env);
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<AdbServerInfo>;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port <= 0) return undefined;
    return {
      port,
      adbPath: String(parsed.adbPath ?? ""),
      createdAt: String(parsed.createdAt ?? ""),
      source: (parsed.source as AdbServerSource | undefined) ?? "cache",
      ...(parsed.note ? { note: String(parsed.note) } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Async view that also probes whether that server is actually alive right now. */
export async function adbServerState(
  env: NodeJS.ProcessEnv = process.env
): Promise<(AdbServerInfo & { alive: boolean }) | undefined> {
  const info = adbServerInfo(env);
  if (!info) return undefined;
  return { ...info, alive: await probeTcp(info.port) };
}
