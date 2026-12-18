/**
 * `crossdive phone net [--json]` — 手机跨公网 / 跨网段连接的**只读诊断面**。
 *
 * 契约（CONTRACT-CLI.md · phone 段，路由由 cli.ts 接）：
 *   crossdive phone net [--json]
 *   文本 = 四块：本机 IPv4 → tailscale → adb 设备可达性 → "怎么连"决策表
 *   JSON = `{ ok, local, tailscale|null, devices, recipes }`，单行
 *   退出码由调用方按 `report.ok` 决定（0 有可用路径 / 1 没有）
 *
 * 只读，不改设备状态：不 pair、不 connect、不断开、不重启 adb server。
 * 唯一的"动作"是对**已列出的**设备各跑一次
 * `adb -s <serial> shell echo ok`（1.5 s 上限，纯 echo）。
 *
 * `ok` 语义：至少一台设备探活成功，或 tailnet 里有在线 android 节点
 * —— 即"现在存在一条能用的路"，不是"一切都健康"。
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { findAdb, parseAdbDevices } from "./doctor.js";

const execFileAsync = promisify(execFile);

/** 探活上限：首选入口 1.5 s 没回音就换下一条。 */
export const PROBE_TIMEOUT_MS = 1500;

/** Tailscale 的 CGNAT 段：100.64.0.0/10。 */
export const TAILNET_CIDR = "100.64.0.0/10";

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

export type AddressKind = "mDNS" | "loopback" | "lan" | "tailnet" | "public";

export type ProbeReason = "unauthorized" | "offline" | "timeout" | "unreachable" | "error" | "no-adb";

export type LocalRole = "physical" | "bridge" | "tunnel" | "tailscale" | "loopback" | "other";

export interface LocalIPv4 {
  iface: string;
  address: string;
  prefix: number;
  cidr: string;
  role: LocalRole;
  tailscale: boolean;
}

export interface TailscaleSelf {
  name: string;
  dnsName?: string;
  os?: string;
  ip?: string;
  online: boolean;
}

export interface TailscaleAndroid {
  host: string;
  ip?: string;
  dnsName?: string;
  online: boolean;
  lastSeen?: string;
}

export interface TailscaleReport {
  cli: string;
  version?: string;
  backendState?: string;
  self: TailscaleSelf;
  /** 按 `OS: android` 过滤后的节点 —— 在线 + 离线都在，`online` 自行区分。 */
  android: TailscaleAndroid[];
  onlineAndroid: number;
  onlinePeers: number;
  /** 非 android 的在线节点，用于给"跳板机"配方挑一台。 */
  onlineOthers: Array<{ host: string; ip?: string; os?: string }>;
}

export interface DeviceReport {
  serial: string;
  address: string;
  kind: AddressKind;
  reachable: boolean;
  reason: ProbeReason | null;
  state: string;
  ms?: number;
  detail?: string;
}

export interface Recipe {
  case: string;
  command: string;
  note?: string;
}

export interface PhoneNetReport {
  ok: boolean;
  local: LocalIPv4[];
  tailscale: TailscaleReport | null;
  devices: DeviceReport[];
  recipes: Recipe[];
}

export interface ProbeOutcome {
  ok: boolean;
  ms?: number;
  reason?: ProbeReason;
  detail?: string;
}

export interface PhoneNetDeps {
  listLocalIPv4(): LocalIPv4[];
  /** `null` = 没装 / 找不到 CLI；`raw` 是 `tailscale status --json` 的 stdout。 */
  tailscaleStatus(): Promise<{ cli: string; raw: string } | null>;
  adbDevices(): Promise<{ adbPath: string | null; raw: string; error?: string }>;
  probe(serial: string, timeoutMs: number): Promise<ProbeOutcome>;
}

export interface RunPhoneNetOptions {
  env?: NodeJS.ProcessEnv;
  deps?: Partial<PhoneNetDeps>;
  probeTimeoutMs?: number;
}

/* ------------------------------------------------------------------ *
 * IPv4 小工具（无依赖）
 * ------------------------------------------------------------------ */

