/**
 * CLI acceptance tests — parsing, `init`, `doctor`, error codes.
 *
 * Run: node --import tsx --test tests/cli-commands.test.ts（仓库根目录执行）
 *
 * Every child process gets a throwaway HOME (`mkdtemp`) plus `CROSSDIVE_HOME`,
 * so nothing touches the real `~/.codex` or `~/.claude.json`.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { parseArgv } from "../src/cli.js";
import { bareImagePath, writeBareImage } from "../src/cli.js";
import { main, setVoiceTestHooks } from "../src/cli.js";
import type { DeviceDriver, ScreenState } from "../src/contracts.js";
import { DriverRegistry } from "../src/drivers/registry.js";
import { WindowsDriver } from "../src/drivers/windows.js";
import { MACOS_PRIVACY_PANE, runDoctor } from "../src/commands/doctor.js";
import {
  lookupSnapshotElement,
  saveScreenSnapshot,
  readScreenSnapshot, snapshotPath, snapshotDir,
} from "../src/runtime/snapshot-cache.js";

const execFileAsync = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const FIXTURE_SKILL = [
  "---",
  "name: crossdive",
  "description: fixture skill used by the CLI tests",
  "---",
  "",
  "# CrossDive fixture",
  "",
  "用 crossdive 看我屏幕。",
  "",
].join("\n");

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
  all: string;
}

async function runCli(args: string[], env: Record<string, string> = {}): Promise<CliRun> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", ...args],
      {
        cwd: REPO,
        env: { ...process.env, ...env },
        timeout: 60_000,
        maxBuffer: 1 << 22,
      }
    );
    return { code: 0, stdout, stderr, all: stdout + stderr };
  } catch (err) {
    const failure = err as { code?: number | string; stdout?: string; stderr?: string };
    const code = typeof failure.code === "number" ? failure.code : 1;
    const stdout = failure.stdout ?? "";
    const stderr = failure.stderr ?? "";
    return { code, stdout, stderr, all: stdout + stderr };
  }
}

/** Run `main()` in-process (for the injected-registry routing tests). */
async function runMain(argv: string[]): Promise<CliRun> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  // Node's test runner sends binary protocol frames on the same streams.
  // Only capture the CLI's text writes and forward the full binary call unchanged.
  const stdout = process.stdout;
  const stderr = process.stderr;
  const originalOut = stdout.write;
  const originalErr = stderr.write;
  stdout.write = function (chunk: string | Uint8Array, ...rest: unknown[]) {
    if (typeof chunk !== "string") return Reflect.apply(originalOut, stdout, [chunk, ...rest]);
    outChunks.push(chunk);
    return true;
  };
  stderr.write = function (chunk: string | Uint8Array, ...rest: unknown[]) {
    if (typeof chunk !== "string") return Reflect.apply(originalErr, stderr, [chunk, ...rest]);
    errChunks.push(chunk);
    return true;
  };
  try {
    const code = await main(argv);
    const stdoutText = outChunks.join("");
    const stderrText = errChunks.join("");
    return { code, stdout: stdoutText, stderr: stderrText, all: stdoutText + stderrText };
  } finally {
    stdout.write = originalOut;
    stderr.write = originalErr;
    setVoiceTestHooks(null);
  }
}

/** Temp HOME + temp SKILL.md fixture (`CROSSDIVE_SKILL` override). */
function sandbox(extra: Record<string, string> = {}): { home: string; env: Record<string, string> } {
  const home = mkdtempSync(path.join(tmpdir(), "crossdive-cli-"));
  const skill = path.join(home, "fixture-SKILL.md");
  writeFileSync(skill, FIXTURE_SKILL, "utf8");
  return { home, env: { HOME: home, CROSSDIVE_HOME: home, CROSSDIVE_SKILL: skill, ...extra } };
}

function skillFile(home: string, hostDir: string): string {
  return path.join(home, hostDir, "skills", "crossdive", "SKILL.md");
}

/* ------------------------------------------------------------------ *
 * init
 * ------------------------------------------------------------------ */

