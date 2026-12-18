/**
 * Install CrossDive for the selected hosts. Desktop access is verified by the host later.
 * crossdive init [--all] [--target <name>] [--mcp] [--no-mcp] [--force]
 * Requires the packaged Skill for Skill-capable hosts and an installed CLI.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  hostProfiles,
  profileName,
  installLauncherShim,
  installMcpConfigs,
  MCP_HOSTS,
  resolveHostProfiles,
  resolveMcpHost,
  type McpWriteRow,
  type ShimResult,
} from "../runtime/host-config.js";

/* ------------------------------------------------------------------ *
 * Skill host catalogue
 * ------------------------------------------------------------------ */

export interface HostSpec {
  /** Stable `--target` key (lowercase). */
  key: string;
  /** Display name used in the summary table. */
  name: string;
  /** Profile directory, absolute or relative to HOME. */
  root: string;
  /** Explicit Skill search directory supplied by the user. */
  skillsDir?: string;
  /** MCP config file relative to HOME, when this host reads one. */
  mcpConfig?: string;
  /** Key in `MCP_HOSTS` (runtime/host-config.ts); absent = SKILL-only host. */
  mcpKey?: string;
}

export const HOSTS: HostSpec[] = [
  { key: "claude", name: "Claude Code", root: ".claude", mcpConfig: ".claude.json", mcpKey: "claude" },
  { key: "codex", name: "Codex", root: ".codex", mcpConfig: ".codex/config.toml", mcpKey: "codex" },
  { key: "cursor", name: "Cursor", root: ".cursor", mcpConfig: ".cursor/mcp.json", mcpKey: "cursor" },
  { key: "workbuddy", name: "WorkBuddy", root: ".workbuddy", mcpConfig: ".workbuddy/mcp.json", mcpKey: "workbuddy" },
  { key: "qoder", name: "Qoder", root: ".qoder", mcpConfig: ".qoder/mcp.json", mcpKey: "qoder" },
  { key: "gemini", name: "Gemini", root: ".gemini", mcpConfig: ".gemini/settings.json", mcpKey: "gemini" },
  { key: "agy", name: "Antigravity", root: ".gemini/config" },
  // ~/.agents is a skill directory convention, not a host app: SKILL.md only.
  { key: "agents", name: "Agent Skills", root: ".agents" },
];

const desktop = MCP_HOSTS.find((h) => h.key === "claude-desktop")!;
export const HOST_KEYS = [...HOSTS.map((h) => h.key), "antigravity", desktop.key];

/** Kept for API stability (waves 1-3 imported it); the writer now lives in runtime/. */
export const MCP_CONFIG_HOSTS = HOSTS.filter((h) => h.mcpConfig).map((h) => ({
  key: h.key,
  name: h.name,
  file: h.mcpConfig!,
}));

export { installMcpConfigs };

/* ------------------------------------------------------------------ *
 * Path helpers
 * ------------------------------------------------------------------ */

/** HOME override: `CROSSDIVE_HOME` wins over `os.homedir()` (tests rely on it). */
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.CROSSDIVE_HOME ?? "").trim();
  if (override) return path.resolve(override);
  return os.homedir();
}

export function skillHostsFor(home: string, env: NodeJS.ProcessEnv = process.env): HostSpec[] {
  const skillsDir = env.CROSSDIVE_SKILLS_DIR?.trim();
  if (skillsDir) {
    if (!path.isAbsolute(skillsDir)) throw new Error("--skills-dir / CROSSDIVE_SKILLS_DIR 必须是绝对路径");
    return [{ key: "custom", name: "自定义 Skill 目录", root: skillsDir, skillsDir }];
  }
  return HOSTS.flatMap((host) => {
    const profiles = hostProfiles(home, host.key, env);
    if (!profiles.length) return [host];
    return profiles.map(({ root, configured }) => ({
      ...host, root, name: profileName(host.key, host.name, root),
      mcpConfig: host.mcpConfig && (configured || host.key !== "claude")
        ? path.join(root, path.basename(host.mcpConfig)) : host.mcpConfig,
    }));
  });
}

