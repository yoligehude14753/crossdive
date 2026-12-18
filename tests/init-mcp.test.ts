/**
 * Verify host-scoped installation, upgrades, and removal in temporary homes.
 * Run with node --import tsx --test tests/init-mcp.test.ts after npm run build.
 * Uses the built CLI to verify that the installed launcher works without PATH.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  symlinkSync,
  unlinkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import test from "node:test";

import { findRepoRoot, runInit, skillHostsFor } from "../src/commands/init.js";
import { CROSSDIVE_VERSION } from "../src/contracts.js";
import { installMcpConfigs, launcherShimPath, removeMcpConfigs, workBuddyRoots } from "../src/runtime/host-config.js";
import { runUninstall } from "../src/commands/uninstall.js";

const execFileAsync = promisify(execFile);
const REPO = findRepoRoot();
const CLI = path.join(REPO, "dist", "src", "cli.js");
const DESKTOP = "Library/Application Support/Claude/claude_desktop_config.json";
const FIXTURE_SKILL = "---\nname: crossdive\ndescription: fixture\n---\n# fixture\n";

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

function sandbox(): { home: string; env: Record<string, string> } {
  const home = mkdtempSync(path.join(tmpdir(), "crossdive init-mcp-"));
  const skill = path.join(home, "fixture-SKILL.md");
  writeFileSync(skill, FIXTURE_SKILL, "utf8");
  return {
    home,
    env: {
      HOME: home,
      CROSSDIVE_HOME: home,
      CROSSDIVE_SKILL: skill,
      WORKBUDDY_CONFIG_DIR: "",
      CODEBUDDY_CONFIG_DIR: "",
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    },
  };
}

async function runCli(
  args: string[],
  env: Record<string, string>
): Promise<{ code: number; stdout: string; stderr: string; all: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", ...args],
      { cwd: REPO, env: { ...process.env, ...env }, timeout: 90_000, maxBuffer: 1 << 22 }
    );
    return { code: 0, stdout, stderr, all: stdout + stderr };
  } catch (err) {
    const failure = err as { code?: number | string; stdout?: string; stderr?: string };
    const code = typeof failure.code === "number" ? failure.code : 1;
    return { code, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", all: (failure.stdout ?? "") + (failure.stderr ?? "") };
  }
}

/** Every regular file under `home` → its exact bytes (plus mode), for byte-diffing. */
function snapshot(home: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      out.set(path.relative(home, abs), `${(statSync(abs).mode & 0o777).toString(8)}:${readFileSync(abs, "utf8")}`);
    }
  };
  walk(home);
  return out;
}

function mcpEntry(file: string): Record<string, unknown> | undefined {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers?: Record<string, unknown>;
  };
  return parsed.mcpServers?.crossdive as Record<string, unknown> | undefined;
}

const WORKBUDDY_DIRS = [".workbuddy-ai", ".workbuddy"];
const HOST_DIRS = [".claude", ".codex", ".cursor", ...WORKBUDDY_DIRS, ".qoder", ".gemini", ".agents"];
const SKILL_FILE = "skills/crossdive/SKILL.md";

function seedHosts(home: string, dirs = HOST_DIRS): void {
  for (const dir of dirs) mkdirSync(path.join(home, dir), { recursive: true });
}

test("init: 检测到的 Skill 宿主默认只装 Skill 和固定版本启动器，读屏待验证", async () => {
  const { home, env } = sandbox();
  seedHosts(home);
  const run = await runCli(["init", "--json"], env);
  assert.equal(run.code, 0, run.all);
  const payload = JSON.parse(run.stdout);
  assert.deepEqual(payload.mcpRows, []);
  assert.deepEqual(payload.restartHosts, []);
  assert.equal(existsSync(path.join(home, ".codex/config.toml")), false);
  assert.equal(existsSync(path.join(home, ".claude.json")), false);
  for (const dir of HOST_DIRS) {
    assert.equal(readFileSync(path.join(home, dir, "skills/crossdive/SKILL.md"), "utf8"), FIXTURE_SKILL);
  }
  const shim = launcherShimPath(home);
  assert.equal(payload.shim.path, shim);
  assert.ok(payload.nextLine.includes(shim));
  assert.match(payload.nextLine, /尚未验证读屏/);
  assert.match(payload.nextLine, /screen --device desktop --json/);
  const body = readFileSync(shim, "utf8");
  assert.doesNotMatch(body, /exec npx/);
  if (process.platform !== "win32") {
    const { stdout } = await execFileAsync(shim, ["--version"], { env: { ...env, PATH: "" } });
    assert.ok(stdout.includes(CROSSDIVE_VERSION), stdout);
  } else {
    assert.ok(body.includes(`"${process.execPath}" "${CLI}" %*`));
  }
});