test("init: 首次安装 + 二次运行全部 已存在（幂等，不重写）", async () => {
  const { home, env } = sandbox();
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  mkdirSync(path.join(home, ".cursor"), { recursive: true });

  const first = await runCli(["init"], env);
  assert.equal(first.code, 0, first.all);
  assert.match(first.stdout, /已安装/);
  assert.ok(existsSync(skillFile(home, ".codex")), "codex SKILL.md 应已写入");
  assert.ok(existsSync(skillFile(home, ".cursor")), "cursor SKILL.md 应已写入");
  assert.equal(readFileSync(skillFile(home, ".codex"), "utf8"), FIXTURE_SKILL);
  assert.equal(existsSync(path.join(home, ".codex", "config.toml")), false);
  assert.equal(existsSync(path.join(home, ".cursor", "mcp.json")), false);
  // 未检测到的宿主保持 跳过
  assert.ok(!existsSync(skillFile(home, ".qoder")), "未存在的宿主目录不应被创建");

  const second = await runCli(["init"], env);
  assert.equal(second.code, 0, second.all);
  assert.match(second.stdout, /已存在/);
  const codexRow = second.stdout.split("\n").find((l) => l.includes("Codex"));
  assert.ok(codexRow && codexRow.includes("已存在"), `二次运行应为 已存在：${codexRow}`);
  assert.ok(!/\|\s*已安装/.test(second.stdout), "二次运行不应出现 已安装");
  assert.equal(readFileSync(skillFile(home, ".codex"), "utf8"), FIXTURE_SKILL);
});

test("init: --target 过滤（单值 / 逗号多选）", async () => {
  const { home, env } = sandbox();

  const single = await runCli(["init", "--target", "codex"], env);
  assert.equal(single.code, 0, single.all);
  assert.ok(existsSync(skillFile(home, ".codex")));
  assert.ok(!existsSync(skillFile(home, ".cursor")));
  assert.ok(!single.stdout.includes("Claude Code"), "未选中的宿主不应出现在表中");

  const multi = await runCli(["init", "--target", "cursor,workbuddy"], env);
  assert.equal(multi.code, 0, multi.all);
  assert.ok(existsSync(skillFile(home, ".cursor")));
  assert.ok(existsSync(skillFile(home, ".workbuddy")));

  const bad = await runCli(["init", "--target", "nosuch"], env);
  assert.equal(bad.code, 2, bad.all);
  assert.match(bad.all, /--target 取值无效/);
});

test("init: 空 --target 不得回退为自动探测或写入任何宿主", async () => {
  const { home, env } = sandbox();
  mkdirSync(path.join(home, ".codex"));
  const before = readdirSync(home, { recursive: true });
  for (const flags of [["--target="], ["--target", ","]]) {
    const run = await runCli(["init", ...flags, "--json"], env);
    assert.equal(run.code, 2, run.all);
    assert.match(JSON.parse(run.stdout).error, /--target/);
    assert.deepEqual(readdirSync(home, { recursive: true }), before);
  }
});

test("init: SKILL.md 源缺失时给待交付提示，不崩", async () => {
  const { home, env } = sandbox();
  const missing = await runCli(["init", "--target", "codex"], {
    ...env,
    CROSSDIVE_SKILL: path.join(home, "nope", "SKILL.md"),
  });
  assert.equal(missing.code, 1, missing.all);
  assert.match(missing.all, /未找到 SKILL\.md 源文件|缺失/);
  assert.ok(!/\n\s+at /.test(missing.all), "不应出现堆栈");
  assert.ok(!existsSync(skillFile(home, ".codex")));
});

test("init: --mcp 写出可解析 JSON，保留既有 server，重复跑字节一致", async () => {
  const { home, env } = sandbox();
  // MCP only writes hosts that were detected/selected, and `~/.claude.json` needs
  // `~/.claude` to exist — so create both, then install everywhere with `--all`.
  mkdirSync(path.join(home, ".claude"), { recursive: true });
  const cursorCfg = path.join(home, ".cursor", "mcp.json");
  mkdirSync(path.dirname(cursorCfg), { recursive: true });
  writeFileSync(cursorCfg, JSON.stringify({ mcpServers: { other: { command: "x" } } }, null, 2));

  const first = await runCli(["init", "--all", "--mcp"], env);
  assert.equal(first.code, 0, first.all);

  const cursorJson = JSON.parse(readFileSync(cursorCfg, "utf8")) as {
    mcpServers: Record<string, { command?: string; args?: string[] }>;
  };
  assert.deepEqual(Object.keys(cursorJson.mcpServers).sort(), ["crossdive", "other"]);
  assert.equal(cursorJson.mcpServers.crossdive.command, process.execPath);
  assert.deepEqual(cursorJson.mcpServers.crossdive.args, [path.join(REPO, "dist", "src", "cli.js"), "mcp"]);

  const claudeCfg = path.join(home, ".claude.json");
  const claudeJson = JSON.parse(readFileSync(claudeCfg, "utf8")) as {
    mcpServers: Record<string, unknown>;
  };
  assert.ok(claudeJson.mcpServers.crossdive, "~/.claude.json 应含 crossdive 条目");

  const before = readFileSync(cursorCfg, "utf8");
  const second = await runCli(["init", "--all", "--mcp"], env);
  assert.equal(second.code, 0, second.all);
  assert.equal(readFileSync(cursorCfg, "utf8"), before, "重复跑不应改写/追加");
  assert.match(second.stdout, /已存在/);
});