export function ipToInt(ip: string): number | null {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

export function prefixFromNetmask(mask: string | undefined): number {
  const n = mask ? ipToInt(mask) : null;
  if (n === null) return 24;
  let bits = 0;
  for (let i = 31; i >= 0; i -= 1) {
    if ((n >>> i) & 1) bits += 1;
    else break;
  }
  return bits;
}

export function inCidr(ip: string, cidr: string): boolean {
  const [base, prefixRaw] = cidr.split("/");
  const target = ipToInt(ip);
  const net = ipToInt(base ?? "");
  if (target === null || net === null) return false;
  const prefix = Number(prefixRaw);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  if (prefix === 0) return true;
  const mask = prefix === 32 ? 0xffffffff : (0xffffffff << (32 - prefix)) >>> 0;
  return (target & mask) === (net & mask);
}

export function isTailnetIp(ip: string): boolean {
  return inCidr(ip, TAILNET_CIDR);
}

/* ------------------------------------------------------------------ *
 * 本机 IPv4
 * ------------------------------------------------------------------ */

export interface NicEntry {
  address: string;
  netmask?: string;
  family?: string | number;
  cidr?: string | null;
  internal?: boolean;
}

function roleFor(iface: string, address: string): LocalRole {
  if (isTailnetIp(address)) return "tailscale";
  if (/^lo\d*$/i.test(iface)) return "loopback";
  if (/^(utun|tun|tap|ppp|ipsec|wg)\d*/i.test(iface)) return "tunnel";
  if (/^(en|eth|wlan|wl|wlp)\d*/i.test(iface)) return "physical";
  if (/^(bridge|ap|anpi|awdl|llw)\d*/i.test(iface)) return "bridge";
  return "other";
}

const ROLE_ORDER: Record<LocalRole, number> = {
  physical: 0,
  bridge: 1,
  tunnel: 2,
  tailscale: 3,
  other: 4,
  loopback: 5,
};

/**
 * 列出本机所有 IPv4。`role` 分开标注 en0 / wlan / utun 这几类网卡；
 * 落在 100.64.0.0/10（或 tailscale status 自报的地址）的一律 `role: "tailscale"`。
 */
export function listLocalIPv4(
  nics: Record<string, NicEntry[] | undefined> = networkInterfaces(),
  tailscaleIps: string[] = []
): LocalIPv4[] {
  const out: LocalIPv4[] = [];
  const reported = new Set(tailscaleIps.filter((ip) => isTailnetIp(ip)));
  for (const [iface, addrs] of Object.entries(nics)) {
    for (const a of addrs ?? []) {
      const v4 = a.family === "IPv4" || a.family === 4 || (!a.family && !a.address.includes(":"));
      if (!v4) continue;
      const prefix = a.cidr && a.cidr.includes("/") ? Number(a.cidr.split("/")[1]) : prefixFromNetmask(a.netmask);
      const tailscale = isTailnetIp(a.address) || reported.has(a.address);
      out.push({
        iface,
        address: a.address,
        prefix,
        cidr: `${a.address}/${prefix}`,
        role: tailscale ? "tailscale" : roleFor(iface, a.address),
        tailscale,
      });
    }
  }
  return out.sort((x, y) => ROLE_ORDER[x.role] - ROLE_ORDER[y.role] || x.iface.localeCompare(y.iface));
}

/* ------------------------------------------------------------------ *
 * tailscale status --json
 * ------------------------------------------------------------------ */

export function parseTailscaleStatus(raw: string): TailscaleReport | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let json: any;
  try {
    json = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!json || typeof json !== "object") return null;

  const ips = (node: any): string | undefined =>
    Array.isArray(node?.TailscaleIPs) ? node.TailscaleIPs.find((ip: unknown) => typeof ip === "string" && isTailnetIp(ip)) : undefined;

  const self = json.Self ?? {};
  const selfIps = Array.isArray(json.TailscaleIPs) ? json.TailscaleIPs : Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : [];
  const selfIp: string | undefined = selfIps.find((ip: unknown) => typeof ip === "string" && isTailnetIp(ip));

  const peers = json.Peer && typeof json.Peer === "object" ? (json.Peer as Record<string, any>) : {};
  const android: TailscaleAndroid[] = [];
  const onlineOthers: Array<{ host: string; ip?: string; os?: string }> = [];
  let onlinePeers = 0;

  for (const peer of Object.values(peers)) {
    if (!peer || typeof peer !== "object") continue;
    const online = peer.Online === true;
    if (online) onlinePeers += 1;
    const os = typeof peer.OS === "string" ? peer.OS : undefined;
    const host = String(peer.HostName ?? peer.DNSName ?? "unknown");
    if (os && os.toLowerCase() === "android") {
      android.push({
        host,
        ip: ips(peer),
        dnsName: typeof peer.DNSName === "string" ? peer.DNSName : undefined,
        online,
        lastSeen: typeof peer.LastSeen === "string" && !peer.LastSeen.startsWith("0001-01-01") ? peer.LastSeen : undefined,
      });
    } else if (online) {
      onlineOthers.push({ host, ip: ips(peer), os });
    }
  }

  android.sort((a, b) => Number(b.online) - Number(a.online) || a.host.localeCompare(b.host));
  onlineOthers.sort((a, b) => (a.os === "linux" ? -1 : 0) - (b.os === "linux" ? -1 : 0) || a.host.localeCompare(b.host));

  return {
    cli: "tailscale",
    version: typeof json.Version === "string" ? json.Version : undefined,
    backendState: typeof json.BackendState === "string" ? json.BackendState : undefined,
    self: {
      name: String(self.HostName ?? self.DNSName ?? "unknown"),
      dnsName: typeof self.DNSName === "string" ? self.DNSName : undefined,
      os: typeof self.OS === "string" ? self.OS : undefined,
      ip: selfIp,
      online: self.Online !== false,
    },
    android,
    onlineAndroid: android.filter((a) => a.online).length,
    onlinePeers,
    onlineOthers,
  };
}

