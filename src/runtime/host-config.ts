/**
 * Host config writers — MCP registration + launcher shim.
 *
 * Design rules (borrowed from a sibling project's host-config injector, see
 * `internal/research/familiar-patterns.md` §7 #8):
 *   - backup before every write: `<file>.crossdive.bak-<ISO>`;
 *   - never touch a file we cannot parse — invalid JSON ⇒ `skipped`, no write;
 *   - add / replace exactly one key (`mcpServers.crossdive`, `[mcp_servers.crossdive]`),
 *     every other key keeps its shape;
 *   - stamped marker `_crossdive` (JSON) / `# _crossdive_*` (TOML) so uninstall
 *     removes only what we wrote;
 *   - second run is byte-identical (`unchanged`, zero writes).
 *
 * Frozen export signature: `installMcpConfigs(home, { dryRun?, hosts? })`
 * (its shape was frozen so cli.ts could import it while this file was a stub).
 */

import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CROSSDIVE_VERSION } from "../contracts.js";

/* ------------------------------------------------------------------ *
 * Types (McpWriteRow is frozen)
 * ------------------------------------------------------------------ */

export interface McpWriteRow {
  host: string;
  path: string;
  status: "written" | "updated" | "unchanged" | "skipped" | "error";
  detail?: string;
}

export interface McpInstallOptions {
  /** Report what would happen; touch nothing. */
  dryRun?: boolean;
  /** Host keys to operate on; omitted = every host that resolves to a path. */
  hosts?: string[];
  /** Restrict profile-scoped writes to successfully installed Skill roots. */
  profileRoots?: string[];
  /** Override the stamped version (tests). */
  version?: string;
  /** Override the stamped timestamp (tests keep runs reproducible). */
  now?: Date | string;
  /** Override platform detection (Claude Desktop path). */
  platform?: NodeJS.Platform;
}

// Resolve relative to this package, never the caller's cwd or PATH.
const moduleFile = fileURLToPath(import.meta.url);
const cliFile = path.resolve(path.dirname(moduleFile), moduleFile.endsWith(".ts") ? "../../dist/src/cli.js" : "../cli.js");
export const MCP_SERVER_ENTRY = {
  command: process.execPath,
  args: [cliFile, "mcp"],
} as const;

const RUNTIME_MARKER = ".crossdive-managed-runtime";
const runtimeBase = (home: string) => path.join(home, ".local", "share", "crossdive", "runtimes");