export function skillPathFor(home: string, host: HostSpec): string {
  return path.join(host.skillsDir ?? path.resolve(home, host.root, "skills"), "crossdive", "SKILL.md");
}

interface TargetRootConflict {
  host: string;
  variable: string;
}

/**
 * An explicit `--target` plus an explicit isolated `CROSSDIVE_HOME` must never
 * silently ignore an external profile root: that would report success while
 * writing somewhere the user did not ask for. Only requested hosts are checked,
 * so inherited roots for other, auto-detected hosts keep working.
 */
function targetRootConflicts(home: string, requested: string[]): TargetRootConflict[] {
  const conflicts: TargetRootConflict[] = [];
  const seen = new Set<string>();
  for (const key of requested) {
    if (seen.has(key)) continue;
    seen.add(key);
    const { ignoredExternal, explicitIsolation } = resolveHostProfiles(home, key);
    if (!ignoredExternal || !explicitIsolation) continue;
    conflicts.push({
      host: HOSTS.find((host) => host.key === key)?.name ?? key,
      variable: ignoredExternal.variable,
    });
  }
  return conflicts;
}

/** Names the variable and the remedy, never its value. */
function targetRootConflictMessage(conflicts: TargetRootConflict[], requested: string[]): string {
  const targets = [...new Set(requested)].join(",");
  const list = conflicts.map(({ host, variable }) => `${variable}（${host}）`).join("、");
  return `--target ${targets} 的配置目录 ${list} 位于 CROSSDIVE_HOME 之外。未写入任何文件。` +
    `请清除对应的环境变量或将目录设在 CROSSDIVE_HOME 内。需要使用外部配置目录时，请先清除 CROSSDIVE_HOME。`;
}

export function hostRootExists(home: string, host: HostSpec): boolean {
  return existsSync(path.resolve(home, host.root));
}

/** `~/foo` shortening for human output. */
export function tildePath(p: string, home: string): string {
  if (p === home) return "~";
  if (p.startsWith(home + path.sep)) return "~/" + p.slice(home.length + 1);
  return p;
}

/** `~`-shortening against the real HOME (so `CROSSDIVE_HOME` overrides stay readable). */
export function tildeHome(p: string, home: string): string {
  const real = os.homedir();
  const short = tildePath(p, home);
  return short === p ? tildePath(p, real) : short;
}

/**
 * Walk up from this module until a directory containing
 * `skills/crossdive/SKILL.md` or a `package.json` named crossdive is found.
 * Works both from `src/commands/init.ts` and from `dist/src/commands/init.js`.
 */
