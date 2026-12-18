/**
 * Skill-content tests — keeps `skills/crossdive/**` honest against the CLI contract.
 *
 * Run: node --import tsx --test tests/skills-content.test.ts
 *
 * Four things are pinned here, because each one has already drifted once:
 *  1. every `crossdive …` subcommand the Skill tells the model to run exists
 *     (contract table first, `--help` second, frozen stubs third);
 *  2. first reads, permission requests, device selection and handoff stay task-scoped;
 *  3. every bundled app playbook has the frontmatter the loader and the model rely on;
 *  4. nothing private leaks into the shipped Skill (LAN IPs, house domains, serials, secrets).
 *
 * Read-only: this file never writes outside the repo and never touches `src/**`.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = path.join(REPO, "skills", "crossdive", "SKILL.md");
const APPS = path.join(REPO, "skills", "crossdive", "apps");
const CONTRACT = path.join(REPO, "CONTRACT-CLI.md");

/** Playbooks that must ship. Order is the order `crossdive apps` lists them in. */
const EXPECTED_APPS: Array<{ id: string; platform: string }> = [
  { id: "wechat", platform: "android" },
  { id: "feishu", platform: "android" },
  { id: "chrome", platform: "both" },
  { id: "android-settings", platform: "android" },
  { id: "macos-system-settings", platform: "desktop" },
  { id: "calculator", platform: "both" },
  { id: "notes", platform: "desktop" },
  { id: "files", platform: "both" },
];

/**
 * Wave-5 commands that are real in `--help` but not yet in the frozen contract table.
 * Each one must be provable: its handler lives in `src/commands/` and the Skill actually uses it.
 * The list is pinned so a *new* divergence between help and contract fails this suite instead of
 * drifting silently — when a command lands, delete its row here and add it to CONTRACT-CLI.md.
 */
const SKILL_HANDLERS: Record<string, { handler: string; exportName: string }> = {
  apps: { handler: "src/commands/apps.ts", exportName: "runAppsCommand" },
  permissions: { handler: "src/commands/permissions.ts", exportName: "runPermissionsCommand" },
  // `voice` is implemented inline in the CLI dispatcher, not in a command module.
  voice: { handler: "src/cli.ts", exportName: "cmdVoice" },
};

/** Commands `--help` advertises but the frozen contract table has not picked up yet. */
// Every command the CLI exposes is now documented in CONTRACT-CLI.md, so this
// pinned set must stay empty: any new help-only command has to add its contract row.
const HELP_ONLY_PINNED: string[] = [];

const read = (file: string): string => readFileSync(file, "utf8");

/** Every `crossdive <sub>` occurrence in a document, reduced to the root subcommand. */
function subcommandsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/crossdive[ \t]+([a-z][a-z0-9-]*)/g)) out.add(m[1]);
  return [...out].sort();
}

/** Root subcommands declared by the frozen contract (table rows + inline examples). */
function contractSubcommands(): string[] {
  return subcommandsIn(read(CONTRACT));
}

/** Root subcommands the real CLI advertises. Empty on failure — the other probes cover it. */
function helpSubcommands(): string[] {
  try {
    const out = execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--help"], {
      cwd: REPO,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
      env: { ...process.env, NO_COLOR: "1" },
    });
    const found = new Set<string>();
    for (const line of out.split("\n")) {
      const m = /^ {2}([a-z][a-z0-9-]*)\b/.exec(line);
      // `  npx -y crossdive …` / `  alias crossdive=…` are usage hints, not commands.
      if (m && m[1] !== "npx" && m[1] !== "alias") found.add(m[1]);
    }
    return [...found].sort();
  } catch {
    return [];
  }
}

/* ---------------------------------- §0/§1 --------------------------------- */

