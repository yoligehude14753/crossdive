/**
 * `crossdive apps` + 三个新命令的路由测试。
 *
 * Run: node --import tsx --test tests/cli-apps.test.ts
 *
 * 手册目录用 `CROSSDIVE_APPS_DIR` 指到临时目录，仓库里真实的
 * `skills/crossdive/apps/` 有没有 md 都不影响本文件。
 * `permissions` / `uninstall` 的实现归 Worker B / A：桩还在抛 "not implemented"
 * 时本文件断言「exit 1 + 人类可读提示、无堆栈」；他们落地后自然变绿。
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { translateRunFailure, USAGE } from "../src/cli.js";
import type { RunResult } from "../src/agent/loop.js";

const execFileAsync = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const WECHAT = [
  "---",
  "id: wechat",
  "name: 微信",
  "platform: android",
  "package: com.tencent.mm",
  "tree: node",
  "opens:",
  "  - 发消息",
  "  - 转账",
  "dock:",
  "  - 聊天",
  "  - 通讯录",
  "---",
  "",
  "# 微信（Android）",
  "",
  "1. `crossdive screen` 读树，找「聊天」tab。",
  "2. 发消息前先问用户。",
  "",
].join("\n");

const NOTES = [
  "---",
  "id: notes",
  "name: 备忘录",
  "platform: desktop",
  "tree: shot",
  "opens: [新建笔记, 导出为 PDF]",
  "---",
  "",
  "# 备忘录（桌面）",
  "",
  "截图模式：用 --x/--y 点，--label 写意图。",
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
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
      all: (failure.stdout ?? "") + (failure.stderr ?? ""),
    };
  }
}

/** 临时手册目录：两本手册（块状 list + 行内 list 各一）。 */
function bookDir(files: Record<string, string> = { "wechat.md": WECHAT, "notes.md": NOTES }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "crossdive-apps-"));
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), body, "utf8");
  return dir;
}

function noStack(run: CliRun, label: string): void {
  assert.ok(!/\n\s+at /.test(run.all), `${label} 不应出现堆栈: ${run.all}`);
}

/* ------------------------------------------------------------------ *
 * apps
 * ------------------------------------------------------------------ */