test("init --all --mcp: 显式注册 MCP 使用当前 Node 和本地 CLI 绝对路径", async () => {
  const { home, env } = sandbox();
  const run = await runCli(["init", "--all", "--mcp", "--json"], env);
  assert.equal(run.code, 0, run.all);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.mcpRows.length, 7);
  const claude = mcpEntry(path.join(home, ".claude.json"));
  assert.ok(claude, "~/.claude.json 应有 mcpServers.crossdive");
  assert.equal(claude.command, process.execPath);
  assert.deepEqual(claude.args, [CLI, "mcp"]);
  const marker = claude._crossdive as { version: string; installedAt: string };
  assert.equal(marker.version, CROSSDIVE_VERSION);
  assert.match(marker.installedAt, /^\d{4}-\d{2}-\d{2}T/);

  assert.ok(mcpEntry(path.join(home, ".cursor", "mcp.json")), "~/.cursor/mcp.json 应有 crossdive");
  for (const dir of WORKBUDDY_DIRS) assert.ok(mcpEntry(path.join(home, dir, "mcp.json")));
  assert.ok(mcpEntry(path.join(home, ".qoder", "mcp.json")), "~/.qoder/mcp.json 应有 crossdive");
  assert.ok(mcpEntry(path.join(home, ".gemini", "mcp.json")), "~/.gemini/mcp.json 应有 crossdive");

  const codex = readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
  assert.match(codex, /^# crossdive/m);
  assert.match(codex, /\[mcp_servers\.crossdive\]/);
  assert.ok(codex.includes(`command = ${JSON.stringify(process.execPath)}`));
  assert.ok(codex.includes(`args = [${JSON.stringify(CLI)}, "mcp"]`));
  assert.match(codex, /# _crossdive_installedAt = "/);

  // restart hint is part of the contract (R3): writing config is not enough.
  assert.ok(payload.restartHosts.includes("Claude Code"), JSON.stringify(payload.restartHosts));
  assert.match(payload.nextLine, /重开 .*让 MCP 生效/);
});

test("WorkBuddy 自动检测只在已存在的根安装 Skill 和所选 MCP", () => {
  for (const dir of WORKBUDDY_DIRS) {
    const { home, env } = sandbox();
    seedHosts(home, [dir]);
    const result = runInit({ home, skillSource: env.CROSSDIVE_SKILL, mcp: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.mcpRows.map((r) => r.path), [path.join(home, dir, "mcp.json")]);
    assert.equal(readFileSync(path.join(home, dir, SKILL_FILE), "utf8"), FIXTURE_SKILL);
    assert.deepEqual(WORKBUDDY_DIRS.filter((d) => existsSync(path.join(home, d))), [dir]);
  }
});

test("WorkBuddy 显式安装双目录，受管版本独立升级，卸载保留用户改动", async () => {
  const { home, env } = sandbox();
  const roots = WORKBUDDY_DIRS.map((d) => path.join(home, d));
  assert.deepEqual(workBuddyRoots(home, env), roots);
  const args = ["init", "--target", "workbuddy", "--mcp", "--json"];
  const first = await runCli(args, env);
  assert.equal(first.code, 0, first.all);
  const payload = JSON.parse(first.stdout);
  assert.equal(payload.rows.length, 2);
  assert.equal(payload.restartHosts.length, 2);
  for (const root of roots) {
    assert.equal(readFileSync(path.join(root, SKILL_FILE), "utf8"), FIXTURE_SKILL);
    assert.deepEqual(mcpEntry(path.join(root, "mcp.json"))?.args, [CLI, "mcp"]);
  }
  const before = snapshot(home);
  const again = await runCli(args, env);
  assert.equal(again.code, 0, again.all);
  assert.deepEqual(JSON.parse(again.stdout).restartHosts, []);
  assert.deepEqual(snapshot(home), before);
  const [managed, edited] = roots.map((root) => path.join(root, SKILL_FILE));
  writeFileSync(edited, "user edits");
  writeFileSync(env.CROSSDIVE_SKILL, FIXTURE_SKILL + "v2");
  const update = await runCli(args, env);
  assert.equal(update.code, 0, update.all);
  assert.equal(readFileSync(managed, "utf8"), FIXTURE_SKILL + "v2");
  assert.equal(readFileSync(edited, "utf8"), "user edits");
  const uninstall = await runCli(["uninstall", "--json"], env);
  assert.equal(uninstall.code, 0, uninstall.all);
  assert.equal(existsSync(managed), false);
  assert.equal(readFileSync(edited, "utf8"), "user edits");
  for (const root of roots) assert.equal(existsSync(path.join(root, "mcp.json")), false);
});

test("WorkBuddy 自定义目录优先于 CodeBuddy，安装和卸载只处理选中的根", async () => {
  const { home, env } = sandbox();
  seedHosts(home, WORKBUDDY_DIRS);
  const work = path.join(home, "WorkBuddy Profile");
  const code = path.join(home, "CodeBuddy Profile");
  env.CODEBUDDY_CONFIG_DIR = code;
  assert.deepEqual(workBuddyRoots(home, env), [code]);
  env.WORKBUDDY_CONFIG_DIR = work;
  assert.deepEqual(workBuddyRoots(home, env), [work]);
  const install = await runCli(["init", "--target", "workbuddy", "--mcp", "--json"], env);
  assert.equal(install.code, 0, install.all);
  assert.equal(JSON.parse(install.stdout).rows.length, 1);
  assert.equal(readFileSync(path.join(work, SKILL_FILE), "utf8"), FIXTURE_SKILL);
  assert.deepEqual(mcpEntry(path.join(work, "mcp.json"))?.args, [CLI, "mcp"]);
  assert.equal(existsSync(code), false);
  for (const dir of WORKBUDDY_DIRS) assert.deepEqual(readdirSync(path.join(home, dir)), []);
  const remove = await runCli(["uninstall", "--json"], env);
  assert.equal(remove.code, 0, remove.all);
  assert.equal(existsSync(path.join(work, SKILL_FILE)), false);
  assert.equal(existsSync(path.join(work, "mcp.json")), false);
});

test("隔离 HOME 内的 WorkBuddy 目录不沿用外部配置", () => {
  const { home, env } = sandbox();
  const external = sandbox().home;
  assert.deepEqual(workBuddyRoots(home, { ...env, WORKBUDDY_CONFIG_DIR: external }),
    WORKBUDDY_DIRS.map((dir) => path.join(home, dir)));
  assert.ok(skillHostsFor(home).every((host) => !host.root.includes(external)));
});

test("共享 Agent Skills 目录，重复目标只装一份 Skill", async () => {
  const { home, env } = sandbox();
  seedHosts(home, [".codex", ...WORKBUDDY_DIRS]);
  const result = await runCli(["init", "--target", "agents,agents", "--mcp", "--json"], env);
  assert.equal(result.code, 0, result.all);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.rows.length, 1);
  assert.equal(payload.rows[0].key, "agents");
  assert.deepEqual(payload.mcpRows, []);
  assert.equal(readFileSync(path.join(home, ".agents", SKILL_FILE), "utf8"), FIXTURE_SKILL);
  for (const dir of [".codex", ...WORKBUDDY_DIRS]) assert.deepEqual(readdirSync(path.join(home, dir)), []);
});

test("init --target codex --mcp: 即使指定 --all 也不触及其他宿主或 Claude Desktop", async () => {
  const { home, env } = sandbox();
  seedHosts(home, [".claude", ".cursor", path.dirname(DESKTOP)]);
  const run = await runCli(["init", "--target", "codex", "--all", "--mcp", "--json"], env);
  assert.equal(run.code, 0, run.all);
  const payload = JSON.parse(run.stdout);
  assert.deepEqual(payload.restartHosts, ["Codex"]);
  assert.equal(payload.rows.length, 1);
  assert.ok(existsSync(path.join(home, ".codex/config.toml")));
  assert.equal(existsSync(path.join(home, DESKTOP)), false);
  assert.equal(existsSync(path.join(home, ".claude.json")), false);
  assert.deepEqual(readdirSync(path.join(home, ".cursor")), []);
  const before = snapshot(home);
  assert.deepEqual(installMcpConfigs(home, { hosts: [] }), []);
  assert.deepEqual(removeMcpConfigs(home, { hosts: [] }), []);
  assert.deepEqual(snapshot(home), before);
});

test("Claude Desktop: 自动发现或单独指定时仅注册 MCP，--no-mcp 禁止写入", () => {
  const { home } = sandbox();
  seedHosts(home, [path.dirname(DESKTOP)]);
  const opts = { home, skillSource: path.join(home, "missing") };
  const targets = ["claude-desktop"];
  assert.equal(runInit({ ...opts, targets, noMcp: true }).ok, false);
  assert.equal(existsSync(path.join(home, DESKTOP)), false);
  const first = runInit(opts);
  assert.equal(first.ok, true);
  assert.deepEqual(first.restartHosts, ["Claude Desktop"]);
  assert.deepEqual(first.rows, []);
  assert.equal(first.shim, undefined);
  assert.match(first.nextLine, /get_screen_state/);
  assert.deepEqual(mcpEntry(path.join(home, DESKTOP))?.args, [CLI, "mcp"]);
  const again = runInit({ ...opts, targets });
  assert.equal(again.mcpRows[0].status, "unchanged");
  assert.deepEqual(again.restartHosts, []);
});

test("受管 Skill 自动升级，本地修改在升级和卸载时保留，--force 才覆盖", () => {
  const { home, env } = sandbox();
  const opts = { home, skillSource: env.CROSSDIVE_SKILL, targets: ["codex"] };
  const file = runInit(opts).rows[0].path;
  const update = FIXTURE_SKILL + "v2";
  writeFileSync(opts.skillSource, update);
  assert.equal(runInit(opts).rows[0].status, "已安装");
  assert.equal(readFileSync(file, "utf8"), update);
  writeFileSync(file, "custom");
  assert.match(runInit(opts).rows[0].note ?? "", /--force/);
  runUninstall({ home });
  assert.equal(readFileSync(file, "utf8"), "custom");
  assert.equal(runInit({ ...opts, force: true }).ok, true);
  assert.equal(readFileSync(file, "utf8"), update);
});

test("非托管启动器和符号链接在安装及卸载时均保留", () => {
  const { home, env } = sandbox();
  const opts = { home, skillSource: env.CROSSDIVE_SKILL, targets: ["codex"] };
  const shim = launcherShimPath(home);
  mkdirSync(path.dirname(shim), { recursive: true });
  writeFileSync(shim, "custom");
  const failed = runInit(opts);
  assert.equal(failed.ok, false);
  assert.equal(failed.shim?.status, "error");
  assert.equal(runUninstall({ home }).shim.status, "not-found");
  assert.equal(readFileSync(shim, "utf8"), "custom");
  if (process.platform !== "win32") {
    unlinkSync(shim);
    symlinkSync(opts.skillSource, shim);
    assert.equal(runInit(opts).shim?.status, "error");
    assert.equal(runUninstall({ home }).shim.status, "not-found");
    assert.equal(readFileSync(shim, "utf8"), FIXTURE_SKILL);
  }
});

test("init: 二次运行全部 unchanged，磁盘字节不变", async () => {
  const { home, env } = sandbox();
  seedHosts(home);

  const first = await runCli(["init", "--all", "--mcp"], env);
  assert.equal(first.code, 0, first.all);
  const before = snapshot(home);
  assert.ok(before.size >= 10, `首轮应写出多个文件，实际 ${before.size}`);

  const second = await runCli(["init", "--all", "--mcp", "--json"], env);
  assert.equal(second.code, 0, second.all);
  const payload = JSON.parse(second.stdout.trim()) as {
    rows: Array<{ status: string }>;
    mcpRows: Array<{ status: string }>;
    shim: { status: string };
  };

  assert.deepEqual([...new Set(payload.rows.map((r) => r.status))], ["已存在"]);
  assert.deepEqual([...new Set(payload.mcpRows.map((r) => r.status))], ["unchanged"]);
  assert.equal(payload.shim.status, "unchanged");

  const after = snapshot(home);
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), "不应新增/删除任何文件");
  for (const [file, bytes] of before) {
    assert.equal(after.get(file), bytes, `${file} 的字节应完全不变`);
  }
});