/** npx can evict the entire install. Keep its already-resolved dependency tree offline. */
function installedCli(home: string, dryRun = false): string {
  if (!existsSync(cliFile)) throw new Error(`找不到 ${cliFile}，请先构建或重新安装 CrossDive`);
  const modules = path.resolve(path.dirname(cliFile), "../../..");
  if (!/[/\\]_npx[/\\][^/\\]+[/\\]node_modules$/i.test(modules)) return cliFile;
  const dest = path.join(runtimeBase(home), CROSSDIVE_VERSION);
  const cli = path.join(dest, "node_modules", path.relative(modules, cliFile));
  if (existsSync(dest)) {
    if (safeRead(path.join(dest, RUNTIME_MARKER)) === CROSSDIVE_VERSION && existsSync(cli)) return cli;
    throw new Error(`已有目录不属于 CrossDive 或安装不完整，未覆盖 ${dest}`);
  }
  if (dryRun) return cli;
  mkdirSync(runtimeBase(home), { recursive: true });
  const staging = mkdtempSync(path.join(runtimeBase(home), ".init-"));
  try {
    cpSync(modules, path.join(staging, "node_modules"), {
      recursive: true,
      filter: (source) => path.basename(source) !== ".bin",
    });
    writeFileSync(path.join(staging, RUNTIME_MARKER), CROSSDIVE_VERSION);
    renameSync(staging, dest);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return cli;
}

/** Marker key inside the JSON entry, so uninstall can prove it wrote it. */
export const MCP_MARKER_KEY = "_crossdive";

interface Candidate {
  /** Absolute or relative to HOME. */
  rel: string;
  /** May we create the file when it is absent? (needs the parent dir to exist) */
  create?: boolean;
  /** Extra path (relative to HOME) that must exist before we create the file. */
  requires?: string;
}

interface McpHostSpec {
  /** Stable key, aligned with `HOSTS` in commands/init.ts where possible. */
  key: string;
  name: string;
  format: "json" | "toml";
  candidates: Candidate[];
  /** Shown when nothing resolved: what the user has to write by hand. */
  manual: string;
}

/** Manual JSON snippet quoted in `skipped` details. */
const JSON_SNIPPET = `"mcpServers":{"crossdive":${JSON.stringify(MCP_SERVER_ENTRY)}}`;

// Both the Skill and the optional MCP registration belong to the same profile.
const PROFILE_RULES: Record<string, { env: string[]; roots: string[] }> = {
  claude: { env: ["CLAUDE_CONFIG_DIR"], roots: [".claude"] },
  codex: { env: ["CODEX_HOME"], roots: [".codex"] },
  workbuddy: { env: ["WORKBUDDY_CONFIG_DIR", "CODEBUDDY_CONFIG_DIR"], roots: [".workbuddy-ai", ".workbuddy"] },
};

export interface HostProfile {
  root: string;
  configured: boolean;
}

export interface HostProfileResolution {
  profiles: HostProfile[];
  /** An env override was ignored because it points outside an isolated HOME. */
  ignoredExternal?: { variable: string };
  /** `CROSSDIVE_HOME` was explicitly set (isolation was requested through the env). */
  explicitIsolation: boolean;
}

/**
 * The one resolver behind both the Skill roots (`commands/init.ts`) and the MCP
 * roots (`mcpHostsFor`). `ignoredExternal` is metadata for callers that must
 * reject an explicit target instead of silently installing elsewhere; default
 * callers keep the isolation behaviour unchanged.
 */
export function resolveHostProfiles(
  home: string,
  key: string,
  env: NodeJS.ProcessEnv = process.env
): HostProfileResolution {
  const rule = PROFILE_RULES[key];
  const explicitIsolation = Boolean(env.CROSSDIVE_HOME?.trim());
  if (!rule) return { profiles: [], explicitIsolation };
  const variable = rule.env.find((name) => Boolean(env[name]?.trim()));
  const value = variable ? env[variable]!.trim() : "";
  const isolated = explicitIsolation || path.resolve(home) !== path.resolve(os.homedir());
  if (value) {
    const root = path.resolve(home, value.replace(/^~[\\/]/, ""));
    const relative = path.relative(home, root);
    const insideHome = !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
    // A sandbox HOME must never borrow the launching host's real profile.
    if (!isolated || insideHome) return { profiles: [{ root, configured: true }], explicitIsolation };
    return {
      profiles: rule.roots.map((dir) => ({ root: path.resolve(home, dir), configured: false })),
      ignoredExternal: { variable: variable! },
      explicitIsolation,
    };
  }
  return {
    profiles: rule.roots.map((dir) => ({ root: path.resolve(home, dir), configured: false })),
    explicitIsolation,
  };
}

export function hostProfiles(home: string, key: string, env: NodeJS.ProcessEnv = process.env): HostProfile[] {
  return resolveHostProfiles(home, key, env).profiles;
}

export function workBuddyRoots(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return hostProfiles(home, "workbuddy", env).map(({ root }) => root);
}

export function profileName(key: string, name: string, root: string): string {
  return key === "workbuddy" && path.basename(root).toLowerCase() === ".workbuddy-ai" ? "WorkBuddy AI" : name;
}

export const MCP_HOSTS: McpHostSpec[] = [
  {
    key: "claude",
    name: "Claude Code",
    format: "json",
    candidates: [{ rel: ".claude.json", create: true, requires: ".claude" }],
    manual: `在 ~/.claude.json 顶层加 ${JSON_SNIPPET}`,
  },
  {
    key: "cursor",
    name: "Cursor",
    format: "json",
    candidates: [{ rel: ".cursor/mcp.json", create: true }],
    manual: `在 ~/.cursor/mcp.json 加 ${JSON_SNIPPET}`,
  },
  {
    key: "codex",
    name: "Codex",
    format: "toml",
    candidates: [{ rel: ".codex/config.toml", create: true }],
    manual: `在 ~/.codex/config.toml 加 [mcp_servers.crossdive]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify(MCP_SERVER_ENTRY.args)}`,
  },
  {
    key: "claude-desktop",
    name: "Claude Desktop",
    format: "json",
    candidates: [
      {
        rel: "Library/Application Support/Claude/claude_desktop_config.json",
        create: true,
      },
      {
        rel: "AppData/Roaming/Claude/claude_desktop_config.json",
        create: true,
      },
      { rel: ".config/Claude/claude_desktop_config.json", create: true },
    ],
    manual: `在 claude_desktop_config.json 里加 ${JSON_SNIPPET}，然后完全退出并重开 Claude Desktop`,
  },
  {
    key: "workbuddy",
    name: "WorkBuddy",
    format: "json",
    candidates: [
      { rel: ".workbuddy/mcp.json", create: true },
    ],
    manual: `在 ~/.workbuddy/mcp.json 加 ${JSON_SNIPPET}`,
  },
  {
    key: "qoder",
    name: "Qoder",
    format: "json",
    candidates: [
      { rel: ".qoder/mcp.json", create: true },
      { rel: ".qoder/settings.json" },
    ],
    manual: `在 ~/.qoder/mcp.json 加 ${JSON_SNIPPET}`,
  },
  {
    key: "gemini",
    name: "Gemini",
    format: "json",
    candidates: [
      { rel: ".gemini/mcp.json", create: true },
      { rel: ".gemini/settings.json" },
    ],
    manual: `在 ~/.gemini/settings.json 或 ~/.gemini/mcp.json 加 ${JSON_SNIPPET}`,
  },
];

function mcpHostsFor(home: string, scope?: Set<string>, allowedRoots?: string[]): McpHostSpec[] {
  return MCP_HOSTS.flatMap((spec) => {
    if (scope && !scope.has(spec.key)) return [];
    const profiles = hostProfiles(home, spec.key);
    if (!profiles.length) return [spec];
    return profiles.filter(({ root }) => allowedRoots ? allowedRoots.includes(root) : existsSync(root) ||
      (spec.key === "claude" && existsSync(path.join(home, ".claude.json"))))
      .map(({ root, configured }) => {
        if (spec.key === "claude" && !configured) return spec;
        const candidates = spec.candidates.map((candidate) => ({
          rel: path.join(root, path.basename(candidate.rel)), create: candidate.create,
        }));
        return { ...spec, name: profileName(spec.key, spec.name, root), candidates,
          manual: `在 ${candidates[0].rel} 加 ${JSON_SNIPPET}` };
      });
  });
}

export const MCP_HOST_KEYS = MCP_HOSTS.map((h) => h.key);

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function isoStamp(now: Date | string | undefined): string {
  const d = now === undefined ? new Date() : now instanceof Date ? now : new Date(now);
  return d.toISOString();
}

function safeRead(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Order-insensitive deep equality (key order must not force a rewrite). */
function sameShape(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => sameShape(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameShape(a[k], b[k]));
  }
  return false;
}

/** `<file>.crossdive.bak-<ISO>`; never clobbers an earlier backup. */
export function backupFile(file: string, now?: Date | string): string {
  const base = `${file}.crossdive.bak-${isoStamp(now).replace(/[:.]/g, "-")}`;
  let target = base;
  for (let i = 2; existsSync(target); i++) target = `${base}-${i}`;
  copyFileSync(file, target);
  return target;
}

/** tmp + rename, preserving the original mode (like os.replace). */
function writeAtomic(file: string, data: string): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  let mode: number | undefined;
  try {
    mode = statSync(file).mode & 0o777;
  } catch {
    mode = undefined;
  }
  const tmp = path.join(dir, `.${path.basename(file)}.crossdive.tmp`);
  writeFileSync(tmp, data, { encoding: "utf8", mode: mode ?? 0o644 });
  renameSync(tmp, file);
  if (mode !== undefined) chmodSync(file, mode);
}