test("init: --mcp 遇到坏 JSON 绝不覆盖（skipped，不写不备份）", async () => {
  const { home, env } = sandbox();
  mkdirSync(path.join(home, ".claude"), { recursive: true });
  const claudeCfg = path.join(home, ".claude.json");
  const broken = "{ this is not json ";
  writeFileSync(claudeCfg, broken);

  const run = await runCli(["init", "--all", "--mcp", "--json"], env);
  assert.equal(run.code, 1, run.all);
  assert.equal(readFileSync(claudeCfg, "utf8"), broken, "坏 JSON 必须原样保留");
  const backups = readdirSync(home).filter((f) => f.includes(".bak-"));
  assert.deepEqual(backups, [], "坏 JSON 不该产生备份（压根没写）");

  const payload = JSON.parse(run.stdout.trim()) as {
    ok: boolean;
    mcpRows: Array<{ host: string; status: string; detail?: string }>;
  };
  assert.equal(payload.ok, false);
  const claudeRow = payload.mcpRows.find((r) => /Claude Code/.test(r.host));
  assert.ok(claudeRow, `mcpRows 应含 Claude Code，实际 ${JSON.stringify(payload.mcpRows)}`);
  assert.equal(claudeRow.status, "skipped");
  assert.match(String(claudeRow.detail), /mcpServers|手写|JSON/);

  // 合法 JSON：正常 merge，并且写前留备份
  writeFileSync(claudeCfg, '{ "keep": true }\n');
  const again = await runCli(["init", "--all", "--mcp"], env);
  assert.equal(again.code, 0, again.all);
  const merged = JSON.parse(readFileSync(claudeCfg, "utf8")) as {
    keep?: boolean;
    mcpServers: Record<string, unknown>;
  };
  assert.equal(merged.keep, true, "别人的键要保留");
  assert.ok(merged.mcpServers.crossdive, "crossdive 条目要写进去");
  const goodBackups = readdirSync(home).filter((f) => f.startsWith(".claude.json") && f.includes(".bak-"));
  assert.equal(goodBackups.length, 1, `应有 1 份备份，实际 ${goodBackups.join(",")}`);
});

test("init --json: 单行 JSON 且 rows/status 字段齐全", async () => {
  const { env } = sandbox();
  const run = await runCli(["init", "--target", "codex", "--json"], env);
  assert.equal(run.code, 0, run.all);
  assert.equal(run.stdout.trim().split("\n").length, 1, "JSON 必须是单行");
  const payload = JSON.parse(run.stdout.trim()) as {
    ok: boolean;
    rows: Array<{ host: string; path: string; status: string }>;
    mcpRows: unknown[];
    shim: { path: string };
    nextLine: string;
  };
  assert.equal(payload.ok, true);
  assert.equal(payload.rows.length, 1);
  assert.equal(payload.rows[0].status, "已安装");
  assert.deepEqual(payload.mcpRows, []);
  assert.ok(path.isAbsolute(payload.shim.path) && existsSync(payload.shim.path));
  assert.match(payload.nextLine, /尚未验证读屏/);
  assert.match(payload.nextLine, /screen --device desktop --json/);
  assert.doesNotMatch(payload.nextLine, /doctor|npx/);
});