/* ------------------------------------------------------------------ *
 * adb 设备 → 地址分类
 * ------------------------------------------------------------------ */

const MDNS_RE = /_adb(-tls)?[-\w]*\._tcp|_adb-tls-(connect|pairing)|_adb\._tcp|\.local$/i;
const HOSTPORT_RE = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/;

/** 串口 → 地址类型。顺序有意义：mDNS → loopback → tailnet → lan → public。 */
export function classifyAddress(serial: string, local: LocalIPv4[]): { address: string; kind: AddressKind } {
  const s = serial.trim();
  if (MDNS_RE.test(s)) return { address: s, kind: "mDNS" };
  if (/^emulator-\d+$/.test(s)) return { address: s, kind: "loopback" };

  const host = HOSTPORT_RE.exec(s)?.[1] ?? (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(s) ? s : undefined);
  if (!host) {
    if (/^(localhost|127\.|::1)/i.test(s)) return { address: s, kind: "loopback" };
    return { address: s, kind: "public" };
  }
  if (/^127\./.test(host)) return { address: s, kind: "loopback" };
  if (isTailnetIp(host)) return { address: s, kind: "tailnet" };
  const sameSubnet = local.some((l) => !l.tailscale && l.role !== "loopback" && inCidr(host, l.cidr));
  return { address: s, kind: sameSubnet ? "lan" : "public" };
}

export function classifyAdbError(text: string): ProbeReason {
  if (/unauthorized/i.test(text)) return "unauthorized";
  if (/device offline|\boffline\b/i.test(text)) return "offline";
  if (/not found|no devices|disconnected|connection refused|no route to host/i.test(text)) return "unreachable";
  if (/timed out|timeout|deadline/i.test(text)) return "timeout";
  return "error";
}

/* ------------------------------------------------------------------ *
 * 配方：怎么连
 * ------------------------------------------------------------------ */

const PLACEHOLDER_LAN = "<lan-ip>:<port>";
const PLACEHOLDER_TAILNET = "<100.x.y.z>:<port>";