/* ------------------------------------------------------------------ *
 * Path resolution (detection)
 * ------------------------------------------------------------------ */

export interface ResolvedHost {
  spec: McpHostSpec;
  file: string;
  /** true when the file already exists (we then merge instead of create). */
  existed: boolean;
}

/**
 * Resolve one host to a concrete config file.
 * Existing file wins; otherwise the first creatable candidate whose parent
 * directory (and optional `requires`) exists; otherwise `undefined`.
 */
export function resolveMcpHost(home: string, spec: McpHostSpec): ResolvedHost | undefined {
  for (const cand of spec.candidates) {
    const abs = path.resolve(home, cand.rel);
    if (existsSync(abs)) return { spec, file: abs, existed: true };
  }
  for (const cand of spec.candidates) {
    if (!cand.create) continue;
    const abs = path.resolve(home, cand.rel);
    const parentOk = existsSync(path.dirname(abs));
    const requiresOk = !cand.requires || existsSync(path.join(home, cand.requires));
    if (parentOk && requiresOk) return { spec, file: abs, existed: false };
  }
  return undefined;
}

/* ------------------------------------------------------------------ *
 * JSON writer
 * ------------------------------------------------------------------ */

interface JsonWriteOutcome {
  status: McpWriteRow["status"];
  detail?: string;
  text?: string;
}