test("permissions: --only 传递单项权限，空值不能退回全量检查", async () => {
  const { env } = sandbox();
  const check = await runCli(["permissions", "--check", "--only", "accessibility", "--json"], env);
  const result = JSON.parse(check.stdout);
  assert.equal(result.exitCode, check.code);
  if (process.platform === "darwin" && check.code === 1) {
    assert.match(result.error, /accessibility/);
    assert.deepEqual(result.items, []);
  } else if (process.platform === "darwin") {
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].id, "accessibility");
    assert.equal(check.code, result.items[0].ok ? 0 : 2);
  } else if (process.platform === "win32") {
    const codes = new Map([["available", 0], ["permission-denied", 2], ["unavailable", 1]]);
    assert.equal(check.code, codes.get(result.windowsAccess.status));
    assert.equal(result.ok, check.code === 0);
    assert.deepEqual(result.items, []);
  } else {
    assert.equal(check.code, 0);
    assert.deepEqual(result.items, []);
  }
  const run = await runCli(["permissions", "--check", "--only=", "--json"], env);
  assert.notEqual(run.code, 0, run.all);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, false);
  assert.match(report.error, /--only/);
  assert.deepEqual(report.items, []);
});

/* ------------------------------------------------------------------ *
 * doctor
 * ------------------------------------------------------------------ */

test("doctor --json: 单行 JSON，4 项检查字段齐全", async () => {
  const { env } = sandbox();
  const run = await runCli(["doctor", "--json"], env);
  assert.equal(run.stdout.trim().split("\n").length, 1, "JSON 必须是单行");
  const report = JSON.parse(run.stdout.trim()) as {
    ok: boolean;
    checks: Array<{ id: string; title: string; ok: boolean; detail: string; fix?: string }>;
  };
  assert.equal(typeof report.ok, "boolean");
  assert.ok(Array.isArray(report.checks));
  // 4 项必需检查 + 第 5 项「语音/ASR（可选）」+ 第 6 项「互通/LAN（可选）」，
  // ok 与退出码仍只看前 4 项（W5B）。
  assert.equal(report.checks.length, 6);
  assert.deepEqual(
    report.checks.map((c) => c.id),
    ["desktop", "android", "model", "skills", "voice", "connectivity"]
  );
  for (const check of report.checks) {
    assert.equal(typeof check.title, "string");
    assert.ok(check.title.length > 0);
    assert.equal(typeof check.ok, "boolean");
    assert.equal(typeof check.detail, "string");
    assert.ok(check.detail.length > 0);
    if (!check.ok) assert.equal(typeof check.fix, "string", `${check.id} 失败时必须有 fix`);
  }
  assert.equal(run.code, report.ok ? 0 : 1, "退出码必须与 report.ok 一致");
});

test("doctor: 失败项打印 一行提示 + 可复制修复命令，且无堆栈", async () => {
  const { env } = sandbox();
  const run = await runCli(["doctor"], env);
  assert.ok(run.code === 0 || run.code === 1);
  assert.match(run.stdout, /CrossDive 体检/);
  assert.match(run.stdout, /→ crossdive init --all|→ npm i -g crossdive/);
  assert.ok(!/\n\s+at /.test(run.all), "不应出现堆栈");
});

/* ------------------------------------------------------------------ *
 * 参数解析
 * ------------------------------------------------------------------ */

test("parseArgv: --flag=value / 布尔开关 / -- 位置参数", () => {
  const parsed = parseArgv(["screen", "--device=android", "--json", "--", "extra"]);
  assert.equal(parsed.command, "screen");
  assert.equal(parsed.flags.device, "android");
  assert.equal(parsed.flags.json, true);
  assert.deepEqual(parsed.args, ["extra"]);

  const click = parseArgv(["click", "--x=500", "--y", "500", "--double"]);
  assert.equal(click.flags.x, "500");
  assert.equal(click.flags.y, "500");
  assert.equal(click.flags.double, true);

  const image = parseArgv(["screen", "--image", "--json"]);
  assert.equal(image.flags.image, true, "裸 --image 不带路径");
  const imagePath = parseArgv(["screen", "--image", "/tmp/a.jpg"]);
  assert.equal(imagePath.flags.image, "/tmp/a.jpg");

  assert.throws(() => parseArgv(["screen", "--device"]), /缺少值/);
  assert.throws(() => parseArgv(["screen", "--nope"]), /未知参数/);
  assert.throws(() => parseArgv(["--json=maybe"]), /开关/);
  assert.equal(parseArgv(["-h"]).help, true);
  assert.equal(parseArgv(["-v"]).version, true);
});

