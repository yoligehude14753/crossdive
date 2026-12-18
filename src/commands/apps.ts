/**
 * `crossdive apps` — list/show bundled per-app playbooks (`skills/crossdive/apps/*.md`).
 *
 * Contract (CONTRACT-CLI.md / WAVE5-PLAN §4):
 *   - no args  → one table: `id | name | platform | tree | 能做什么(opens)`, last line points at detail
 *   - `<name>` → full playbook body, YAML front matter stripped
 *   - `--json` → `{ ok, apps: [...], selected? }` on one line
 *   - missing id → exit 1 + `→ crossdive apps`
 *
 * Zero dependencies: the front-matter reader below is a 40-line hand parser that
 * understands `key: value`, `key: [a, b]` and `key:` + `- item` block lists.
 * It deliberately ignores everything else — playbooks are data, not config.
 */

import { stringifyCliJson } from "../contracts.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface AppsCommandArgs {
  json?: boolean;
  name?: string;
}

/** One parsed playbook. `body` is the markdown after the YAML header. */
export interface AppPlaybook {
  id: string;
  name: string;
  platform: string;
  package?: string;
  tree: string;
  opens: string[];
  dock: string[];
  /** Absolute path of the source `.md`. */
  path: string;
  body: string;
}

/* ------------------------------------------------------------------ *
 * Front matter — hand-written, no dependencies
 * ------------------------------------------------------------------ */

function stripQuotes(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2) {
    const first = t[0];
    const last = t[t.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return t.slice(1, -1);
  }
  return t;
}

/** Split `a, "b, c"` on top-level commas only — quoted values keep their commas. */
function splitInline(body: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const ch of body) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((s) => stripQuotes(s)).filter(Boolean);
}

function coerceValue(raw: string): string | string[] {
  const t = raw.trim();
  if (t.startsWith("[") && t.endsWith("]") && t.length > 1) return splitInline(t.slice(1, -1));
  return stripQuotes(t);
}

/** Split `---\n<head>\n---\n<body>`; a file without a header is all body. */
export function splitFrontMatter(raw: string): { header: string; body: string } {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return { header: "", body: text.trim() };
  const close = text.indexOf("\n---", 4);
  if (close < 0) return { header: "", body: text.trim() };
  const header = text.slice(4, close);
  const body = text.slice(close + 4).replace(/^\n+/, "");
  return { header, body: body.trim() };
}

/** Minimal YAML-ish header reader: scalars, inline lists, `- item` block lists. */
export function parseHeader(header: string): Record<string, string | string[]> {
  const data: Record<string, string | string[]> = {};
  const lines = header.split("\n");
  let pendingKey: string | undefined;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && pendingKey) {
      const prev = data[pendingKey];
      const list = Array.isArray(prev) ? prev : [];
      list.push(stripQuotes(item[1]));
      data[pendingKey] = list;
      continue;
    }
    const pair = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!pair) continue;
    const key = pair[1].toLowerCase();
    const value = pair[2];
    if (!value.trim()) {
      // `key:` with no inline value — may open a block list on the next lines.
      pendingKey = key;
      if (!(key in data)) data[key] = [];
      continue;
    }
    pendingKey = undefined;
    data[key] = coerceValue(value);
  }
  return data;
}

function str(data: Record<string, string | string[]>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value) && value.length > 0) return value.join(", ");
  }
  return undefined;
}

function list(data: Record<string, string | string[]>, ...keys: string[]): string[] {
  for (const key of keys) {
    const value = data[key];
    if (Array.isArray(value)) return value.filter(Boolean);
    if (typeof value === "string" && value.trim()) {
      return splitInline(value);
    }
  }
  return [];
}

/* ------------------------------------------------------------------ *
 * Discovery
 * ------------------------------------------------------------------ */

const APPS_REL = path.join("skills", "crossdive", "apps");

function hasPlaybooks(dir: string): boolean {
  try {
    return readdirSync(dir).some((f) => f.endsWith(".md"));
  } catch {
    return false;
  }
}

/**
 * Locate `skills/crossdive/apps` in both layouts (`src/commands/apps.ts` under tsx
 * and `dist/src/commands/apps.js` after `tsc`), then fall back to `process.cwd()`.
 */
export function resolveAppsDir(): string {
  // Tests (and packagers with an unusual layout) can pin the directory explicitly.
  if (process.env.CROSSDIVE_APPS_DIR) return path.resolve(process.env.CROSSDIVE_APPS_DIR);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", APPS_REL), // src/commands → <repo>/skills/...
    path.resolve(here, "..", "..", "..", APPS_REL), // dist/src/commands → <repo>/skills/...
    path.resolve(process.cwd(), APPS_REL),
  ];
  for (const candidate of candidates) if (hasPlaybooks(candidate)) return candidate;
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  return candidates[candidates.length - 1];
}

