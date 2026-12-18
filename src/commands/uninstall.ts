/**
 * `crossdive uninstall [--dry-run] [--json]` — remove only what crossdive wrote.
 *
 * Scope, deliberately narrow:
 *   - `<HOME>/<host>/skills/crossdive/SKILL.md` for selected hosts (+ prune the
 *     directories that become empty, never the host root);
 *   - the `mcpServers.crossdive` / `[mcp_servers.crossdive]` entry in every host
 *     config — nothing else in those files is touched; `crossdive` created a
 *     file that is now empty ⇒ delete that file;
 *   - the launcher shim (`~/.local/bin/crossdive`, or `crossdive.cmd` on Windows).
 *
 * Missing items report `not-found` and are not failures. Exit code 1 only when a
 * removal actually errored.
 */

import { stringifyCliJson } from "../contracts.js";
import path from "node:path";

import { removeSkillFiles, resolveHome, tildeHome } from "./init.js";
import { launcherShimPath, removeLauncherShim, removeMcpConfigs } from "../runtime/host-config.js";

export interface UninstallCommandArgs {
  json?: boolean;
  dryRun?: boolean;
  /** Override HOME (tests). */
  home?: string;
}

export interface UninstallResult {
  ok: boolean;
  dryRun: boolean;
  home: string;
  skills: Array<{ host: string; path: string; status: string; detail?: string }>;
  mcp: Array<{ host: string; path: string; status: string; detail?: string }>;
  shim: { path: string; status: string; detail?: string };
  removed: number;
  notFound: number;
  errors: number;
}

/** Pure collection step (no printing) — used by both the CLI and tests. */
export function runUninstall(args: UninstallCommandArgs = {}): UninstallResult {
  const home = args.home ? path.resolve(args.home) : resolveHome();
  const dryRun = args.dryRun === true;

  const skills = removeSkillFiles(home, { dryRun }).map((r) => ({
    host: r.host,
    path: r.path,
    status: r.status,
    detail: r.detail,
  }));
  const custom = Boolean(process.env.CROSSDIVE_SKILLS_DIR?.trim());
  const mcp = custom ? [] : removeMcpConfigs(home, { dryRun }).map((r) => ({
    host: r.host,
    path: r.path,
    status: r.status,
    detail: r.detail,
  }));
  const shimRow = custom
    ? { path: launcherShimPath(home), status: "skipped", detail: "仅卸载指定目录的 Skill，保留共享启动器" }
    : removeLauncherShim(home, { dryRun });

  const all = [
    ...skills.map((s) => s.status),
    ...mcp.map((s) => s.status),
    shimRow.status,
  ];
  const removed = all.filter((s) => s === "removed" || s === "deleted").length;
  const notFound = all.filter((s) => s === "not-found").length;
  const errors = all.filter((s) => s === "error").length;

  return {
    ok: errors === 0,
    dryRun,
    home,
    skills,
    mcp,
    shim: shimRow,
    removed,
    notFound,
    errors,
  };
}

const STATUS_TEXT: Record<string, string> = {
  removed: "已删除",
  deleted: "已删除",
  "not-found": "未找到",
  skipped: "跳过",
  error: "失败",
};

export function formatUninstallReport(result: UninstallResult): string {
  const home = result.home;
  const lines: string[] = [];
  lines.push(`CrossDive uninstall · HOME ${tildeHome(home, home)}${result.dryRun ? " · dry-run（不会改动任何文件）" : ""}`);

  const print = (label: string, rows: UninstallResult["skills"]): void => {
    for (const row of rows) {
      const mark = row.status === "error" ? "✕" : row.status === "not-found" || row.status === "skipped" ? "-" : "✓";
      const detail = row.detail ? `（${row.detail}）` : "";
      lines.push(
        `${mark} ${label} ${row.host} · ${tildeHome(row.path, home)} ${result.dryRun && row.status === "removed" ? "将删除" : STATUS_TEXT[row.status] ?? row.status}${detail}`
      );
    }
  };

  print("Skill", result.skills);
  print("MCP", result.mcp);
  const shimMark = result.shim.status === "error" ? "✕" : result.shim.status === "not-found" || result.shim.status === "skipped" ? "-" : "✓";
  const shimWord =
    result.dryRun && result.shim.status === "removed" ? "将删除" : STATUS_TEXT[result.shim.status] ?? result.shim.status;
  lines.push(
    `${shimMark} 命令 shim · ${tildeHome(result.shim.path, home)} ${shimWord}` +
      (result.shim.detail ? `（${result.shim.detail}）` : "")
  );

  lines.push("");
  const verb = result.dryRun ? "将删除" : "已删除";
  lines.push(`${verb} ${result.removed} 项 · 未找到 ${result.notFound} 项${result.errors ? ` · 失败 ${result.errors} 项` : ""}`);
  if (result.dryRun) lines.push("→ 确认无误后重跑：crossdive uninstall");
  else lines.push("→ 想再装回来：crossdive init");
  return lines.join("\n");
}

export async function runUninstallCommand(args: UninstallCommandArgs = {}): Promise<number> {
  const result = runUninstall(args);
  if (args.json) {
    process.stdout.write(stringifyCliJson(result) + "\n");
  } else {
    process.stdout.write(formatUninstallReport(result) + "\n");
  }
  return result.ok ? 0 : 1;
}