export function findRepoRoot(startDir?: string): string {
  let dir = startDir ?? path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const pkg = path.join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        const meta = JSON.parse(readFileSync(pkg, "utf8")) as { name?: string };
        if (meta.name === "crossdive") return dir;
      } catch {
        /* keep walking */
      }
    }
    if (existsSync(path.join(dir, "skills", "crossdive"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(startDir ?? path.dirname(fileURLToPath(import.meta.url)), "../..");
}

/** Skill source file; `CROSSDIVE_SKILL` lets tests supply a fixture. */
export function resolveSkillSource(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.CROSSDIVE_SKILL ?? "").trim();
  if (override) return path.resolve(override);
  return path.join(findRepoRoot(), "skills", "crossdive", "SKILL.md");
}

/* ------------------------------------------------------------------ *
 * Result model
 * ------------------------------------------------------------------ */

export type InstallStatus = "已安装" | "已存在" | "跳过";

export interface InitRow {
  key: string;
  host: string;
  path: string;
  status: InstallStatus;
  note?: string;
}

export interface InitOptions {
  /** Explicit host keys from `--target a,b`; empty/undefined = auto-detect. */
  targets?: string[];
  /** `--all`: ignore directory probing, create every host directory. */
  all?: boolean;
  /** `--mcp`: also register MCP for selected Skill hosts that support it. */
  mcp?: boolean;
  /** `--no-mcp`: skip every MCP write (SKILL.md only). */
  noMcp?: boolean;
  force?: boolean;
  /** Override HOME (defaults to CROSSDIVE_HOME / os.homedir()). */
  home?: string;
  /** Override the SKILL.md source path. */
  skillSource?: string;
  /** Skip the launcher shim (tests / `--no-shim` callers). */
  noShim?: boolean;
}

export interface InitResult {
  ok: boolean;
  home: string;
  skillSource: string;
  skillFound: boolean;
  rows: InitRow[];
  mcpRows: McpWriteRow[];
  shim?: ShimResult;
  /** Hosts whose MCP entry was written and therefore need a restart. */
  restartHosts: string[];
  /** Copy-pasteable PATH line when the shim directory is not on PATH. */
  pathFix?: string;
  warnings: string[];
  invalidTargets: string[];
  /** An installation prerequisite is missing. */
  pending?: string;
  nextLine: string;
}

/* ------------------------------------------------------------------ *
 * install
 * ------------------------------------------------------------------ */

// Recognize earlier official files, including the manually copied WorkBuddy AI release.
const LEGACY_SKILLS = new Set([
  "47842731c7ec5e85dc6c91568faf884052ee691d7b6eb30e03e5a4be3eeebe3c",
  "df844e6c6b5cc316963e757ac4d2765747be8b458eaa9c92df7de45d956d8c02",
  "9c11f4529e1d384940faa6b9813299204a7522a146265a478aa1853b72a8b1bb",
]);

function skillDigest(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

function skillMarker(file: string): string {
  return path.join(path.dirname(file), ".crossdive-skill.sha256");
}

function managedSkill(file: string, body: string): boolean {
  const hash = skillDigest(body);
  return LEGACY_SKILLS.has(hash) || safeRead(skillMarker(file)).trim() === hash;
}

function launcherCommand(file: string): string {
  // PowerShell or a POSIX shell. Keep paths with spaces and quotes executable.
  return process.platform === "win32"
    ? `& '${file.replaceAll("'", "''")}'`
    : `'${file.replaceAll("'", "'\\''")}'`;
}

export function runInit(opts: InitOptions = {}): InitResult {
  const home = opts.home ? path.resolve(opts.home) : resolveHome();
  const skillSource = opts.skillSource ? path.resolve(opts.skillSource) : resolveSkillSource();
  const warnings: string[] = [];
  const invalidTargets: string[] = [];

  const requested = (opts.targets ?? []).map((t) => t.trim().toLowerCase())
    .map((key) => key === "antigravity" ? "agy" : key);
  const custom = Boolean(process.env.CROSSDIVE_SKILLS_DIR?.trim());
  if (custom && (requested.length || opts.all || opts.mcp)) {
    throw new Error("--skills-dir / CROSSDIVE_SKILLS_DIR 不能与 --target、--all 或 --mcp 同时使用");
  }
  for (const t of requested) {
    if (!HOST_KEYS.includes(t)) invalidTargets.push(t);
  }
  if (invalidTargets.length > 0) {
    return {
      ok: false,
      home,
      skillSource,
      skillFound: existsSync(skillSource),
      rows: [],
      mcpRows: [],
      restartHosts: [],
      warnings,
      invalidTargets,
      nextLine: `可用宿主: ${HOST_KEYS.join(", ")}`,
    };
  }

  // Fail before any write: an explicit target must not be silently redirected.
  const rootConflicts = requested.length > 0 ? targetRootConflicts(home, requested) : [];
  if (rootConflicts.length > 0) throw new Error(targetRootConflictMessage(rootConflicts, requested));

  const hosts = skillHostsFor(home);
  const explicit = requested.length > 0 || custom;
  const selected = explicit
    ? hosts.filter((h) => custom || requested.includes(h.key))
    : hosts.filter((h) => opts.all || hostRootExists(home, h));
  const desktopRequested = requested.includes(desktop.key);
  const includeDesktop = !opts.noMcp && (desktopRequested || (!explicit && !!resolveMcpHost(home, desktop)));
  if (desktopRequested && opts.noMcp) {
    warnings.push("Claude Desktop 仅支持 MCP，无法与 --no-mcp 同时使用");
  }
  const skillFound = existsSync(skillSource);
  let skillBody = "";
  if (selected.length > 0 && skillFound) {
    try {
      skillBody = readFileSync(skillSource, "utf8");
      if (!skillBody.trim()) {
        skillBody = "";
        warnings.push("安装包中的 SKILL.md 为空");
      }
    } catch (err) {
      warnings.push(`读取 SKILL.md 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (selected.length > 0) {
    warnings.push(`安装包缺少 SKILL.md（缺失源文件 ${skillSource}），请重新安装 crossdive`);
  }

  if (!explicit && !includeDesktop && selected.length === 0) {
    warnings.push("未检测到任何已知宿主目录，可用 --target 指定单个宿主");
  }

  const rows: InitRow[] = [];
  const pool = explicit || (includeDesktop && !selected.length) ? selected : hosts;
  for (const host of pool) {
    const file = skillPathFor(home, host);
    const inScope = selected.includes(host);
    if (!inScope) {
      rows.push({
        key: host.key,
        host: host.name,
        path: file,
        status: "跳过",
        note: "宿主目录不存在",
      });
      continue;
    }
    if (!skillFound || !skillBody) {
      rows.push({ key: host.key, host: host.name, path: file, status: "跳过", note: "SKILL.md 缺失" });
      continue;
    }
    try {
      const marker = skillMarker(file);
      const existing = lstatSync(file, { throwIfNoEntry: false });
      if (existing?.isSymbolicLink() || lstatSync(marker, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error("保留已有符号链接，请检查 Skill 路径");
      }
      const current = existing ? readFileSync(file, "utf8") : undefined;
      const same = current === skillBody;
      if (current !== undefined && !same && !opts.force && !managedSkill(file, current)) {
        const note = "保留本地修改，确认需要覆盖后可加 --force";
        warnings.push(`${host.name} ${note}`);
        rows.push({ key: host.key, host: host.name, path: file, status: "已存在", note });
        continue;
      }
      mkdirSync(path.dirname(file), { recursive: true });
      if (!same) writeFileSync(file, skillBody, "utf8");
      const digest = skillDigest(skillBody);
      if (safeRead(marker).trim() !== digest) writeFileSync(marker, digest + "\n", "utf8");
      rows.push({
        key: host.key,
        host: host.name,
        path: file,
        status: same ? "已存在" : "已安装",
        note: existing && !same ? "已更新" : undefined,
      });
    } catch (err) {
      rows.push({
        key: host.key,
        host: host.name,
        path: file,
        status: "跳过",
        note: `写入失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // Explicit targets always win over --all. Claude Desktop is MCP-only.
  const done = rows.filter((r) => r.status !== "跳过");
  const installed = selected.filter((h) => done.some((row) => row.path === skillPathFor(home, h)));
  const mcpKeys = opts.mcp && !opts.noMcp
    ? installed.flatMap((h) => h.mcpKey ? [h.mcpKey] : [])
    : [];
  if (includeDesktop) mcpKeys.push(desktop.key);
  const mcpRows = mcpKeys.length ? installMcpConfigs(home, { hosts: mcpKeys, profileRoots: installed.map((h) => path.resolve(home, h.root)) }) : [];
  const failedMcp = mcpRows.filter((r) => r.status === "error" || r.status === "skipped");
  const restartHosts = mcpRows.filter((r) => r.status === "written" || r.status === "updated").map((r) => r.host);

  /* ---------------- launcher shim (command reachability) ---------------- */

  let shim: ShimResult | undefined;
  if (!opts.noShim && done.length > 0) {
    shim = installLauncherShim(home);
    if (shim.status === "error" || shim.status === "skipped") warnings.push(`启动器未安装：${shim.detail ?? "未知错误"}`);
  }

  /* ---------------- summary ---------------- */

  const pending = selected.length && !skillBody ? "缺少可读的 SKILL.md，请检查安装包" : undefined;
  const ok = (done.length > 0 || includeDesktop)
    && done.length === selected.length && failedMcp.length === 0
    && !(desktopRequested && opts.noMcp)
    && shim?.status !== "error" && shim?.status !== "skipped";
  let nextLine: string;
  if (desktopRequested && opts.noMcp) {
    nextLine = "请移除 --no-mcp 后重新安装 Claude Desktop，或仅选择支持 Skill 的宿主。";
  } else if (!selected.length && !includeDesktop) {
    nextLine = "未检测到可安装的宿主，请指定宿主重跑 crossdive init --target codex（或 --all 创建全部）";
  } else if (!ok) {
    nextLine = pending ?? "安装未全部完成，请检查上方的写入结果，修复后用相同参数重试。";
  } else {
    const restart = restartHosts.length ? `请重开 ${restartHosts.join("、")} 让 MCP 生效。` : "";
    const lead = done.filter((row) => row.key === "workbuddy").length === 2 ? "WorkBuddy AI 或 WorkBuddy" : done[0]?.host ?? desktop.name;
    const check = done.length
      ? `${shim ? launcherCommand(shim.path) : "crossdive"} screen --device desktop --json`
      : `get_screen_state({"device":"desktop"})`;
    nextLine = `配置已安装，尚未验证读屏。${restart}在 ${lead} 里说「用 crossdive 看我屏幕」。` +
      `请宿主执行 ${check}，仅在本次返回 readStatus=readable 及实际窗口或控件信息后报告读屏成功。`;
  }

  return {
    ok,
    home,
    skillSource,
    skillFound,
    rows,
    mcpRows,
    shim,
    restartHosts,
    pathFix: shim?.pathHint,
    warnings,
    invalidTargets,
    pending,
    nextLine,
  };
}

/* ------------------------------------------------------------------ *
 * Text report
 * ------------------------------------------------------------------ */

const MCP_STATUS_TEXT: Record<McpWriteRow["status"], string> = {
  written: "已写入",
  updated: "已更新",
  unchanged: "无需改动",
  skipped: "跳过",
  error: "失败",
};

export function formatInitReport(result: InitResult): string {
  const home = result.home;
  const lines: string[] = [];
  lines.push(`CrossDive init · HOME ${tildeHome(home, home)}`);
  if (result.rows.length) {
    lines.push(
      `SKILL.md 源: ${tildeHome(result.skillSource, home)} ${result.skillFound ? "已找到" : "缺失"}` +
        (result.pending ? `（${result.pending}）` : "")
    );
  }

  const mcpByHost = new Map<string, McpWriteRow>();
  for (const row of result.mcpRows) mcpByHost.set(row.host, row);

  const rows = result.rows;
  const cells = rows.map((row) => {
    const host = HOSTS.find((h) => h.key === row.key);
    const mcp = host?.mcpKey ? mcpByHost.get(row.host) : undefined;
    const skillCell = row.note ? `${row.status}（${row.note}）` : row.status;
    const mcpCell = mcp ? MCP_STATUS_TEXT[mcp.status] : host?.mcpKey ? "未写" : "—（仅 Skill）";
    const skillOk = row.status === "已安装" || row.status === "已存在";
    const state = !skillOk
      ? "未安装"
      : result.shim?.status === "error" || result.shim?.status === "skipped" ||
          (mcp && (mcp.status === "error" || mcp.status === "skipped"))
        ? "配置不完整"
        : "待验证";
    return { host: row.host, skillCell, mcpCell, state };
  });

  // MCP-only hosts (Claude Desktop): no `skills/` directory, but wired up.
  const listedHosts = new Set(rows.map((r) => r.host));
  for (const row of result.mcpRows) {
    if (listedHosts.has(row.host)) continue;
    cells.push({
      host: row.host,
      skillCell: "—（无 skills 目录）",
      mcpCell: MCP_STATUS_TEXT[row.status],
      state: row.status === "error" || row.status === "skipped" ? "未配置" : "待验证",
    });
  }

  const wHost = Math.max(4, ...cells.map((c) => displayWidth(c.host)));
  const wSkill = Math.max(5, ...cells.map((c) => displayWidth(c.skillCell)));
  const wMcp = Math.max(8, ...cells.map((c) => displayWidth(c.mcpCell)));
  lines.push("");
  lines.push(
    `${pad("宿主", wHost)} | ${pad("Skill", wSkill)} | ${pad("MCP 配置", wMcp)} | 状态`
  );
  for (const c of cells) {
    lines.push(`${pad(c.host, wHost)} | ${pad(c.skillCell, wSkill)} | ${pad(c.mcpCell, wMcp)} | ${c.state}`);
  }

  for (const row of rows) {
    if (row.status !== "跳过") lines.push(`${row.host} Skill · ${row.path}`);
  }

  const needHelp = result.mcpRows.filter((r) => r.status === "skipped" || r.status === "error");
  if (needHelp.length > 0) {
    lines.push("");
    for (const row of needHelp) {
      lines.push(`! ${row.host} MCP：${tildeHome(row.path, home)} ${row.detail ?? row.status}`);
    }
  }

  if (result.shim) {
    lines.push("");
    const shim = result.shim;
    lines.push(
      `命令: ${tildeHome(shim.path, home)} ${MCP_STATUS_TEXT[shim.status]}` +
        (shim.onPath ? "（已在 PATH）" : "（不在 PATH）")
    );
    if (shim.pathHint) lines.push(`→ ${shim.pathHint}`);
  }

  for (const w of result.warnings) lines.push(`! ${w}`);
  lines.push("");
  lines.push(result.nextLine);
  return lines.join("\n");
}

/** Width helper good enough for CJK host names (2 columns per wide char). */
function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
  return w;
}

function pad(s: string, width: number): string {
  const gap = width - displayWidth(s);
  return gap > 0 ? s + " ".repeat(gap) : s;
}

function safeRead(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/* ------------------------------------------------------------------ *
 * uninstall support (skill side)
 * ------------------------------------------------------------------ */

export interface SkillRemovalRow {
  key: string;
  host: string;
  path: string;
  status: "removed" | "not-found" | "skipped" | "error";
  detail?: string;
}

/** Delete `<home>/<root>/skills/crossdive/SKILL.md` and prune now-empty dirs. */
export function removeSkillFiles(
  home: string,
  opts: { dryRun?: boolean } = {}
): SkillRemovalRow[] {
  const rows: SkillRemovalRow[] = [];
  for (const host of skillHostsFor(home)) {
    const file = skillPathFor(home, host);
    if (!existsSync(file)) {
      rows.push({ key: host.key, host: host.name, path: file, status: "not-found" });
      continue;
    }
    try {
      const marker = skillMarker(file);
      if (lstatSync(file).isSymbolicLink() || lstatSync(marker, { throwIfNoEntry: false })?.isSymbolicLink()
        || !managedSkill(file, readFileSync(file, "utf8"))) {
        rows.push({ key: host.key, host: host.name, path: file, status: "skipped", detail: "保留本地修改或未受管的 Skill" });
        continue;
      }
      if (!opts.dryRun) {
        unlinkSync(file);
        if (existsSync(marker)) unlinkSync(marker);
        pruneEmpty(path.dirname(file), path.resolve(home, host.root));
      }
      rows.push({ key: host.key, host: host.name, path: file, status: "removed" });
    } catch (err) {
      rows.push({
        key: host.key,
        host: host.name,
        path: file,
        status: "error",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return rows;
}

/** Remove empty dirs bottom-up, stopping at `stopAt` (never delete the host root). */
function pruneEmpty(dir: string, stopAt: string): void {
  let current = dir;
  while (current.startsWith(stopAt) && current !== stopAt) {
    try {
      rmdirSync(current);
    } catch {
      return;
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}