test("CLI: 缺参数 / 越界坐标 → exit 2", async () => {
  const { env } = sandbox();
  const missing = await runCli(["screen", "--device"], env);
  assert.equal(missing.code, 2, missing.all);
  assert.match(missing.all, /缺少值/);

  const mixed = await runCli(["click", "--x", "500"], env);
  assert.equal(mixed.code, 2, mixed.all);
  assert.match(mixed.all, /--x 与 --y 必须同时给出/);

  const outOfRange = await runCli(["click", "--x", "1500", "--y", "500"], env);
  assert.equal(outOfRange.code, 2, outOfRange.all);
  assert.match(outOfRange.all, /需 ≤ 1000/);

  const badDevice = await runCli(["screen", "--device", "ios"], env);
  assert.equal(badDevice.code, 2, badDevice.all);
  assert.match(badDevice.all, /--device 取值无效/);
});

test("CLI: --flag=value 生效（走到运行时分支 = 1，而非参数错误 2）", async () => {
  const { env } = sandbox();
  const run = await runCli(["screen", "--device=android", "--json"], env);
  assert.equal(run.code, 1, run.all);
  const payload = JSON.parse(run.stdout.trim()) as { ok: boolean; error: string; fix: string };
  assert.equal(payload.ok, false);
  assert.match(payload.error, /Android 驱动未注册|没有在线的 Android 设备/);
  assert.match(payload.fix, /crossdive/);
});

/* ------------------------------------------------------------------ *
 * 路由与无驱动降级
 * ------------------------------------------------------------------ */

test("CLI: 缺少命令、帮助和版本都遵守 --json 单行输出约定", async () => {
  for (const args of [[], ["apps", "--help"], ["help", "apps"], ["--version"], ["version"]]) {
    const result = await runCli([...args, "--json"], {});
    assert.equal(result.code, args.length ? 0 : 2);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.trim().split("\n").length, 1);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, args.length > 0);
    if (!args.length) assert.match(payload.error, /缺少子命令/);
    else if (args[0].endsWith("version")) assert.match(payload.version, /^\d+\.\d+\.\d+$/);
    else assert.match(payload.help, /crossdive apps/);
  }
});

test("CLI: 未知命令 exit 2，--help/--version exit 0", async () => {
  const { env } = sandbox();
  const unknown = await runCli(["nosuchcmd"], env);
  assert.equal(unknown.code, 2, unknown.all);
  assert.match(unknown.all, /未知命令/);
  assert.match(unknown.all, /init \[--all\].*--target/);

  const noArgs = await runCli([], env);
  assert.equal(noArgs.code, 2, noArgs.all);

  const help = await runCli(["--help"], env);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /init \[--all\].*--target/);
  assert.match(help.stdout, /phone bg/);
  assert.match(help.stdout, /--only/);
  assert.doesNotMatch(help.stdout, /npx -y crossdive/);

  const version = await runCli(["--version"], env);
  assert.equal(version.code, 0);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test("CLI: 无桌面驱动时 screen/overlay/devices 给中文提示 + fix，不崩栈", async () => {
  // The registry registers a desktop driver per platform; CROSSDIVE_PLATFORM pins a
  // platform without one so the graceful-degradation path stays covered.
  const { env } = sandbox({ CROSSDIVE_PLATFORM: "sunos" });
  for (const args of [["screen"], ["overlay", "hide"], ["devices"]]) {
    const run = await runCli(args, env);
    assert.equal(run.code, 1, `${args.join(" ")} → ${run.all}`);
    assert.match(run.all, /没有可用的桌面驱动|没有在线设备|sunos/, `${args.join(" ")} 应提示平台没有可用驱动`);
    assert.match(run.all, /→ crossdive doctor|crossdive phone connect/);
    assert.ok(!/\n\s+at /.test(run.all), `${args.join(" ")} 不应出现堆栈`);
  }
});

test("screen --device desktop --json: 无桌面驱动时返回 unavailable", async () => {
  const { env } = sandbox({ CROSSDIVE_PLATFORM: "sunos" });
  const run = await runCli(["screen", "--device", "desktop", "--json"], env);
  assert.equal(run.code, 1, run.all);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.readStatus, "unavailable");
  assert.match(report.error, /没有可用的桌面驱动|sunos/);
});