test("apps: 无参列出表格，含 id/平台/点法/对外动作数 + 详情提示", async () => {
  const dir = bookDir();
  const run = await runCli(["apps"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(run.code, 0, run.all);
  assert.match(run.stdout, /id\s*\|\s*name\s*\|\s*platform\s*\|\s*tree\s*\|\s*能做什么/);
  assert.match(run.stdout, /wechat/);
  assert.match(run.stdout, /微信/);
  assert.match(run.stdout, /android/);
  assert.match(run.stdout, /notes/);
  assert.match(run.stdout, /shot/);
  assert.match(run.stdout, /2 个对外动作/);
  assert.match(run.stdout, /crossdive apps <id>/);
  assert.equal(run.stderr, "");
});

test("apps <id>: 打印正文，YAML 头被去掉", async () => {
  const dir = bookDir();
  const run = await runCli(["apps", "wechat"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(run.code, 0, run.all);
  assert.match(run.stdout, /# 微信（Android）/);
  assert.match(run.stdout, /发消息前先问用户/);
  assert.ok(!run.stdout.includes("opens:"), "YAML 头必须被剥掉");
  assert.ok(!/^---/m.test(run.stdout), "不该残留 front matter 分隔线");
  assert.ok(!run.stdout.includes("com.tencent.mm"), "package 属于头部字段，不进正文");
});

test("apps <name>: 也认中文 name，大小写不敏感", async () => {
  const dir = bookDir();
  const byName = await runCli(["apps", "备忘"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(byName.code, 1, "部分名字不算命中");
  const partial = await runCli(["apps", "备忘录"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(partial.code, 0, partial.all);
  assert.match(partial.stdout, /截图模式/);
  const upper = await runCli(["apps", "WECHAT"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(upper.code, 0, upper.all);
});

test("apps <id> 找不到: exit 1 + 「→ crossdive apps」+ 可用 id 列表", async () => {
  const dir = bookDir();
  const run = await runCli(["apps", "nope"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(run.code, 1, run.all);
  assert.match(run.stderr, /没有名为 "nope" 的 App 手册/);
  assert.match(run.stderr, /可用: notes, wechat/);
  assert.match(run.stderr, /→ crossdive apps/);
  noStack(run, "apps nope");
});

test("apps 目录为空: 给中文提示，不崩", async () => {
  const dir = bookDir({});
  const run = await runCli(["apps"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(run.code, 0, run.all);
  assert.match(run.stdout, /没有找到 App 手册/);
  noStack(run, "apps(empty)");
});

test("apps --json: 单行对象，字段齐全，selected 只出现在详情", async () => {
  const dir = bookDir();
  const list = await runCli(["apps", "--json"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(list.code, 0, list.all);
  assert.equal(list.stdout.trim().split("\n").length, 1, "必须是单行 JSON");
  const payload = JSON.parse(list.stdout) as {
    ok: boolean;
    apps: Array<Record<string, unknown>>;
    selected?: unknown;
  };
  assert.equal(payload.ok, true);
  assert.equal(payload.apps.length, 2);
  assert.equal(payload.selected, undefined);
  const wechat = payload.apps.find((a) => a.id === "wechat")!;
  assert.equal(wechat.name, "微信");
  assert.equal(wechat.platform, "android");
  assert.equal(wechat.package, "com.tencent.mm");
  assert.equal(wechat.tree, "node");
  assert.deepEqual(wechat.opens, ["发消息", "转账"]);
  assert.deepEqual(wechat.dock, ["聊天", "通讯录"]);
  assert.equal(typeof wechat.path, "string");
  assert.ok(String(wechat.path).endsWith("wechat.md"));
  const notes = payload.apps.find((a) => a.id === "notes")!;
  assert.deepEqual(notes.opens, ["新建笔记", "导出为 PDF"], "行内 list 也要解析");

  const detail = await runCli(["apps", "wechat", "--json"], { CROSSDIVE_APPS_DIR: dir });
  const selected = JSON.parse(detail.stdout) as { ok: boolean; selected?: Record<string, unknown> };
  assert.equal(selected.ok, true);
  assert.equal(selected.selected?.id, "wechat");

  const missing = await runCli(["apps", "nope", "--json"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(missing.code, 1, missing.all);
  const missingPayload = JSON.parse(missing.stdout) as { ok: boolean; error: string; fix: string };
  assert.equal(missingPayload.ok, false);
  assert.match(missingPayload.error, /没有名为/);
  assert.match(missingPayload.fix, /crossdive apps/);
});

/* ------------------------------------------------------------------ *
 * 路由 / help / flag 白名单
 * ------------------------------------------------------------------ */

test("permissions 与 uninstall: 路由能到达（桩是 exit 1 + 人话，落地后是 exit 0）", async () => {
  const dir = bookDir();
  // Uninstall really deletes things: pin HOME so a test run can never touch the
  // developer's own ~/.claude.json / skills.
  const home = mkdtempSync(path.join(tmpdir(), "crossdive-apps-home-"));
  for (const args of [
    ["permissions"],
    ["permissions", "--check"],
    ["permissions", "--open", "accessibility"],
    ["uninstall"],
    ["uninstall", "--dry-run"],
  ]) {
    const run = await runCli(args, { CROSSDIVE_APPS_DIR: dir, HOME: home, CROSSDIVE_HOME: home });
    assert.notEqual(run.code, 2, `${args.join(" ")} 不该是参数错误: ${run.all}`);
    assert.ok(run.code === 0 || run.code === 1, `${args.join(" ")} exit=${run.code}`);
    noStack(run, args.join(" "));
    if (run.code === 1) {
      assert.match(run.all, /权限|卸载|not implemented/, `${args.join(" ")} 需要人类可读提示`);
      assert.match(run.all, /→ /, `${args.join(" ")} 失败必须带一条 fix`);
    }
  }
  // --json 变体同样不能是参数错误
  for (const args of [["permissions", "--json"], ["uninstall", "--json", "--dry-run"]]) {
    const run = await runCli(args, { CROSSDIVE_APPS_DIR: dir, HOME: home, CROSSDIVE_HOME: home });
    assert.notEqual(run.code, 2, `${args.join(" ")}: ${run.all}`);
    noStack(run, args.join(" "));
  }
});

test("新 flag 都在白名单: --check / --open / --dry-run / --name 不被判未知参数", async () => {
  const dir = bookDir();
  const named = await runCli(["apps", "--name", "notes"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(named.code, 0, named.all);
  assert.match(named.stdout, /截图模式/);
  const run = await runCli(["permissions", "--check", "--open", "speech-recognition"], {
    CROSSDIVE_APPS_DIR: dir,
  });
  assert.ok(!/未知参数/.test(run.all), run.all);
  const un = await runCli(["uninstall", "--dry-run"], { CROSSDIVE_APPS_DIR: dir });
  assert.ok(!/未知参数/.test(un.all), un.all);
});

test("未知命令 / 多余位置参数: exit 2", async () => {
  const dir = bookDir();
  const unknown = await runCli(["nosuchcmd"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(unknown.code, 2, unknown.all);
  assert.match(unknown.all, /未知命令/);
  assert.match(unknown.all, /init \[--all\].*--target/, "未知命令后仍打印完整用法");

  const extra = await runCli(["apps", "wechat", "notes"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(extra.code, 2, extra.all);
  assert.match(extra.all, /最多接受 1 个位置参数/);
  assert.match(extra.all, /→ crossdive apps wechat/);

  const posPermissions = await runCli(["permissions", "accessibility"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(posPermissions.code, 2, posPermissions.all);
});

test("help: 三个新命令都在 --help 里，各自也有 --help 段落", async () => {
  const dir = bookDir();
  const help = await runCli(["--help"], { CROSSDIVE_APPS_DIR: dir });
  assert.equal(help.code, 0, help.all);
  assert.match(help.stdout, /apps \[<id>\] \[--json\]/);
  assert.match(help.stdout, /permissions \[--check\] \[--only <id>\] \[--open <id>\] \[--json\]/);
  assert.match(help.stdout, /uninstall \[--skills-dir <绝对目录>\] \[--dry-run\] \[--json\]/);
  assert.match(help.stdout, /shim\.path/);
  assert.doesNotMatch(help.stdout, /npx -y crossdive/);
  assert.match(help.stdout, /apps <id>/, "help 要提到 apps 详情用法");

  for (const cmd of ["apps", "permissions", "uninstall"]) {
    const section = await runCli([cmd, "--help"], { CROSSDIVE_APPS_DIR: dir });
    assert.equal(section.code, 0, section.all);
    assert.match(section.stdout, new RegExp(`crossdive ${cmd}`), `${cmd} --help 要有自己那段`);
    assert.match(section.stdout, /--json/);
  }
  assert.equal(USAGE.includes("apps [<id>]"), true);
});

/* ------------------------------------------------------------------ *
 * 命令可达性（审计 #4）与 run 失败文案（审计 #14）
 * ------------------------------------------------------------------ */

test("apps: 手册缺失时指向本地命令，不推荐下载其他版本", async () => {
  const dir = bookDir();
  const run = await runCli(["apps", "nope"], { CROSSDIVE_APPS_DIR: dir });
  assert.match(run.stderr, /→ crossdive apps/);
  assert.doesNotMatch(run.stderr, /npx/);
});

test("translateRunFailure: 英文错误翻中文 + 一条 fix", () => {
  const failed = (error: string, stoppedReason?: RunResult["stoppedReason"]): RunResult => ({
    ok: false,
    goal: '打开"设置"',
    steps: [],
    stoppedReason,
    error,
  });
  const ctx = { goal: '打开"设置"', maxSteps: 1 };

  const steps = translateRunFailure(failed("hit maxSteps=1", "max_steps"), ctx);
  assert.match(steps.message, /步数用满（1 步）/);
  assert.match(steps.fix, /^crossdive run .* --max-steps \d+$/);
  assert.ok(!/maxSteps/.test(steps.message), "不该把英文原文透出");

  const noEndpoint = translateRunFailure(
    failed("no local OpenAI-compatible endpoint answered /models (tried: a, b) — start Strata/ollama or pass --base-url"),
    ctx
  );
  assert.match(noEndpoint.message, /连不上任何本地模型端点/);
  assert.match(noEndpoint.fix, /curl -s http:\/\/127\.0\.0\.1:8080\/v1\/models/);
  assert.match(noEndpoint.fix, /--base-url/);

  const customBase = translateRunFailure(
    failed("no local OpenAI-compatible endpoint answered /models", "error"),
    { goal: "打开设置", baseUrl: "http://10.0.0.2:9000/v1/", maxSteps: 5 }
  );
  assert.match(customBase.fix, /10\.0\.0\.2:9000\/v1\/models/, "fix 要用用户传的 ──base-url");

  const noModel = translateRunFailure(failed("endpoint http://x/v1 exposes no models — load a model or pass --model"), ctx);
  assert.match(noModel.message, /没有加载模型/);
  assert.match(noModel.fix, /--model/);

  const driver = translateRunFailure(failed('no desktop driver registered for "desktop" — run `crossdive doctor`'), ctx);
  assert.equal(driver.fix, "crossdive doctor");

  const loopGuard = translateRunFailure(failed("", "loop_guard"), ctx);
  assert.match(loopGuard.message, /死循环/);

  const emergency = translateRunFailure(failed("emergency stop", "emergency_stop"), ctx);
  assert.match(emergency.message, /急停/);

  const unknown = translateRunFailure(failed("something odd"), ctx);
  assert.match(unknown.message, /运行失败：something odd/);
  assert.match(unknown.fix, /crossdive run .* --verbose/);
});