test("init: ~/.cursor/mcp.json 是坏 JSON 时 skipped 且不覆盖，其它宿主照常", async () => {
  const { home, env } = sandbox();
  seedHosts(home, [".claude", ".codex", ".cursor"]);
  const cursorCfg = path.join(home, ".cursor", "mcp.json");
  writeFileSync(cursorCfg, "{oops", "utf8");

  const run = await runCli(["init", "--all", "--mcp", "--json"], env);
  assert.equal(run.code, 1, run.all);
  const payload = JSON.parse(run.stdout.trim()) as {
    mcpRows: Array<{ host: string; status: string; detail?: string }>;
  };
  const cursorRow = payload.mcpRows.find((r) => r.host === "Cursor");
  assert.ok(cursorRow, "应有一行 Cursor MCP 结果");
  assert.equal(cursorRow.status, "skipped");
  assert.match(cursorRow.detail ?? "", /不是合法 JSON/);
  assert.equal(readFileSync(cursorCfg, "utf8"), "{oops", "坏文件必须原样保留");

  // other hosts unaffected
  assert.ok(mcpEntry(path.join(home, ".claude.json")));
  assert.equal(
    payload.mcpRows.filter((r) => r.status === "written").length >= 2,
    true,
    "其它宿主仍应写入"
  );
  assert.ok(existsSync(path.join(home, ".codex", "config.toml")));
});