export function buildRecipes(report: Omit<PhoneNetReport, "recipes" | "ok">): Recipe[] {
  const lan = report.devices.find((d) => d.kind === "lan");
  const tailnetDevice = report.devices.find((d) => d.kind === "tailnet");
  const androidOnline = report.tailscale?.android.find((a) => a.online);
  const androidAny = androidOnline ?? report.tailscale?.android[0];
  const tailnetTarget = tailnetDevice?.address ?? (androidAny?.ip ? `${androidAny.ip}:<port>` : PLACEHOLDER_TAILNET);

  const hop = report.tailscale?.onlineOthers.find((o) => o.ip);
  const hopArg = hop?.ip ? `<user>@${hop.ip}` : "<user@host>";
  const hopLabel = hop?.host ?? "跳板机";

  return [
    {
      case: "同一 Wi-Fi（同网段）",
      command: `crossdive phone connect ${lan?.address ?? PLACEHOLDER_LAN}`,
      note: lan ? undefined : "还没看到同网段设备：先让手机连上同一个 Wi-Fi，并在手机「无线调试」页看端口",
    },
    {
      case: "跨网直连（手机装了 Tailscale）",
      command: `crossdive phone connect ${tailnetTarget}`,
      note:
        report.tailscale == null
          ? "本机没有 tailscale CLI：先装 Tailscale 并登录，再重跑 crossdive phone net"
          : androidOnline
            ? undefined
            : androidAny
              ? `tailnet 里的 android 节点当前 offline（${androidAny.host}）：在手机上打开 Tailscale 再重跑本命令`
              : "tailnet 里没有 android 节点：手机装 Tailscale 登录同一 tailnet",
    },
    {
      case: "手机不在 tailnet（跳板机 + ssh 端口转发 adb）",
      command: `【${hopLabel}】adb -a nodaemon server start ; 【本机】ssh -N -L 5037:127.0.0.1:5037 ${hopArg} ; 【本机】ADB_SERVER_SOCKET=tcp:127.0.0.1:5037 crossdive devices`,
      note: hop
        ? `跳板机 ${hop.host}（${hop.ip}）此刻在线；它必须能直连手机的 无线调试 端口`
        : "先在能直连手机的机器上起 adb server，再用 ssh 把 5037 拉到本机",
    },
    {
      case: "家宽公网 IP 直连 adb（不推荐）",
      command: `# 不做：家里路由器把 5555 映射到手机 = 把**无鉴权**的 adb 交给全网扫描器`,
      note: "替代只有两条且有优先级：① 手机装 Tailscale 走 100.64/10（第 2 条）；② 手机不在 tailnet 就走跳板机 ssh 转发（第 3 条）。都不需要开公网端口。",
    },
  ];
}

/* ------------------------------------------------------------------ *
 * 默认依赖（真机）
 * ------------------------------------------------------------------ */

interface CliLocation {
  path: string;
  source: string;
}

export function findTailscale(env: NodeJS.ProcessEnv = process.env): CliLocation | null {
  const explicit = (env.TAILSCALE_PATH ?? "").trim();
  if (explicit && existsSync(explicit)) return { path: explicit, source: "TAILSCALE_PATH" };

  const exe = process.platform === "win32" ? "tailscale.exe" : "tailscale";
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (existsSync(candidate)) return { path: candidate, source: "PATH" };
  }

  const defaults =
    process.platform === "darwin"
      ? [
          "/opt/homebrew/bin/tailscale",
          "/usr/local/bin/tailscale",
          "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        ]
      : process.platform === "win32"
        ? ["C:\\Program Files\\Tailscale\\tailscale.exe"]
        : ["/usr/bin/tailscale", "/usr/local/bin/tailscale", "/usr/sbin/tailscale"];
  for (const candidate of defaults) {
    if (existsSync(candidate)) return { path: candidate, source: "default-path" };
  }
  return null;
}

async function probeSerial(adbPath: string, serial: string, timeoutMs: number): Promise<ProbeOutcome> {
  const started = Date.now();
  try {
    const { stdout } = await execFileAsync(adbPath, ["-s", serial, "shell", "echo", "ok"], {
      timeout: timeoutMs,
      maxBuffer: 1 << 18,
    });
    if (/\bok\b/.test(stdout)) return { ok: true, ms: Date.now() - started };
    return { ok: false, reason: "error", detail: stdout.trim().slice(0, 120) || "无输出" };
  } catch (err) {
    const e = err as { killed?: boolean; signal?: string; stdout?: string; stderr?: string; message?: string };
    const detail = `${e.stderr ?? ""}\n${e.stdout ?? ""}`.trim() || (e.message ?? "");
    if (e.killed && (e.signal === "SIGTERM" || e.signal === "SIGKILL")) {
      return { ok: false, reason: "timeout", detail: `${timeoutMs}ms 内无回音` };
    }
    const lastLine = detail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
    return { ok: false, reason: classifyAdbError(detail), detail: lastLine?.slice(0, 120) };
  }
}