/** Desktop driver whose every entry point is counted; the read throws like a failed helper boot. */
function desktopReadFixture(deviceId?: string): { driver: DeviceDriver; calls: string[]; readIds: string[] } {
  const calls: string[] = [];
  const readIds: string[] = [];
  const driver = {
    kind: "desktop" as const,
    ...(deviceId === undefined ? {} : { deviceId }),
    async listDevices() {
      calls.push("listDevices");
      throw new Error("fixture: desktop 路由不应探测设备");
    },
    async getScreenState(readId: string): Promise<ScreenState> {
      calls.push("getScreenState");
      readIds.push(readId);
      throw new Error("helper_unavailable: helpers/win-helper.ps1 not found");
    },
    async takeScreenshot() {
      throw new Error("fixture: takeScreenshot 不应被 screen 调用");
    },
    async click() {
      throw new Error("fixture: click 不应被 screen 调用");
    },
    async typeText() {
      throw new Error("fixture: typeText 不应被 screen 调用");
    },
    async keyPress() {
      throw new Error("fixture: keyPress 不应被 screen 调用");
    },
    async scroll() {
      throw new Error("fixture: scroll 不应被 screen 调用");
    },
  };
  return { driver: driver as unknown as DeviceDriver, calls, readIds };
}

test("screen: 桌面读取不先探测设备，失败时只读一次并保留真实错误", async () => {
  const { home } = sandbox();
  const previousHome = process.env.CROSSDIVE_HOME;
  const previousPlatform = process.env.CROSSDIVE_PLATFORM;
  process.env.CROSSDIVE_HOME = home;
  try {
    process.env.CROSSDIVE_PLATFORM = "win32";
    const withId = desktopReadFixture("desktop:fixture");
    const registry = new DriverRegistry();
    registry.register(withId.driver, "windows", 10);
    setVoiceTestHooks({ createRegistry: async () => registry });
    const run = await runMain(["screen", "--device", "desktop", "--json"]);

    assert.equal(run.code, 1, run.all);
    assert.deepEqual(withId.calls, ["getScreenState"], "桌面路由不得调用 listDevices 探测");
    assert.deepEqual(withId.readIds, ["desktop:fixture"], "必须使用驱动公开的稳定 ID");
    const payload = JSON.parse(run.stdout.trim()) as {
      ok: boolean;
      readStatus: string;
      error: string;
      fix: string;
    };
    assert.equal(payload.ok, false);
    assert.equal(payload.readStatus, "unavailable");
    assert.match(payload.error, /helpers\/win-helper\.ps1 not found/, "首次失败的真实错误必须原样透出");
    assert.equal(payload.fix, "crossdive doctor");
    assert.doesNotMatch(payload.fix, /permission/i, "非权限失败不得引导去授权");

    process.env.CROSSDIVE_PLATFORM = "darwin";
    const legacy = desktopReadFixture();
    const legacyRegistry = new DriverRegistry();
    legacyRegistry.register(legacy.driver, "macos", 10);
    setVoiceTestHooks({ createRegistry: async () => legacyRegistry });
    const legacyRun = await runMain(["screen", "--device", "desktop", "--json"]);
    assert.equal(legacyRun.code, 1, legacyRun.all);
    assert.deepEqual(legacy.calls, ["getScreenState"], "无公开 ID 的驱动同样不得先探测");
    assert.deepEqual(legacy.readIds, ["desktop"], "macOS 等驱动沿用 desktop");

    process.env.CROSSDIVE_PLATFORM = "win32";
    const windows = new WindowsDriver({
      launch: { command: process.execPath, args: [path.join(REPO, "tests/fixtures/fake-win-helper.mjs")] },
    });
    let probes = 0;
    windows.listDevices = async () => { probes++; return []; };
    const windowsRegistry = new DriverRegistry();
    windowsRegistry.register(windows, "windows", 10);
    setVoiceTestHooks({ createRegistry: async () => windowsRegistry });
    const windowsRun = await runMain(["screen", "--device", "desktop", "--json"]);
    assert.equal(windowsRun.code, 0, windowsRun.all);
    assert.equal(probes, 0);
    assert.equal(JSON.parse(windowsRun.stdout).deviceId, "desktop:windows");
    assert.equal(readScreenSnapshot("desktop", windows.deviceId)?.deviceId, windows.deviceId);
  } finally {
    setVoiceTestHooks(null);
    if (previousHome === undefined) delete process.env.CROSSDIVE_HOME;
    else process.env.CROSSDIVE_HOME = previousHome;
    if (previousPlatform === undefined) delete process.env.CROSSDIVE_PLATFORM;
    else process.env.CROSSDIVE_PLATFORM = previousPlatform;
  }
});

test("CLI: demo 在无驱动时降级输出 doctor 摘要且 exit 0", async () => {
  const { env } = sandbox({ CROSSDIVE_PLATFORM: "sunos" });
  const run = await runCli(["demo"], env);
  assert.equal(run.code, 0, run.all);
  assert.match(run.stdout, /没有可用的桌面驱动/);
  assert.match(run.stdout, /体检 \d\/4 通过/);
});