export function parsePlaybook(file: string, raw: string): AppPlaybook {
  const { header, body } = splitFrontMatter(raw);
  const data = parseHeader(header);
  const fallbackId = path.basename(file, ".md");
  return {
    id: str(data, "id", "slug") ?? fallbackId,
    name: str(data, "name", "title") ?? fallbackId,
    platform: str(data, "platform", "os") ?? "any",
    package: str(data, "package", "packagename", "pkg", "package_name"),
    tree: (str(data, "tree", "mode") ?? "node").toLowerCase() === "shot" ? "shot" : "node",
    opens: list(data, "opens", "open"),
    dock: list(data, "dock"),
    path: path.resolve(file),
    body,
  };
}

/** Read every playbook, sorted by id; unreadable files are skipped, not fatal. */
export function loadPlaybooks(dir = resolveAppsDir()): AppPlaybook[] {
  let files: string[] = [];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".md") && !f.startsWith("_"))
      .sort();
  } catch {
    return [];
  }
  const apps: AppPlaybook[] = [];
  for (const file of files) {
    const full = path.join(dir, file);
    try {
      apps.push(parsePlaybook(full, readFileSync(full, "utf8")));
    } catch {
      /* one broken playbook must not hide the others */
    }
  }
  return apps.sort((a, b) => a.id.localeCompare(b.id));
}

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

function pad(value: string, width: number): string {
  // `padEnd` counts code units, so CJK names drift; count width instead.
  const w = displayWidth(value);
  return w >= width ? value : value + " ".repeat(width - w);
}

function displayWidth(value: string): number {
  let width = 0;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    width += code > 0x1100 && code <= 0x115f ? 2 : /[\u2e80-\ua4cf\uf900-\ufaff\uff00-\uff60]/.test(ch) ? 2 : 1;
  }
  return width;
}

function opensCell(app: AppPlaybook): string {
  if (app.opens.length === 0) return "只读（无对外动作）";
  const sample = app.opens[0];
  const short = sample.length > 14 ? sample.slice(0, 13) + "…" : sample;
  return `${app.opens.length} 个对外动作 · 如 ${short}`;
}

export function formatAppTable(apps: AppPlaybook[]): string {
  if (apps.length === 0) {
    return [
      "没有找到 App 手册（skills/crossdive/apps/*.md 为空）。",
      "→ crossdive apps   # 确认安装完整后重跑",
    ].join("\n");
  }
  const rows = apps.map((app) => [app.id, app.name, app.platform, app.tree, opensCell(app)]);
  const header = ["id", "name", "platform", "tree", "能做什么(opens)"];
  const widths = header.map((h, i) =>
    Math.max(displayWidth(h), ...rows.map((row) => displayWidth(row[i])))
  );
  const line = (cells: string[]) =>
    cells.map((cell, i) => (i === cells.length - 1 ? cell : pad(cell, widths[i]))).join(" | ");
  const out = [line(header), widths.map((w) => "-".repeat(w)).join("-|-")];
  for (const row of rows) out.push(line(row));
  out.push(`共 ${apps.length} 个 App 手册 · 看详情：crossdive apps <id>`);
  return out.join("\n");
}

function jsonApp(app: AppPlaybook) {
  return {
    id: app.id,
    name: app.name,
    platform: app.platform,
    package: app.package,
    tree: app.tree,
    opens: app.opens,
    dock: app.dock,
    path: app.path,
  };
}

/* ------------------------------------------------------------------ *
 * Command
 * ------------------------------------------------------------------ */

export async function runAppsCommand(args: AppsCommandArgs = {}): Promise<number> {
  const apps = loadPlaybooks();
  const wanted = args.name?.trim();

  if (!wanted) {
    if (args.json) {
      process.stdout.write(stringifyCliJson({ ok: true, apps: apps.map(jsonApp) }) + "\n");
      return 0;
    }
    process.stdout.write(formatAppTable(apps) + "\n");
    return 0;
  }

  const key = wanted.toLowerCase();
  const selected =
    apps.find((app) => app.id.toLowerCase() === key) ??
    apps.find((app) => app.name.toLowerCase() === key) ??
    (key === "计算器" ? apps.find((app) => app.id === "calculator") : undefined);

  if (!selected) {
    const ids = apps.map((app) => app.id).join(", ");
    const message = `没有名为 "${wanted}" 的 App 手册`;
    if (args.json) {
      process.stdout.write(
        stringifyCliJson({ ok: false, error: message, fix: "crossdive apps", apps: apps.map(jsonApp) }) + "\n"
      );
    } else {
      process.stderr.write(`✕ ${message}\n`);
      if (ids) process.stderr.write(`  可用: ${ids}\n`);
      process.stderr.write("→ crossdive apps\n");
    }
    return 1;
  }

  if (args.json) {
    process.stdout.write(
      stringifyCliJson({ ok: true, apps: apps.map(jsonApp), selected: jsonApp(selected) }) + "\n"
    );
    return 0;
  }

  const body = selected.body || "（该手册只有 YAML 头，没有正文）";
  process.stdout.write(body.endsWith("\n") ? body : body + "\n");
  return 0;
}