function defaultDeps(env: NodeJS.ProcessEnv): PhoneNetDeps {
  return {
    listLocalIPv4: () => listLocalIPv4(),
    async tailscaleStatus() {
      const cli = findTailscale(env);
      if (!cli) return null;
      try {
        const { stdout } = await execFileAsync(cli.path, ["status", "--json"], { timeout: 4000, maxBuffer: 4 << 20 });
        return { cli: cli.path, raw: stdout };
      } catch (err) {
        const e = err as { stdout?: string };
        // 非零退出但仍有 JSON（比如需要 sudo）时照样用。
        if (e.stdout && e.stdout.includes("{")) return { cli: cli.path, raw: e.stdout };
        return { cli: cli.path, raw: "" };
      }
    },
    async adbDevices() {
      const adb = findAdb(env);
      if (!adb.path) return { adbPath: null, raw: "", error: "adb 未找到（ADB_PATH / PATH / 默认安装路径都未命中）" };
      try {
        const { stdout } = await execFileAsync(adb.path, ["devices", "-l"], { timeout: 5000, maxBuffer: 1 << 20 });
        return { adbPath: adb.path, raw: stdout };
      } catch (err) {
        const e = err as { message?: string };
        return { adbPath: adb.path, raw: "", error: e.message ?? "adb devices -l 失败" };
      }
    },
    probe: (serial, ms) => probeSerial(String(env.ADB_PATH ?? "") || (findAdb(env).path ?? "adb"), serial, ms),
  };
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

export async function runPhoneNet(
  options: RunPhoneNetOptions = {}
): Promise<{ report: PhoneNetReport; text: string; notes: string[] }> {
  const env = options.env ?? process.env;
  const timeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const deps: PhoneNetDeps = { ...defaultDeps(env), ...options.deps };
  const notes: string[] = [];

  // 1. tailscale 先跑：本机网卡要靠它自报的 100.x 认领 utun。
  const tsRaw = await deps.tailscaleStatus().catch(() => null);
  const tsReport = tsRaw?.raw ? parseTailscaleStatus(tsRaw.raw) : null;
  if (tsRaw) {
    if (!tsReport) notes.push("tailscale status --json 解析失败（跳过 tailnet 段）");
    else tsReport.cli = tsRaw.cli;
  } else {
    notes.push("本机没有 tailscale CLI（跳过 tailnet 段）");
  }

  // 2. 本机 IPv4
  const tailscaleIps = [tsReport?.self.ip, ...(tsReport?.android ?? []).map((a) => a.ip)].filter(
    (ip): ip is string => Boolean(ip)
  );
  const localWithTailscale = deps.listLocalIPv4().map((l) =>
    l.tailscale || !tailscaleIps.includes(l.address) ? l : { ...l, tailscale: true, role: "tailscale" as LocalRole }
  );

  // 3. adb devices -l
  const adb = await deps.adbDevices().catch((err: unknown) => ({ adbPath: null, raw: "", error: String(err) }));
  const adbDevices = parseAdbDevices(adb.raw ?? "");
  if (adb.error) notes.push(`adb: ${adb.error}`);
  else if (adbDevices.length === 0) notes.push("adb 当前没有任何设备（手机开「无线调试」后 crossdive phone connect 或 adb connect）");

  // 4. 逐台 1.5 s 探活（只 echo，不动状态）
  const devices: DeviceReport[] = [];
  for (const d of adbDevices) {
    const { address, kind } = classifyAddress(d.serial, localWithTailscale);
    if (!adb.adbPath) {
      devices.push({ serial: d.serial, address, kind, reachable: false, reason: "no-adb", state: d.state });
      continue;
    }
    if (d.state !== "device") {
      // 已明确 unauthorized / offline 的不必再花 1.5 s。
      const reason: ProbeReason = d.state === "unauthorized" ? "unauthorized" : d.state === "offline" ? "offline" : "error";
      devices.push({ serial: d.serial, address, kind, reachable: false, reason, state: d.state });
      continue;
    }
    const probe = await deps.probe(d.serial, timeoutMs);
    devices.push({
      serial: d.serial,
      address,
      kind,
      reachable: probe.ok,
      reason: probe.ok ? null : (probe.reason ?? "error"),
      state: d.state,
      ms: probe.ms,
      detail: probe.detail,
    });
  }

  const base = { local: localWithTailscale, tailscale: tsReport, devices };
  const recipes = buildRecipes(base);
  const ok = devices.some((d) => d.reachable) || (tsReport?.onlineAndroid ?? 0) > 0;
  const report: PhoneNetReport = { ok, ...base, recipes };

  return { report, text: formatPhoneNet(report, notes), notes };
}

/* ------------------------------------------------------------------ *
 * 文本渲染
 * ------------------------------------------------------------------ */

const KIND_LABEL: Record<AddressKind, string> = {
  "mDNS": "mDNS",
  loopback: "loopback",
  lan: "lan(同网段)",
  tailnet: "tailnet(100.64/10)",
  public: "public(其它)",
};

const REASON_LABEL: Record<ProbeReason, string> = {
  unauthorized: "未授权(手机上点允许)",
  offline: "offline",
  timeout: "超时(1.5s)",
  unreachable: "连不上",
  error: "报错",
  "no-adb": "无 adb",
};

function pad(s: string, width: number): string {
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}

function clip(s: string, width: number): string {
  return s.length <= width ? s : `${s.slice(0, width - 1)}…`;
}

function shortTime(iso: string | undefined): string {
  if (!iso) return "";
  return iso.replace("T", " ").replace(/\.\d+Z$/, "Z").slice(0, 16);
}

export function formatPhoneNet(report: PhoneNetReport, notes: string[] = []): string {
  const lines: string[] = ["phone net · 只读诊断（不 pair / 不 connect / 不改设备状态）", ""];

  lines.push(`本机 IPv4 · ${report.local.length}`);
  for (const l of report.local) {
    const tag = l.tailscale ? "tailscale" : l.role;
    lines.push(`  ${pad(l.iface, 10)}${pad(l.cidr, 22)}${tag}`);
  }

  if (!report.tailscale) {
    lines.push("", "tailscale · 不可用（跳过）");
  } else {
    const t = report.tailscale;
    lines.push("", `tailscale · ${t.version ?? "?"} · ${t.backendState ?? "?"} · ${t.cli}`);
    lines.push(`  self     ${t.self.name} · ${t.self.ip ?? "无 100.x"} · ${t.self.online ? "online" : "offline"}`);
    lines.push(`  android  ${t.android.length} 个 · 在线 ${t.onlineAndroid}`);
    for (const a of t.android) {
      const state = a.online ? "online " : "offline";
      lines.push(`    ${state}  ${pad(a.ip ?? "无 100.x", 18)}${pad(a.host, 26)}${a.lastSeen ? `最后在线 ${shortTime(a.lastSeen)}` : ""}`.trimEnd());
    }
    if (t.onlineOthers.length > 0) {
      const others = t.onlineOthers.slice(0, 3).map((o) => `${o.host}${o.ip ? `(${o.ip})` : ""}`).join(" · ");
      lines.push(`  其它在线  ${others}`);
    }
  }

  lines.push("", `adb devices -l · ${report.devices.length} 台`);
  for (const d of report.devices) {
    const mark = d.reachable ? "✓" : "✗";
    const tail = d.reachable ? `${d.ms ?? "?"}ms` : REASON_LABEL[d.reason ?? "error"] + (d.detail ? ` · ${d.detail}` : "");
    lines.push(`  ${mark} ${pad(clip(d.serial, 34), 36)}${pad(KIND_LABEL[d.kind], 20)}${tail}`);
  }

  lines.push("", "怎么连（可直接抄）");
  report.recipes.forEach((r, i) => {
    lines.push(`  ${i + 1}) ${r.case}`);
    lines.push(`     → ${r.command}`);
    if (r.note) lines.push(`       · ${r.note}`);
  });

  const reachable = report.devices.filter((d) => d.reachable);
  const lanUp = reachable.filter((d) => d.kind === "lan").length;
  const tailnetUp = reachable.filter((d) => d.kind === "tailnet").length;
  const verdict: string[] = [];
  verdict.push(lanUp > 0 ? `同网段可用（${lanUp} 台可达）` : "同网段没有可达设备");
  if (!report.tailscale) verdict.push("跨网暂不可用（无 tailscale CLI）");
  else if (report.tailscale.onlineAndroid > 0) verdict.push(`tailnet 有 ${report.tailscale.onlineAndroid} 个 android 在线 → 跨网可用`);
  else verdict.push(`tailnet 里 ${report.tailscale.android.length} 个 android 全部 offline → 跨网暂不可用（手机需联外网 + 打开 Tailscale）`);
  if (tailnetUp > 0) verdict.push(`已有 ${tailnetUp} 台设备经 100.64/10 直连`);
  lines.push("", `结论: ${verdict.join("；")}${report.ok ? "" : "（当前无可用路径）"}`);

  for (const n of notes) lines.push(`注: ${n}`);
  return lines.join("\n");
}