test("init: Codex config.toml 保留 [mcp_servers.other] 与其它键，只增/换自己那段", async () => {
  const { home, env } = sandbox();
  seedHosts(home, [".codex"]);
  const cfg = path.join(home, ".codex", "config.toml");
  const original = [
    'model = "o3"',
    "",
    "[mcp_servers.other]",
    'command = "other-server"',
    'args = ["--keep-me"]',
    "",
  ].join("\n");
  writeFileSync(cfg, original, "utf8");

  const first = await runCli(["init", "--all", "--mcp"], env);
  assert.equal(first.code, 0, first.all);
  const text = readFileSync(cfg, "utf8");
  assert.match(text, /^model = "o3"$/m, "顶层键必须保留");
  assert.match(text, /\[mcp_servers\.other\]/, "别的宿主段落必须保留");
  assert.match(text, /command = "other-server"/);
  assert.match(text, /\[mcp_servers\.crossdive\]/);
  assert.equal(text.match(/\[mcp_servers\.crossdive\]/g)?.length, 1, "不能重复追加同一段");
  assert.ok(text.indexOf("[mcp_servers.other]") < text.indexOf("[mcp_servers.crossdive]"), "追加在末尾");

  // byte-stable rerun
  const before = readFileSync(cfg, "utf8");
  const second = await runCli(["init", "--all", "--mcp"], env);
  assert.equal(second.code, 0, second.all);
  assert.equal(readFileSync(cfg, "utf8"), before, "二次运行不得改写 config.toml");

  // hand-edited stale section is replaced, not duplicated
  const command = `command = ${JSON.stringify(process.execPath)}`;
  const broken = before.replace(command, 'command = "hand-edited"');
  writeFileSync(cfg, broken, "utf8");
  const third = await runCli(["init", "--all", "--mcp"], env);
  assert.equal(third.code, 0, third.all);
  const repaired = readFileSync(cfg, "utf8");
  assert.equal(repaired.match(/\[mcp_servers\.crossdive\]/g)?.length, 1);
  assert.ok(repaired.includes(command));
  assert.ok(repaired.includes('[mcp_servers.other]'));
});