function buildEntry(version: string, installedAt: string, cli: string): Record<string, unknown> {
  return {
    command: MCP_SERVER_ENTRY.command,
    args: [cli, "mcp"],
    [MCP_MARKER_KEY]: { version, installedAt },
  };
}

function existingMarker(entry: unknown): { version?: string; installedAt?: string } {
  if (!isPlainObject(entry)) return {};
  const marker = entry[MCP_MARKER_KEY];
  if (!isPlainObject(marker)) return {};
  return {
    version: typeof marker.version === "string" ? marker.version : undefined,
    installedAt: typeof marker.installedAt === "string" ? marker.installedAt : undefined,
  };
}

/** Merge `mcpServers.crossdive` into a JSON config body. Pure: no I/O. */
export function mergeJsonText(
  raw: string | undefined,
  version: string,
  now: Date | string | undefined,
  cli = cliFile
): JsonWriteOutcome {
  let parsed: Record<string, unknown> = {};
  if (raw !== undefined && raw.trim() !== "") {
    try {
      const value = JSON.parse(raw) as unknown;
      if (!isPlainObject(value)) {
        return { status: "skipped", detail: "顶层不是 JSON 对象，原文件未改动" };
      }
      parsed = value;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return { status: "skipped", detail: `不是合法 JSON（${why}），原文件未改动；修好后重跑` };
    }
  }

  if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
    return { status: "skipped", detail: "mcpServers 不是对象，已保留原配置" };
  }
  const servers = isPlainObject(parsed.mcpServers) ? parsed.mcpServers : {};
  const current = servers.crossdive;
  const marker = existingMarker(current);
  if (current !== undefined && (!marker.version || !marker.installedAt)) {
    return { status: "skipped", detail: "已保留用户配置的 crossdive MCP 条目" };
  }
  const installedAt = marker.installedAt ?? isoStamp(now);
  const desired = buildEntry(version, installedAt, cli);

  if (current !== undefined && sameShape(current, desired)) {
    return { status: "unchanged", detail: marker.installedAt ? undefined : "条目已就绪" };
  }

  servers.crossdive = desired;
  parsed.mcpServers = servers;
  return {
    status: current === undefined ? (raw === undefined ? "written" : "updated") : "updated",
    text: JSON.stringify(parsed, null, 2) + "\n",
    detail: current === undefined ? undefined : "已替换旧的 crossdive 条目",
  };
}

/* ------------------------------------------------------------------ *
 * TOML writer (Codex `~/.codex/config.toml`)
 * ------------------------------------------------------------------ */