test("Skill routes natural-language requests and prefers the installed launcher", () => {
  const text = read(SKILL);
  const { name, description } = frontmatter(text);
  assert.equal(name, "crossdive");
  for (const phrase of ["GUI", "computer screen", "Calculator", "Android phone", "电脑屏幕", "前台窗口", "计算器", "中文", "Emoji", "安卓手机", "填写表格", "跨设备", "本地模型"]) {
    assert.ok(description.includes(phrase), `missing trigger ${phrase}`);
  }
  assert.match(text, /shim\.path/);
  assert.match(text, /WorkBuddy prefer \*\*Bash\*\*/);
  assert.match(description, /应用操作手册/);
  assert.match(text, /crossdive apps <id> --json.*selected\.dock/);
  assert.ok(text.includes("$HOME/.local/bin/crossdive"));
  assert.ok(text.includes(String.raw`$HOME\AppData\Local\crossdive\crossdive.cmd`));
  assert.doesNotMatch(text, /npx -y|alias crossdive=/);
});

test("every crossdive subcommand in the Skill is a real command", () => {
  const used = subcommandsIn(read(SKILL));
  for (const sub of ["screen", "permissions", "devices", "click", "type", "key", "scroll", "phone", "models", "run"]) {
    assert.ok(used.includes(sub), `missing guidance for ${sub}`);
  }
  const contract = contractSubcommands();
  const help = helpSubcommands();
  const unknown: string[] = [];
  for (const sub of used) {
    if (contract.includes(sub) || help.includes(sub) || sub in SKILL_HANDLERS) continue;
    unknown.push(sub);
  }
  assert.deepEqual(unknown, [], `Skill references subcommands nobody can run: ${unknown.join(", ")}`);
});

test("health and playbook commands are real handlers, not docs-only promises", () => {
  const help = helpSubcommands();
  for (const [sub, { handler, exportName }] of Object.entries(SKILL_HANDLERS)) {
    const file = path.join(REPO, handler);
    assert.ok(existsSync(file), `${sub}: expected handler ${handler}`);
    const src = read(file);
    // `runXCommand` / `cmdX` are both fine: what matters is that a handler exists for that sub.
    assert.match(src, new RegExp(`(?:export )?(?:async )?function ${exportName}\\b`), `${sub}: ${exportName} missing from ${handler}`);
    assert.ok(read(SKILL).includes(`crossdive ${sub}`), `${sub}: handler exists but the Skill never uses it`);
    assert.ok(help.includes(sub), `${sub}: handler exists but --help does not advertise it`);
  }
});

test("commands present in --help but absent from the contract stay a pinned, closed set", () => {
  const contract = contractSubcommands();
  const drift = helpSubcommands()
    .filter((sub) => !contract.includes(sub))
    .sort();
  assert.deepEqual(
    drift,
    [...HELP_ONLY_PINNED].sort(),
    `help/contract drift changed — update CONTRACT-CLI.md or this pinned list. Saw: ${drift.join(", ")}`
  );
});

test("the CLI help is a superset of the contract table", () => {
  const help = helpSubcommands();
  assert.ok(help.length > 0, "could not read `crossdive --help`");
  const missing = contractSubcommands().filter((sub) => !help.includes(sub));
  assert.deepEqual(missing, [], `contract lists commands that --help does not: ${missing.join(", ")}`);
  assert.ok(help.includes("voice"), "voice must stay a real command for explicit recording requests");
});

function sectionOf(title: string): string {
  const text = read(SKILL);
  const start = text.indexOf(`## ${title}`);
  assert.ok(start > 0, `missing guidance for ${title}`);
  const end = text.indexOf("\n## ", start);
  return text.slice(start, end === -1 ? undefined : end);
}