test("uninstall: --dry-run 不动文件；真跑只删 crossdive（条目/技能/shim），其余键保留", async () => {
  const { home, env } = sandbox();
  seedHosts(home);
  const cursorCfg = path.join(home, ".cursor", "mcp.json");
  mkdirSync(path.dirname(cursorCfg), { recursive: true });
  writeFileSync(
    cursorCfg,
    JSON.stringify(
      { theme: "dark", mcpServers: { other: { command: "other-server" } } },
      null,
      2
    ) + "\n",
    "utf8"
  );

  const init = await runCli(["init", "--all", "--mcp"], env);
  assert.equal(init.code, 0, init.all);
  const cursorAfterInit = JSON.parse(readFileSync(cursorCfg, "utf8")) as {
    theme?: string;
    mcpServers: Record<string, unknown>;
  };
  assert.equal(cursorAfterInit.theme, "dark");
  assert.deepEqual(Object.keys(cursorAfterInit.mcpServers).sort(), ["crossdive", "other"]);

  // ---- dry run: nothing changes on disk ----
  const beforeDry = snapshot(home);
  const dry = runUninstall({ home, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.ok(dry.removed > 0, "dry-run 也应报告将删除的项");
  const afterDry = snapshot(home);
  assert.deepEqual([...afterDry.keys()].sort(), [...beforeDry.keys()].sort(), "dry-run 不得增删文件");
  for (const [file, bytes] of beforeDry) assert.equal(afterDry.get(file), bytes, `${file} 不应被改动`);

  // ---- real run ----
  const real = runUninstall({ home });
  assert.equal(real.ok, true, JSON.stringify(real.errors));
  assert.equal(real.errors, 0);

  const cursorAfterUninstall = JSON.parse(readFileSync(cursorCfg, "utf8")) as {
    theme?: string;
    mcpServers: Record<string, unknown>;
  };
  assert.equal(cursorAfterUninstall.theme, "dark", "非 crossdive 的顶层键必须保留");
  assert.deepEqual(Object.keys(cursorAfterUninstall.mcpServers), ["other"], "只移除 crossdive 条目");
  assert.equal("crossdive" in cursorAfterUninstall.mcpServers, false);

  // skill files + pruned dirs
  for (const dir of HOST_DIRS) {
    assert.equal(
      existsSync(path.join(home, dir, "skills", "crossdive", "SKILL.md")),
      false,
      `${dir} 的 SKILL.md 应被删除`
    );
    assert.equal(existsSync(path.join(home, dir, "skills", "crossdive")), false, "空的 crossdive 目录应清掉");
  }

  // files that only held our entry are deleted outright
  assert.equal(existsSync(path.join(home, ".claude.json")), false, "只装过 crossdive 的文件应整份删除");
  assert.equal(existsSync(path.join(home, ".codex", "config.toml")), false);
  assert.equal(existsSync(launcherShimPath(home)), false, "shim 应删除");

  // idempotent: second uninstall reports not-found and stays successful
  const again = runUninstall({ home });
  assert.equal(again.ok, true);
  assert.equal(again.removed, 0);
  assert.ok(again.notFound > 0);
});

test("runInit: noMcp 只装 SKILL.md；无宿主时给 --target 修复串而不是补文件", () => {
  const home = mkdtempSync(path.join(tmpdir(), "crossdive-init-nomcp-"));
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  const skill = path.join(home, "SKILL.md");
  writeFileSync(skill, FIXTURE_SKILL, "utf8");

  const noMcp = runInit({ home, skillSource: skill, noMcp: true });
  assert.equal(noMcp.ok, true);
  assert.equal(noMcp.mcpRows.length, 0, "noMcp 不应写任何 MCP 配置");
  assert.equal(existsSync(path.join(home, ".codex", "config.toml")), false);
  assert.ok(existsSync(path.join(home, ".codex", "skills", "crossdive", "SKILL.md")));

  // empty HOME: no host detected → the fix must name --target
  const emptyHome = mkdtempSync(path.join(tmpdir(), "crossdive-init-empty-"));
  const none = runInit({ home: emptyHome, skillSource: skill });
  assert.equal(none.ok, false);
  assert.match(none.nextLine, /--target /);
  assert.match(none.nextLine, /（或 --all 创建全部）/);
  assert.doesNotMatch(none.nextLine, /补齐/);

  // and --all is a live switch: it creates the host dirs itself
  const all = runInit({ home: emptyHome, skillSource: skill, all: true });
  assert.equal(all.ok, true);
  for (const dir of HOST_DIRS) {
    assert.ok(existsSync(path.join(emptyHome, dir, "skills", "crossdive", "SKILL.md")), `${dir} 应被 --all 创建`);
  }

  // bad --target is an argument error, reported with the valid keys
  const bad = runInit({ home, skillSource: skill, targets: ["nope"] });
  assert.deepEqual(bad.invalidTargets, ["nope"]);
  assert.match(bad.nextLine, /claude/);
});

test("uninstall: 不认识的 MCP 文件不动，缺少项报 not-found 不算失败", () => {
  const home = mkdtempSync(path.join(tmpdir(), "crossdive-uninstall-empty-"));
  const result = runUninstall({ home });
  assert.equal(result.ok, true);
  assert.equal(result.removed, 0);
  assert.ok(result.notFound > 0);
  assert.equal(result.errors, 0);
  // make sure nothing was created while "removing"
  assert.equal(existsSync(path.join(home, ".local")), false);
  assert.deepEqual(readdirSync(home), []);
});

/* ------------------------------------------------------------------ *
 * Explicit target + isolated HOME + external profile root
 * ------------------------------------------------------------------ */

const PROFILE_ENV_CASES = [
  { target: "claude", variable: "CLAUDE_CONFIG_DIR" },
  { target: "codex", variable: "CODEX_HOME" },
  { target: "workbuddy", variable: "WORKBUDDY_CONFIG_DIR" },
  { target: "workbuddy", variable: "CODEBUDDY_CONFIG_DIR" },
] as const;

function clearProfileEnv(env: Record<string, string>): void {
  Object.assign(env, {
    CLAUDE_CONFIG_DIR: "",
    CODEX_HOME: "",
    WORKBUDDY_CONFIG_DIR: "",
    CODEBUDDY_CONFIG_DIR: "",
  });
}

test("显式目标 + 隔离 HOME + 外部配置根：写入前失败并指名变量", async () => {
  for (const { target, variable } of PROFILE_ENV_CASES) {
    const { home, env } = sandbox();
    const external = mkdtempSync(path.join(tmpdir(), "crossdive-external-"));
    clearProfileEnv(env);
    env[variable] = external;
    const before = snapshot(home);
    const run = await runCli(["init", "--target", target, "--mcp", "--json"], env);
    assert.equal(run.code, 1, `${variable}: ${run.all}`);
    const payload = JSON.parse(run.stdout) as { ok: boolean; error?: string };
    assert.equal(payload.ok, false, variable);
    assert.match(payload.error ?? "", new RegExp(variable), `${variable} 必须在诊断里`);
    assert.match(payload.error ?? "", /CROSSDIVE_HOME/);
    assert.match(payload.error ?? "", /未写入任何文件/);
    assert.equal((payload.error ?? "").includes(external), false, "诊断不得包含路径值");
    assert.deepEqual(snapshot(home), before, `${variable}: 失败前不得有任何写入`);
    assert.deepEqual(readdirSync(external), [], `${variable}: 外部目录不得被写`);
  }
});

test("多个显式目标冲突一次报全，且不留下部分安装", async () => {
  const { home, env } = sandbox();
  const claudeExternal = mkdtempSync(path.join(tmpdir(), "crossdive-external-"));
  const codexExternal = mkdtempSync(path.join(tmpdir(), "crossdive-external-"));
  clearProfileEnv(env);
  env.CLAUDE_CONFIG_DIR = claudeExternal;
  env.CODEX_HOME = codexExternal;
  const before = snapshot(home);
  const run = await runCli(["init", "--target", "claude,codex", "--mcp", "--json"], env);
  assert.equal(run.code, 1, run.all);
  const payload = JSON.parse(run.stdout) as { ok: boolean; error?: string };
  assert.equal(payload.ok, false);
  assert.match(payload.error ?? "", /CLAUDE_CONFIG_DIR/);
  assert.match(payload.error ?? "", /CODEX_HOME/);
  assert.deepEqual(snapshot(home), before, "不得有部分安装");
  assert.deepEqual(readdirSync(claudeExternal), []);
  assert.deepEqual(readdirSync(codexExternal), []);
});

test("显式目标的配置根仍在隔离 HOME 内时照常安装", async () => {
  const cases = [
    { target: "claude", variable: "CLAUDE_CONFIG_DIR", dir: "profile-claude", mcp: ".claude.json", tomllib: false },
    { target: "codex", variable: "CODEX_HOME", dir: "profile-codex", mcp: "config.toml", tomllib: true },
    { target: "workbuddy", variable: "WORKBUDDY_CONFIG_DIR", dir: "profile-workbuddy", mcp: "mcp.json", tomllib: false },
  ] as const;
  for (const c of cases) {
    const { home, env } = sandbox();
    const root = path.join(home, c.dir);
    mkdirSync(root, { recursive: true });
    clearProfileEnv(env);
    env[c.variable] = root;
    const run = await runCli(["init", "--target", c.target, "--mcp", "--json"], env);
    assert.equal(run.code, 0, `${c.target}: ${run.all}`);
    assert.equal(readFileSync(path.join(root, SKILL_FILE), "utf8"), FIXTURE_SKILL);
    if (c.tomllib) {
      assert.match(readFileSync(path.join(root, c.mcp), "utf8"), /\[mcp_servers\.crossdive\]/);
    } else {
      assert.deepEqual(mcpEntry(path.join(root, c.mcp))?.args, [CLI, "mcp"]);
    }
    assert.equal(existsSync(path.join(home, ".claude")), false);
    assert.equal(existsSync(path.join(home, ".codex")), false);
    assert.equal(existsSync(path.join(home, ".workbuddy")), false);
    assert.equal(existsSync(path.join(home, ".workbuddy-ai")), false);
  }
});

test("自动检测仍忽略隔离 HOME 外部的变量且不报错", async () => {
  const { home, env } = sandbox();
  seedHosts(home, [".claude", ".codex"]);
  const external = mkdtempSync(path.join(tmpdir(), "crossdive-external-"));
  clearProfileEnv(env);
  env.CLAUDE_CONFIG_DIR = external;
  const run = await runCli(["init", "--mcp", "--json"], env);
  assert.equal(run.code, 0, run.all);
  const payload = JSON.parse(run.stdout) as { rows: Array<{ key: string; status: string }> };
  assert.ok(payload.rows.some((r) => r.key === "claude" && r.status === "已安装"), JSON.stringify(payload.rows));
  assert.equal(readFileSync(path.join(home, ".claude", SKILL_FILE), "utf8"), FIXTURE_SKILL);
  assert.deepEqual(mcpEntry(path.join(home, ".claude.json"))?.args, [CLI, "mcp"]);
  assert.deepEqual(readdirSync(external), []);
});

test("显式目标不检查未被请求宿主的外部变量", async () => {
  const { home, env } = sandbox();
  const external = mkdtempSync(path.join(tmpdir(), "crossdive-external-"));
  clearProfileEnv(env);
  env.CLAUDE_CONFIG_DIR = external;
  env.WORKBUDDY_CONFIG_DIR = external;
  const run = await runCli(["init", "--target", "codex", "--mcp", "--json"], env);
  assert.equal(run.code, 0, run.all);
  assert.equal(readFileSync(path.join(home, ".codex", SKILL_FILE), "utf8"), FIXTURE_SKILL);
  assert.match(readFileSync(path.join(home, ".codex", "config.toml"), "utf8"), /\[mcp_servers\.crossdive\]/);
  assert.deepEqual(readdirSync(external), []);
});

test("仅传入 home 且未显式设置 CROSSDIVE_HOME 时保持旧的静默隔离", () => {
  const { home } = sandbox();
  const external = mkdtempSync(path.join(tmpdir(), "crossdive-external-"));
  const saved = {
    crossdive: process.env.CROSSDIVE_HOME,
    claude: process.env.CLAUDE_CONFIG_DIR,
    skillsDir: process.env.CROSSDIVE_SKILLS_DIR,
  };
  delete process.env.CROSSDIVE_HOME;
  delete process.env.CROSSDIVE_SKILLS_DIR;
  process.env.CLAUDE_CONFIG_DIR = external;
  try {
    const result = runInit({
      home,
      skillSource: path.join(home, "fixture-SKILL.md"),
      targets: ["claude"],
      noShim: true,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(readFileSync(path.join(home, ".claude", SKILL_FILE), "utf8"), FIXTURE_SKILL);
    assert.deepEqual(readdirSync(external), []);
  } finally {
    const restore = (key: string, value: string | undefined): void => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore("CROSSDIVE_HOME", saved.crossdive);
    restore("CLAUDE_CONFIG_DIR", saved.claude);
    restore("CROSSDIVE_SKILLS_DIR", saved.skillsDir);
  }
});