/* ------------------------------------------------------------------ *
 * P0-1 — 跨进程 `click --id`（磁盘快照）
 * ------------------------------------------------------------------ */

function fixtureScreen(kind: "desktop" | "android", deviceId: string): ScreenState {
  return {
    deviceId,
    kind,
    activeApp: "Finder",
    width: 1440,
    height: 900,
    elements: [
      {
        id: 1,
        role: "AXButton",
        label: "保存",
        x: 321,
        y: 654,
        bounds: [300, 640, 342, 668],
        clickable: true,
      },
      {
        id: 2,
        role: "AXButton",
        label: "取消",
        x: 210,
        y: 654,
        bounds: [180, 640, 240, 668],
      },
    ],
    elementSummary: '[1] AXButton "保存" @(321,654)\n[2] AXButton "取消" @(210,654)',
  };
}

test("snapshot-cache: 只允许同一具体设备，失败后清空，不落盘截图、预览地址和控件值", () => {
  const { home } = sandbox();
  const previous = process.env.CROSSDIVE_HOME;
  process.env.CROSSDIVE_HOME = home;
  try {
    const id = "android:phone:5555";
    const state = { ...fixtureScreen("android", id), displayId: 7, screenshotBase64: "image-marker", previewUrl: "secret-marker" };
    state.elements[0].value = "input-marker";
    saveScreenSnapshot("android", id, state);
    assert.equal(lookupSnapshotElement("android", id, 1)?.label, "保存");
    assert.equal(lookupSnapshotElement("android", "android", 1), undefined);
    assert.equal(lookupSnapshotElement("android", "android:phone-5555", 1), undefined);
    assert.equal(lookupSnapshotElement("android", id, 1, -1), undefined);
    const file = snapshotPath("android", id);
    assert.doesNotMatch(readFileSync(file, "utf8"), /image-marker|secret-marker|input-marker/);
    assert.equal(readScreenSnapshot("android", id)?.displayId, 7);
    const win = { ...fixtureScreen("desktop", "desktop:windows"), windowId: "1:2", focusId: "42.123" };
    win.elements[0].value = "private-input";
    saveScreenSnapshot("desktop", win.deviceId, win);
    assert.equal(readScreenSnapshot("desktop", win.deviceId)?.focusId, "42.123");
    assert.doesNotMatch(readFileSync(snapshotPath("desktop", win.deviceId), "utf8"), /private-input/);
    const other = "android:phone-5555";
    const otherState = fixtureScreen("android", other);
    otherState.elements[0].label = "other";
    saveScreenSnapshot("android", other, otherState);
    assert.equal(lookupSnapshotElement("android", id, 1)?.label, "保存");
    saveScreenSnapshot("android", id, { ...state, note: "unavailable: disconnected" });
    assert.equal(existsSync(file), false);
    assert.equal(lookupSnapshotElement("android", other, 1)?.label, "other");
    writeFileSync(file, "{ broken");
    assert.equal(readScreenSnapshot("android", id), undefined);
  } finally {
    if (previous === undefined) delete process.env.CROSSDIVE_HOME;
    else process.env.CROSSDIVE_HOME = previous;
  }
});

test("click --id: 驱动不可用时不能借其他桌面的缓存点击，禁止混用坐标和编号", async () => {
  const { env } = sandbox({ CROSSDIVE_PLATFORM: "sunos" });
  const miss = await runCli(["click", "--id", "99"], env);
  assert.equal(miss.code, 1, miss.all);
  assert.match(miss.all, /没有可用的桌面驱动/);
  const mixed = await runCli(["click", "--id", "1", "--x", "20", "--y", "10"], env);
  assert.equal(mixed.code, 2, mixed.all);
  assert.match(mixed.all, /不能同时使用/);
});

/* ------------------------------------------------------------------ *
 * P1-4 — 裸 `--image` 落盘
 * ------------------------------------------------------------------ */