const CODEX_HEADER = /^\s*\[mcp_servers\.(?:crossdive|"crossdive")\]\s*(?:#.*)?$/;
const CODEX_SUBHEADER = /^\s*\[mcp_servers\.(?:crossdive|"crossdive")(?:\.[^\]]+)\]\s*(?:#.*)?$/;
const ANY_HEADER = /^\s*\[/;

/** Rendering of our section; `installedAt` is reused so reruns stay byte-equal. */
export function codexSection(version: string, installedAt: string, cli = cliFile): string[] {
  return [
    "# crossdive — managed by `crossdive init` (remove with `crossdive uninstall`)",
    "[mcp_servers.crossdive]",
    `command = ${JSON.stringify(MCP_SERVER_ENTRY.command)}`,
    `args = [${JSON.stringify(cli)}, "mcp"]`,
    `# _crossdive_version = "${version}"`,
    `# _crossdive_installedAt = "${installedAt}"`,
  ];
}

/** Append-only merge of `[mcp_servers.crossdive]`; reruns are byte-identical. */
export function mergeTomlText(
  raw: string | undefined,
  version: string,
  now: Date | string | undefined,
  cli = cliFile
): JsonWriteOutcome {
  const lines = (raw ?? "").split("\n");
  // split("\n") leaves a trailing "" for files ending in \n — keep it so we can re-join.
  let header = -1;
  for (let i = 0; i < lines.length; i++) {
    if (CODEX_HEADER.test(lines[i])) {
      header = i;
      break;
    }
  }

  let installedAt = isoStamp(now);
  let start = header;
  let end = header >= 0 ? header + 1 : -1;
  if (header >= 0) {
    // Pull our own managed comment lines into the replaced region, otherwise a
    // rewrite would stack a second header comment on top of the old one.
    while (start > 0 && lines[start - 1].trim().startsWith("# crossdive")) start--;
    while (end < lines.length) {
      const line = lines[end];
      if (ANY_HEADER.test(line)) {
        if (CODEX_SUBHEADER.test(line)) {
          end++;
          continue;
        }
        break;
      }
      end++;
    }
    // remember our previous timestamp so the rewritten section is identical
    for (let i = start; i < end; i++) {
      const m = /^#\s*_crossdive_installedAt\s*=\s*"([^"]*)"/.exec(lines[i]);
      if (m) {
        installedAt = m[1];
        break;
      }
    }
  }

  const section = codexSection(version, installedAt, cli);
  if (start >= 0) {
    // Trim blank lines we own at the tail of the old block.
    let trimmedEnd = end;
    while (trimmedEnd > start + 1 && lines[trimmedEnd - 1].trim() === "") trimmedEnd--;
    const oldBlock = lines.slice(start, trimmedEnd).join("\n");
    if (!/^# _crossdive_version = /m.test(oldBlock) || !/^# _crossdive_installedAt = /m.test(oldBlock)) {
      return { status: "skipped", detail: "已保留用户配置的 crossdive MCP 段" };
    }
    if (oldBlock === section.join("\n")) {
      return { status: "unchanged" };
    }
    const next = [...lines.slice(0, start), ...section, ...lines.slice(trimmedEnd)];
    return { status: "updated", text: next.join("\n"), detail: "已替换旧的 [mcp_servers.crossdive] 段" };
  }

  // Append: keep existing content verbatim, add one blank line separator.
  return { status: raw === undefined ? "written" : "updated", text: appendSection(raw, section) };
}

/** Keep existing content verbatim, add one blank line separator. */
function appendSection(raw: string | undefined, section: string[]): string {
  const body = (raw ?? "").replace(/\s*$/, "");
  return (body === "" ? "" : body + "\n\n") + section.join("\n") + "\n";
}

/* ------------------------------------------------------------------ *
 * installMcpConfigs — frozen entry point
 * ------------------------------------------------------------------ */

export function installMcpConfigs(home: string, opts: McpInstallOptions = {}): McpWriteRow[] {
  const version = opts.version ?? CROSSDIVE_VERSION;
  const scope = opts.hosts && new Set(opts.hosts);

  const rows: McpWriteRow[] = [];
  for (const spec of mcpHostsFor(home, scope, opts.profileRoots)) {
    const resolved = resolveMcpHost(home, spec);
    if (!resolved) {
      rows.push({
        host: spec.name,
        path: path.resolve(home, spec.candidates[0].rel),
        status: "skipped",
        detail: `未检测到配置文件；${spec.manual}`,
      });
      continue;
    }
    const { file, existed } = resolved;
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
      rows.push({ host: spec.name, path: file, status: "skipped", detail: "保留已有 MCP 配置符号链接" });
      continue;
    }
    const raw = existed ? safeRead(file) : undefined;
    if (existed && raw === undefined) {
      rows.push({ host: spec.name, path: file, status: "error", detail: "读取失败" });
      continue;
    }

    try {
      const cli = installedCli(home, opts.dryRun);
      const outcome =
        spec.format === "toml"
          ? mergeTomlText(raw, version, opts.now, cli)
          : mergeJsonText(raw, version, opts.now, cli);

      if (outcome.status === "skipped") {
        rows.push({ host: spec.name, path: file, status: "skipped", detail: outcome.detail });
        continue;
      }
      if (outcome.status === "unchanged") {
        rows.push({ host: spec.name, path: file, status: "unchanged", detail: outcome.detail });
        continue;
      }

      // Build the exact bytes to write.
      const text = outcome.text;
      if (text === undefined) {
        rows.push({ host: spec.name, path: file, status: "error", detail: "内部错误：无写入内容" });
        continue;
      }
      if (raw === text) {
        rows.push({ host: spec.name, path: file, status: "unchanged" });
        continue;
      }
      if (opts.dryRun) {
        rows.push({ host: spec.name, path: file, status: outcome.status, detail: "dry-run，未写入" });
        continue;
      }
      let backup: string | undefined;
      if (existed) backup = backupFile(file, opts.now);
      writeAtomic(file, text);
      rows.push({
        host: spec.name,
        path: file,
        status: outcome.status,
        detail: [outcome.detail, backup ? `备份 ${path.basename(backup)}` : undefined]
          .filter(Boolean)
          .join("；") || undefined,
      });
    } catch (err) {
      rows.push({
        host: spec.name,
        path: file,
        status: "error",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return rows;
}

/* ------------------------------------------------------------------ *
 * uninstall support — remove only what we wrote
 * ------------------------------------------------------------------ */

export interface McpRemoveRow {
  host: string;
  path: string;
  /** `removed` = entry gone; `deleted` = file became empty so we deleted it. */
  status: "removed" | "deleted" | "not-found" | "skipped" | "error";
  detail?: string;
}

export interface McpRemoveOptions {
  dryRun?: boolean;
  hosts?: string[];
  now?: Date | string;
}

/** Remove `mcpServers.crossdive` (or the TOML section); keep every other key. */
export function removeMcpConfigs(home: string, opts: McpRemoveOptions = {}): McpRemoveRow[] {
  const scope = opts.hosts && new Set(opts.hosts);
  const rows: McpRemoveRow[] = [];

  for (const spec of mcpHostsFor(home, scope)) {
    const resolved = resolveMcpHost(home, spec);
    if (!resolved) {
      rows.push({
        host: spec.name,
        path: path.resolve(home, spec.candidates[0].rel),
        status: "not-found",
        detail: "未检测到配置文件",
      });
      continue;
    }
    const { file, existed } = resolved;
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
      rows.push({ host: spec.name, path: file, status: "skipped", detail: "保留已有 MCP 配置符号链接" });
      continue;
    }
    const raw = existed ? safeRead(file) : undefined;
    if (!existed || raw === undefined) {
      rows.push({ host: spec.name, path: file, status: existed ? "error" : "not-found", detail: existed ? "配置文件无法读取" : "配置文件不存在" });
      continue;
    }

    try {
      const plan = spec.format === "toml" ? planTomlRemoval(raw) : planJsonRemoval(raw);
      if (plan.status !== "write") {
        rows.push({ host: spec.name, path: file, status: plan.status, detail: plan.detail });
        continue;
      }
      if (plan.deleteFile) {
        if (!opts.dryRun) unlinkSync(file);
        rows.push({
          host: spec.name,
          path: file,
          status: opts.dryRun ? "removed" : "deleted",
          detail: opts.dryRun ? "文件将因此变空并删除" : "文件因此变空，已一并删除",
        });
        continue;
      }
      if (!opts.dryRun) {
        backupFile(file, opts.now);
        writeAtomic(file, plan.text!);
      }
      rows.push({
        host: spec.name,
        path: file,
        status: "removed",
        detail: opts.dryRun ? "dry-run，未改动" : undefined,
      });
    } catch (err) {
      rows.push({
        host: spec.name,
        path: file,
        status: "error",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return rows;
}

interface RemovalPlan {
  status: "write" | "not-found" | "skipped";
  text?: string;
  deleteFile?: boolean;
  detail?: string;
}

function planJsonRemoval(raw: string): RemovalPlan {
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!isPlainObject(value)) return { status: "skipped", detail: "顶层不是 JSON 对象，未改动" };
    parsed = value;
  } catch {
    return { status: "skipped", detail: "不是合法 JSON，未改动" };
  }
  const servers = parsed.mcpServers;
  if (!isPlainObject(servers) || servers.crossdive === undefined) {
    return { status: "not-found", detail: "没有 crossdive 条目" };
  }
  const marker = existingMarker(servers.crossdive);
  if (!marker.version || !marker.installedAt) return { status: "skipped", detail: "已保留用户配置的 crossdive MCP 条目" };
  delete servers.crossdive;
  if (Object.keys(servers).length === 0) delete parsed.mcpServers;
  if (Object.keys(parsed).length === 0) return { status: "write", deleteFile: true };
  return { status: "write", text: JSON.stringify(parsed, null, 2) + "\n" };
}

function planTomlRemoval(raw: string): RemovalPlan {
  const lines = raw.split("\n");
  const start = lines.findIndex((l) => CODEX_HEADER.test(l));
  if (start < 0) return { status: "not-found", detail: "没有 [mcp_servers.crossdive] 段" };
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (ANY_HEADER.test(line)) {
      if (CODEX_SUBHEADER.test(line)) {
        end++;
        continue;
      }
      break;
    }
    end++;
  }
  const block = lines.slice(start, end).join("\n");
  if (!/^# _crossdive_version = /m.test(block) || !/^# _crossdive_installedAt = /m.test(block)) {
    return { status: "skipped", detail: "已保留用户配置的 crossdive MCP 段" };
  }
  let from = start;
  while (from > 0 && lines[from - 1].trim().startsWith("# crossdive")) from--;
  let to = end;
  while (to > from && lines[to - 1].trim() === "") to--;
  const next = [...lines.slice(0, from), ...lines.slice(end)];
  const text = next.join("\n").replace(/\s*$/, "");
  if (text === "") return { status: "write", deleteFile: true };
  return { status: "write", text: text + "\n" };
}

/* ------------------------------------------------------------------ *
 * Launcher shim — make `crossdive` reachable on PATH
 * ------------------------------------------------------------------ */

export interface ShimResult {
  path: string;
  status: "written" | "updated" | "unchanged" | "skipped" | "error";
  onPath: boolean;
  detail?: string;
  /** Absolute invocation hint when the shim directory is not on PATH. */
  pathHint?: string;
}

const SHIM_MARKER = "crossdive launcher shim — managed by `crossdive init` (remove with `crossdive uninstall`)";

function managedShim(body: string | undefined): boolean {
  return !!body && (body.startsWith(`#!/bin/sh\n# ${SHIM_MARKER}\n`) ||
    body.startsWith(`@echo off\r\nrem ${SHIM_MARKER}\r\n`));
}

function shimBody(cli: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    const quote = (arg: string) => `"${arg.replaceAll("%", "%%")}"`;
    return ["@echo off", `rem ${SHIM_MARKER}`, "setlocal DisableDelayedExpansion",
      'set "crossdive_cp="',
      'for /f "tokens=2 delims=:" %%P in (\'chcp\') do set "crossdive_cp=%%P"',
      "chcp 65001 >nul",
      `${quote(process.execPath)} ${quote(cli)} %*`,
      'set "crossdive_exit=%errorlevel%"',
      "if defined crossdive_cp chcp %crossdive_cp% >nul",
      "exit /b %crossdive_exit%", ""].join("\r\n");
  }
  const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;
  return ["#!/bin/sh", `# ${SHIM_MARKER}`, `exec ${quote(process.execPath)} ${quote(cli)} "$@"`, ""].join("\n");
}

/** `~/.local/bin/crossdive` (POSIX) or `%LOCALAPPDATA%\crossdive\crossdive.cmd`. */
export function launcherShimPath(home: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return path.join(home, "AppData", "Local", "crossdive", "crossdive.cmd");
  return path.join(home, ".local", "bin", "crossdive");
}

function onPathCheck(binDir: string, pathEnv: string | undefined): boolean {
  if (!pathEnv) return false;
  const want = path.resolve(binDir);
  return pathEnv
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean)
    .some((p) => {
      try {
        return path.resolve(p) === want;
      } catch {
        return false;
      }
    });
}

export function installLauncherShim(
  home: string,
  opts: { dryRun?: boolean; platform?: NodeJS.Platform; pathEnv?: string } = {}
): ShimResult {
  const platform = opts.platform ?? process.platform;
  const file = launcherShimPath(home, platform);
  const binDir = path.dirname(file);
  const pathEnv = opts.pathEnv ?? process.env.PATH;
  const onPath = onPathCheck(binDir, pathEnv);
  const pathHint = onPath ? undefined : `可直接调用 ${file}`;

  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    const existing = info?.isFile() ? safeRead(file) : undefined;
    if (info && !managedShim(existing)) {
      return { path: file, status: "error", onPath, detail: `已有非托管文件或链接，未覆盖 ${file}` };
    }
    const body = shimBody(installedCli(home, opts.dryRun), platform);
    if (existing === body && (platform === "win32" || (info!.mode & 0o100) !== 0)) {
      return { path: file, status: "unchanged", onPath, pathHint };
    }
    if (opts.dryRun) {
      return { path: file, status: existing === undefined ? "written" : "updated", onPath, pathHint, detail: "dry-run，未写入" };
    }
    mkdirSync(binDir, { recursive: true });
    writeAtomic(file, body);
    if (platform !== "win32") chmodSync(file, 0o755);
    return {
      path: file,
      status: existing === undefined ? "written" : "updated",
      onPath,
      pathHint,
    };
  } catch (err) {
    return {
      path: file,
      status: "error",
      onPath,
      pathHint,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export function removeLauncherShim(
  home: string,
  opts: { dryRun?: boolean; platform?: NodeJS.Platform } = {}
): { path: string; status: "removed" | "not-found" | "error"; detail?: string } {
  const file = launcherShimPath(home, opts.platform ?? process.platform);
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    const managed = info?.isFile() && managedShim(safeRead(file));
    const base = runtimeBase(home);
    const runtimes = existsSync(base) ? readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && safeRead(path.join(base, entry.name, RUNTIME_MARKER)) === entry.name) : [];
    if (!managed && !runtimes.length) {
      return { path: file, status: "not-found", detail: info ? "该文件不是 crossdive 写的，未删除" : "没有 shim" };
    }
    if (opts.dryRun) return { path: file, status: "removed", detail: "dry-run，未删除" };
    if (managed) unlinkSync(file);
    for (const entry of runtimes) rmSync(path.join(base, entry.name), { recursive: true, force: true });
    // prune `~/.local/bin` when our shim was the only thing in it
    try {
      const parent = path.dirname(file);
      if (managed && readdirSync(parent).length === 0) rmdirSync(parent);
    } catch {
      /* keep it — someone else owns that directory */
    }
    return { path: file, status: "removed" };
  } catch (err) {
    return { path: file, status: "error", detail: err instanceof Error ? err.message : String(err) };
  }
}