test("screen claims require fresh output, with no invented controls, fallback or action replay", () => {
  const evidence = sectionOf("Evidence for every read");
  assert.match(evidence, /current `screen --json` command's actual stdout/);
  assert.match(evidence, /`readStatus` equal to `readable`/);
  assert.match(evidence, /shallow tree.*`Pane`.*Never infer buttons/);
  assert.match(evidence, /Never consult history.*cached snapshots.*other tools/);
  assert.match(evidence, /Never switch to another screen reader or replay an action/);
});

test("first use checks only accessibility, reads once and requires evidence", () => {
  const first = sectionOf("Verify an installation");
  const check = first.indexOf("crossdive permissions --check --only accessibility --json");
  const screen = first.indexOf("crossdive screen --device desktop --json");
  assert.ok(check >= 0 && screen > check);
  assert.match(first, /crossdive permissions --open accessibility/);
  assert.match(first, /Only `readStatus` equal to `readable`/);
  assert.match(first, /windowsAccess\.status.*windowsAccess\.reason.*windowsAccess\.note/);
  assert.match(first, /Session 0.*UAC.*Never elevate, bypass UIPI/);
  for (const field of ["activeApp", "windowTitle", "elements", "empty", "permission-denied", "unavailable"]) {
    assert.ok(first.includes(`\`${field}\``), `missing ${field}`);
  }
  assert.doesNotMatch(first, /crossdive (?:doctor|voice|phone|devices|models|demo|click|type)|--image|screen-recording|microphone/);
  assert.match(read(SKILL), /`crossdive doctor --json` only for troubleshooting/);
});

test("desktop guidance checks screenshot access on demand and verifies every action", () => {
  const desktop = sectionOf("Desktop");
  assert.match(desktop, /crossdive screen --device desktop --json/);
  assert.match(desktop, /crossdive permissions --check --only screen-recording --json/);
  assert.match(desktop, /crossdive permissions --open screen-recording/);
  assert.match(desktop, /screenshotPath/);
  assert.match(desktop, /click --id/);
  assert.match(desktop, /120\s?s/);
  assert.match(desktop, /Re-read the same device after each action/i);
  assert.match(desktop, /multiple monitors.*windowId.*details\.monitors/);
  assert.match(desktop, /Never apply coordinates from another display/);
  assert.match(desktop, /crossdive apps calculator.*result read from the display/);
  assert.match(desktop, /crossdive type '你好 👋'.*freshly read field value.*without typing again/);
});

test("phone setup uses explicit targets, supports USB, wireless and Tailscale and verifies transfers", () => {
  const phone = sectionOf("Android and transfers");
  for (const fragment of ["crossdive devices --json", "never pick the first", "--device android:<serial>", "USB debugging",
    "crossdive phone pair", "crossdive phone connect", "Tailscale", "crossdive phone net --json", "crossdive phone bind",
    "phone bg status", "phone bg start", "source and destination", "--device desktop"]) {
    assert.ok(phone.includes(fragment), `missing Android guidance for ${fragment}`);
  }
  assert.match(phone, /only the exact `previewUrl` returned.*Never construct a URL.*forward its token/);
  assert.match(phone, /`deviceId` and `displayId` before input/);
  assert.doesNotMatch(phone, /https?:\/\//);
});

test("local model delegation and voice are opt-in and sensitive steps go back to the user", () => {
  const local = sectionOf("Local models and voice");
  assert.match(local, /crossdive models --json/);
  assert.match(local, /crossdive run .*--base-url .*--model /);
  assert.match(local, /host's submitted voice instructions/);
  const stop = sectionOf("Stop and handoff");
  assert.match(stop, /Stop issuing actions immediately/);
  assert.match(stop, /crossdive phone bg handoff/);
  assert.match(stop, /password, payment/);
  assert.match(stop, /explicit user authorization/);
});

/* -------------------------------- playbooks -------------------------------- */

function frontmatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, "missing YAML frontmatter");
  const out: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([a-z][a-z0-9-]*):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

/** Split an inline YAML array on commas that are not inside quotes. */
function inlineArray(raw: string): string[] {
  const m = /^\[(.*)\]$/.exec(raw.trim());
  assert.ok(m, `not an inline array: ${raw}`);
  const body = m[1].trim();
  if (!body) return [];
  const items: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (const ch of body) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ",") {
      items.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  items.push(cur.trim());
  return items.filter((s) => s.length > 0);
}

test("all eight playbooks exist with complete, loadable frontmatter", () => {
  const onDisk = readdirSync(APPS).filter((f) => f.endsWith(".md")).sort();
  assert.deepEqual(
    onDisk,
    EXPECTED_APPS.map((a) => `${a.id}.md`).sort(),
    "apps/ must hold exactly the shipped playbooks"
  );

  for (const { id, platform } of EXPECTED_APPS) {
    const file = path.join(APPS, `${id}.md`);
    const text = read(file);
    const fm = frontmatter(text);

    assert.equal(fm.id, id, `${id}: frontmatter id must match the filename`);
    assert.ok(fm.name && fm.name.length > 1, `${id}: missing display name`);
    assert.equal(fm.platform, platform, `${id}: unexpected platform`);
    assert.ok(["node", "shot"].includes(fm.tree), `${id}: tree must be node|shot, got ${fm.tree}`);
    assert.ok(fm.opens !== undefined, `${id}: opens must be declared (empty array is valid)`);
    inlineArray(fm.opens);
    const dock = inlineArray(fm.dock);
    assert.ok(dock.length > 0, `${id}: dock must list the fixed chrome, not be empty`);
    if (platform !== "desktop") assert.match(fm.package ?? "", /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/, `${id}: Android package required`);
    if (platform === "desktop") assert.ok(fm.package === undefined, `${id}: desktop playbook should not fake a package`);

    for (const heading of ["## What it is", "## Safe loop", "## Steps", "## Never without asking", "## Failure branches"]) {
      assert.ok(text.includes(heading), `${id}: missing "${heading}"`);
    }
    assert.ok(
      /crossdive (screen|click|type|key|scroll|phone|apps|devices|overlay)\b/.test(text),
      `${id}: no executable crossdive step`
    );
    const lines = lineCount(file);
    assert.ok(lines <= 60, `${id}: ${lines} lines, budget is 60`);
  }
});

test("shot-only playbooks never promise element ids", () => {
  for (const { id } of EXPECTED_APPS) {
    const text = read(path.join(APPS, `${id}.md`));
    if (frontmatter(text).tree !== "shot") continue;
    assert.doesNotMatch(
      text,
      /click[^\n]*--id/,
      `${id} is tree: shot but tells the model to click by --id`
    );
    assert.match(text, /--image/, `${id} is shot-only, so it must read a screenshot`);
  }
});

test("playbooks hand a payment/login wall back to the user", () => {
  for (const { id } of EXPECTED_APPS) {
    const text = read(path.join(APPS, `${id}.md`));
    const never = text.slice(text.indexOf("## Never without asking"));
    assert.ok(never.length > 40, `${id}: "Never without asking" is empty`);
  }
  const chatty = ["wechat", "feishu"].map((id) => read(path.join(APPS, `${id}.md`)));
  for (const text of chatty) {
    assert.match(text, /发送|Send/, "a messenger playbook must forbid sending without asking");
    assert.match(text, /phone bg handoff/, "a messenger playbook must escalate login walls");
  }
});

/* --------------------- integration with the real commands ------------------ */

function runCliJson(args: string[]): any {
  const out = execFileSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    cwd: REPO,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  return JSON.parse(out);
}

test("`crossdive apps --json` reads the same eight playbooks this Skill ships", () => {
  const report = runCliJson(["apps", "--json"]);
  const ids = report.apps.map((a: any) => a.id).sort();
  assert.deepEqual(ids, EXPECTED_APPS.map((a) => a.id).sort(), "`crossdive apps` and skills/crossdive/apps disagree");
  for (const app of report.apps) {
    const expected = EXPECTED_APPS.find((a) => a.id === app.id)!;
    assert.equal(app.platform, expected.platform, `${app.id}: platform drifted`);
    assert.ok(["node", "shot"].includes(app.tree), `${app.id}: tree drifted`);
    assert.ok(Array.isArray(app.dock) && app.dock.length > 0, `${app.id}: dock did not parse`);
    assert.ok(existsSync(app.path), `${app.id}: resolved path ${app.path} does not exist`);
  }
});

test("`crossdive apps 计算器` resolves the bundled Calculator playbook", () => {
  const report = runCliJson(["apps", "计算器", "--json"]);
  assert.equal(report.ok, true);
  assert.equal(report.selected.id, "calculator");
  assert.ok(report.selected.dock.includes("数字键盘 keypad"));
  assert.equal(report.selected.path, path.join(APPS, "calculator.md"));
});

test("`crossdive permissions --json` retains the full diagnostic report", () => {
  const report = runCliJson(["permissions", "--json"]);
  if (report.platform !== "darwin") {
    assert.deepEqual(report.items, [], "non-macOS should not invent TCC items");
    assert.ok(Array.isArray(report.notes) && report.notes.length > 0, "non-macOS needs platform notes");
    return;
  }
  assert.deepEqual(
    report.items.map((i: any) => i.id),
    ["accessibility", "screen-recording", "microphone", "speech"],
    "full permission order changed"
  );
  for (const item of report.items) {
    assert.ok(item.deeplink?.startsWith("x-apple.systempreferences:"), `${item.id}: no deep link`);
    const expectedRestart = item.id === "accessibility" || item.id === "screen-recording";
    assert.equal(item.restartRequired, expectedRestart, `${item.id}: restart semantics changed`);
  }
});

/* ------------------------------ privacy scan ------------------------------ */

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const ALLOWED_URL_HOSTS = new Set(["127.0.0.1", "localhost", "example.com", "example.org", "github.com", "npmjs.com"]);

test("shipped Skill content leaks no LAN address, house domain, serial or secret", () => {
  const files = walk(path.join(REPO, "skills"));
  assert.ok(files.length >= 9, "expected SKILL.md plus eight playbooks");

  const violations: string[] = [];
  for (const file of files) {
    const rel = path.relative(REPO, file);
    read(file)
      .split("\n")
      .forEach((line, i) => {
        const at = `${rel}:${i + 1}`;
        // Private IPv4 (10/8, 172.16/12, 192.168/16). Loopback is fine — it is the local preview URL.
        if (/\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/.test(line)) {
          violations.push(`${at}: private IPv4`);
        }
        if (/\b(?:fe80|fd[0-9a-f]{2}|fc[0-9a-f]{2}):[0-9a-f]{1,4}:/i.test(line)) violations.push(`${at}: private IPv6`);
        // House/internal domains.
        if (/[a-z0-9-]\.(?:internal|corp|intranet|lan|home|local)\b/i.test(line)) violations.push(`${at}: internal domain`);
        // Device serials: `android:01234567` style, or an explicit serial key.
        if (/\bandroid:[0-9a-fA-F]{7,}\b/.test(line)) violations.push(`${at}: device serial in a device spec`);
        if (/\b(?:serial|sn)\s*[:=]\s*[A-Z0-9]{8,}\b/i.test(line)) violations.push(`${at}: serial number`);
        // Contact details: any address that is not the documentation domain.
        for (const m of line.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)) {
          if (!/^(?:example\.(?:com|org)|\w+\.example)$/i.test(m[1])) violations.push(`${at}: real email domain ${m[1]}`);
        }
        // URLs must stay on loopback or documentation hosts.
        for (const m of line.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)) {
          if (!ALLOWED_URL_HOSTS.has(m[1])) violations.push(`${at}: non-public host ${m[1]}`);
        }
        // Absolute home paths leak a real account name.
        const home = /\/Users\/([A-Za-z0-9._-]+)/.exec(line);
        if (home && !["Shared", "you", "me", "user"].includes(home[1])) violations.push(`${at}: absolute home path`);
        // Credentials.
        if (/\b(?:sk|ghp|gho|xox[abp])-[A-Za-z0-9_-]{10,}/.test(line)) violations.push(`${at}: secret-shaped token`);
      });
  }
  assert.deepEqual(violations, [], `privacy scan failed:\n${violations.join("\n")}`);
});

/** Line count the way `wc -l` reports it: trailing newline does not add a line. */
function lineCount(file: string): number {
  return read(file).replace(/\n$/, "").split("\n").length;
}

test("SKILL.md stays inside its line budget", () => {
  const lines = lineCount(SKILL);
  assert.ok(lines <= 260, `SKILL.md is ${lines} lines, budget is 260`);
});