test("screen 裸 --image: 自动写 /tmp/crossdive-screen-*.jpg 并回填 screenshotPath", () => {
  const state = fixtureScreen("desktop", "desktop:macos");
  state.screenshotBase64 = Buffer.from("jpeg-fixture-bytes").toString("base64");
  state.screenshotMime = "image/jpeg";

  assert.equal(writeBareImage(state), state.screenshotPath);
  assert.ok(state.screenshotPath, "应回填 screenshotPath");
  assert.match(state.screenshotPath!, /crossdive-screen-\d+\.jpg$/);
  assert.ok(state.screenshotPath!.startsWith(tmpdir()), `应落在临时目录：${state.screenshotPath}`);
  assert.equal(readFileSync(state.screenshotPath!, "utf8"), "jpeg-fixture-bytes");
  assert.equal(path.dirname(state.screenshotPath!), path.dirname(bareImagePath()));

  // 没有内联图片时不产生文件
  const noImage: ScreenState = { ...fixtureScreen("desktop", "desktop:macos") };
  assert.equal(writeBareImage(noImage), undefined);
  assert.equal(noImage.screenshotPath, undefined);
});

/* ------------------------------------------------------------------ *
 * P0-4 — doctor 权限真检（注入 mock driver，不依赖本机权限）
 * ------------------------------------------------------------------ */

function mockDesktopDriver(
  checkPermissions?: () => Promise<{ accessibility: boolean; screenRecording: boolean; hints?: string[] }>
): DeviceDriver & { calls: number } {
  const driver = {
    kind: "desktop" as const,
    calls: 0,
    async listDevices() {
      return [];
    },
    async getScreenState(): Promise<ScreenState> {
      throw new Error("fixture: getScreenState 不应被 doctor 调用");
    },
    async takeScreenshot() {
      throw new Error("fixture: takeScreenshot 不应被 doctor 调用");
    },
    async click() {
      return { ok: true, deviceId: "desktop", action: "click", message: "fixture" };
    },
    async typeText() {
      return { ok: true, deviceId: "desktop", action: "type", message: "fixture" };
    },
    async keyPress() {
      return { ok: true, deviceId: "desktop", action: "key", message: "fixture" };
    },
    async scroll() {
      return { ok: true, deviceId: "desktop", action: "scroll", message: "fixture" };
    },
  } as DeviceDriver & { calls: number };

  if (checkPermissions) {
    (driver as DeviceDriver & { checkPermissions?: typeof checkPermissions }).checkPermissions = async () => {
      driver.calls += 1;
      return checkPermissions();
    };
  }
  return driver;
}

test("doctor --json: 驱动报缺权限时 desktop 项 ok:false 且 fix 指向系统设置", async () => {
  const { home } = sandbox();
  const report = await runDoctor({
    offline: true,
    home,
    platform: "darwin",
    desktopDriver: mockDesktopDriver(async () => ({ accessibility: false, screenRecording: true })),
  });
  const desktop = report.checks.find((c) => c.id === "desktop");
  assert.ok(desktop, "必须有 desktop 项");
  assert.equal(desktop.ok, false, "缺辅助功能权限时 desktop 项必须失败");
  assert.equal(desktop.fix, MACOS_PRIVACY_PANE);
  assert.match(desktop.fix!, /x-apple\.systempreferences/);
  assert.match(desktop.detail, /辅助功能/);
  assert.match(desktop.detail, /录屏/);
  assert.match(desktop.detail, /缺少：辅助功能 Accessibility/);
  assert.equal(report.ok, false);

  // 驱动给了 hints 时优先用 hints[0]
  const hinted = await runDoctor({
    offline: true,
    home,
    platform: "darwin",
    desktopDriver: mockDesktopDriver(async () => ({
      accessibility: true,
      screenRecording: false,
      hints: ['open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"'],
    })),
  });
  const hintedDesktop = hinted.checks[0];
  assert.equal(hintedDesktop.ok, false);
  assert.match(hintedDesktop.fix!, /x-apple\.systempreferences/);
  assert.match(hintedDesktop.fix!, /Privacy_ScreenCapture/);

  // 两项都授权 + clang 不可用之外的正常情况：ok 由权限决定
  const granted = await runDoctor({
    offline: true,
    home,
    platform: "darwin",
    desktopDriver: mockDesktopDriver(async () => ({ accessibility: true, screenRecording: true })),
  });
  assert.equal(granted.checks[0].detail.includes("缺少："), false);
});

test("doctor: 非 darwin 平台不调用 checkPermissions", async () => {
  const { home } = sandbox();
  const driver = mockDesktopDriver(async () => ({ accessibility: false, screenRecording: false }));
  const report = await runDoctor({ offline: true, home, platform: "linux", desktopDriver: driver });
  assert.equal(driver.calls, 0, "非 darwin 平台不应探测 macOS 权限");
  assert.equal(report.checks[0].id, "desktop");
});
