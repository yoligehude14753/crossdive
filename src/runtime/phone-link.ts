/**
 * CrossDive runtime: 手机连接（phone-link）—— 入口名册 + 代价选路 + 退避重连。
 *
 * 机制来源（只读调研，见 `internal/research/familiar-patterns.md` §1–§7、§5 与
 * `internal/research/onboarding-audit.md` 的 Android 段）：
 *   - 不把"连着"当布尔值，存**入口名册**：每条入口有 `kind` 与最近质量；
 *   - 三档优先级：usb / lan / mdns = 0 → tailscale / public = 1 → 中继 / 手填 = 2；
 *   - 代价 = `basePriority × 1000 + rtt + 失败率 × 8s`，失败率取最近 5 次；
 *   - 首选入口 1.5 s 没回音就**并发**试下一条，先到的赢；
 *   - 同一入口连续失败 2 次 → 本次运行内降档，不再试；
 *   - 握手/探活上限：局域网 6 s，外部 20 s；
 *   - 退避 0.5 s ×2 封顶 15 s，±20% 抖动**只缩短**（三端同节拍会让入口一起冲）。
 *
 * Freefall 是纯 macOS 桌面产品，手机链路不参考它；这里用的是「入口名册 + 代价选路」模型，
 * 不照搬 Freefall 的实现。本文件因此只依赖 adb / tailscale 两个外部命令，且全部可注入。
 *
 * 设计约束：
 *   - 不 import `src/drivers/android.ts`（它会 import 本文件，避免循环依赖）；
 *   - 不 import `src/commands/*`（doctor / phone-net 会把 drivers registry 拖进来）；
 *     因此这里自带一份极小的 adb / tailscale 解析，只解析本模块要用的字段。
 *   - 所有落盘都在 `<CROSSDIVE_HOME|~>/.cache/crossdive/phone-link.json`，读失败一律当空。
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/* ------------------------------------------------------------------ *
 * 常量（数字来自一套已在生产跑通的远程连接实现，见 README 的设计说明）
 * ------------------------------------------------------------------ */

/** 每档一千毫秒：保证"降一档"永远比 rtt / 失败率的大波动更值钱。 */
export const PRIORITY_STEP_MS = 1000;
/** 失败率换算成毫秒的系数：cost = rtt + failRate × 8 s。 */
export const FAILURE_PENALTY_MS = 8000;
/** 失败率窗口：最近 5 次。 */
export const HEALTH_WINDOW = 5;
/** 首选入口 1.5 s 没回音 → 并发起下一条。 */
export const FIRST_HOP_GRACE_MS = 1500;
/** 退避：0.5 s 起，×2。 */
export const BACKOFF_BASE_MS = 500;
/** 退避封顶 15 s。 */
export const BACKOFF_CAP_MS = 15_000;
/** 局域网/本机入口的握手上限。 */
export const LAN_ATTEMPT_TIMEOUT_MS = 6000;
/** tailnet / 手填 / 公网入口的握手上限。 */
export const EXTERNAL_ATTEMPT_TIMEOUT_MS = 20_000;
/** 单次探活（`adb shell echo ok`）的默认上限。 */
export const DEFAULT_PROBE_TIMEOUT_MS = 1500;

/** kind → 基础优先级（越小越先用）。 */
export const BASE_PRIORITY = {
  usb: 0,
  lan: 0,
  mdns: 0,
  tailscale: 1,
  manual: 2,
} as const;

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

export type EndpointKind = keyof typeof BASE_PRIORITY;

export interface Endpoint {
  kind: EndpointKind;
  address: string;
  serial?: string;
  /** 排完序的代价（ms）。discoverEndpoints / rankEndpoints 负责填。 */
  cost: number;
  /**
   * tailnet 节点在线但端口未知时只算「候选」：不直连、不在本轮尝试，
   * 只进 tried 摘要提醒用户去手机上看无线调试端口。
   */
  candidate?: boolean;
}

export interface LinkOutcome {
  ok: boolean;
  ms?: number;
  error?: string;
}

/** 单条入口的健康数据（落盘，最近 5 次窗口）。 */
export interface EndpointHealth {
  /** 最近一次成功的往返（ms）。 */
  rttMs?: number;
  lastOkAt?: string;
  lastError?: string;
  /** 最近 5 次结果，true = 成功。 */
  recent: boolean[];
}

export interface PhoneLinkHealthFile {
  version: 1;
  /** key = `endpointKey(endpoint)`（地址归一化后的小写串）。 */
  endpoints: Record<string, EndpointHealth>;
}

export interface PhoneLinkSources {
  adb: boolean;
  mdns: boolean;
  tailscale: boolean;
}

export interface DiscoveryResult {
  /** 已按 cost 升序排好。 */
  endpoints: Endpoint[];
  /** 可读的采集说明（缺 adb、tailnet 全 offline 等）。 */
  notes: string[];
  sources: PhoneLinkSources;
  /** `adb devices -l` 里 state === "device" 的 serial，用于判断"要不要先 connect"。 */
  onlineSerials: string[];
  adbPath?: string;
}

export interface LinkAttempt {
  endpoint: Endpoint;
  ok: boolean;
  ms: number;
  error?: string;
}

export interface EnsurePhoneLinkResult {
  ok: boolean;
  /** 连通后可直接喂给 `adb -s` 的串（USB 是设备序列号，网络入口一般是 ip:port）。 */
  serial?: string;
  /** 命中的入口，`kind:address` 形式。 */
  via?: string;
  tried: LinkAttempt[];
}

/**
 * 外部命令依赖。测试全部注入，不碰真机；默认真实现见 `defaultDeps()`。
 */
export interface PhoneLinkDeps {
  adbPath(): Promise<string | null>;
  /** `adb devices -l` 的 stdout。 */
  adbDevices(): Promise<{ raw: string; error?: string }>;
  /** `adb mdns services` 的 stdout。 */
  adbMdns(): Promise<{ raw: string; error?: string }>;
  /** `tailscale status --json` 的 stdout；`null` = 没装。 */
  tailscaleStatus(): Promise<{ raw: string } | null>;
  probe(serial: string, timeoutMs: number): Promise<LinkOutcome>;
  connect(address: string, timeoutMs: number): Promise<LinkOutcome>;
}

export interface DiscoverOptions {
  env?: NodeJS.ProcessEnv;
  deps?: Partial<PhoneLinkDeps>;
  /** 注入健康数据（测试）；不传则读盘。 */
  health?: PhoneLinkHealthFile;
}

export interface EnsurePhoneLinkOptions extends DiscoverOptions {
  /** 用户点名的入口（`crossdive phone connect <addr>` 传进来的地址）→ 钉到最前。 */
  prefer?: string;
  /** 整体预算（ms）。默认：本机/局域网入口 6 s，出现外部入口 20 s。 */
  timeoutMs?: number;
  /** 首选入口的独占宽限（ms），默认 1500。 */
  graceMs?: number;
  /** 是否落盘健康数据，默认 true（测试传 false）。 */
  persist?: boolean;
  now?: () => number;
}

/* ------------------------------------------------------------------ *
 * 归一化 / 地址小工具
 * ------------------------------------------------------------------ */

const HOSTPORT_RE = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/;
const MDNS_RE = /_adb-tls-connect\._tcp|_adb\._tcp|\.local$/i;

/** 文档地址：100.64.0.0/10 是 CGNAT，也是 tailnet 的网段。 */
export function isTailnetIp(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return false;
    const n = Number(p);
    if (n > 255) return false;
    nums.push(n);
  }
  return nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127;
}

export function isHostPort(address: string): boolean {
  return HOSTPORT_RE.test(address.trim());
}

/** `ip:port` → `ip`，其它原样返回（USB 序列号、mDNS 名不截断）。 */
export function hostOf(address: string): string {
  const m = HOSTPORT_RE.exec(address.trim());
  return m ? m[1] : address.trim();
}

/** 健康数据的 key：地址归一化（小写、去空白、去首尾空格）。 */
export function endpointKey(endpoint: Endpoint): string {
  return endpoint.address.trim().toLowerCase().replace(/\s+/g, " ");
}

/** mDNS 名去掉 `adb-xxx (2)._adb-tls-connect._tcp` 里的重复序号与后缀，作去重键。 */
export function mdnsBaseToken(serial: string): string | undefined {
  if (!MDNS_RE.test(serial)) return undefined;
  return serial
    .replace(/\s*\(\d+\)\s*/g, "")
    .replace(/_adb-tls-connect\._tcp$/i, "")
    .replace(/_adb\._tcp$/i, "")
    .replace(/\.local$/i, "")
    .trim()
    .toLowerCase();
}

/* ------------------------------------------------------------------ *
 * 纯函数：代价 / 排序 / 退避
 * ------------------------------------------------------------------ */

export function emptyHealth(): PhoneLinkHealthFile {
  return { version: 1, endpoints: {} };
}

function recentOf(health: PhoneLinkHealthFile, endpoint: Endpoint): boolean[] {
  const entry = health.endpoints[endpointKey(endpoint)];
  return Array.isArray(entry?.recent) ? entry.recent.slice(-HEALTH_WINDOW) : [];
}

/** 失败率 = 最近 5 次里失败的比例（0 次记录 → 0）。 */
export function failureRate(health: PhoneLinkHealthFile, endpoint: Endpoint): number {
  const recent = recentOf(health, endpoint);
  if (recent.length === 0) return 0;
  return recent.filter((ok) => !ok).length / recent.length;
}

/** `basePriority × 1000 + rttMs + 失败率 × 8000`。 */
export function costOf(endpoint: Endpoint, health: PhoneLinkHealthFile = emptyHealth()): number {
  const rtt = health.endpoints[endpointKey(endpoint)]?.rttMs ?? 0;
  const base = BASE_PRIORITY[endpoint.kind] ?? 2;
  return Math.round(base * PRIORITY_STEP_MS + Math.max(0, rtt) + failureRate(health, endpoint) * FAILURE_PENALTY_MS);
}

/** 按代价升序；同价保持 usb → lan → mdns → tailscale → manual，再按地址字典序。 */
export function rankEndpoints(endpoints: Endpoint[], health: PhoneLinkHealthFile = emptyHealth()): Endpoint[] {
  const order: EndpointKind[] = ["usb", "lan", "mdns", "tailscale", "manual"];
  return endpoints
    .map((e) => ({ ...e, cost: costOf(e, health) }))
    .sort(
      (a, b) =>
        a.cost - b.cost ||
        order.indexOf(a.kind) - order.indexOf(b.kind) ||
        a.address.localeCompare(b.address)
    );
}

/**
 * 退避序列：0.5 s × 2^n，封顶 15 s；抖动 ±20% 且**只缩短**
 * （`rand()` = 0 → 原值，`rand()` → 1 → 打八折）。
 */
export function nextBackoff(attempt: number, rand: () => number = Math.random): number {
  const n = Math.max(0, Math.min(30, Math.floor(Number.isFinite(attempt) ? attempt : 0)));
  const raw = BACKOFF_BASE_MS * Math.pow(2, n);
  const capped = Math.min(raw, BACKOFF_CAP_MS);
  const r = Math.max(0, Math.min(1, rand()));
  return Math.round(capped * (1 - 0.2 * r));
}

/* ------------------------------------------------------------------ *
 * 纯函数：解析（adb / mDNS / tailscale）
 * ------------------------------------------------------------------ */

export interface RawAdbDevice {
  serial: string;
  state: string;
  model?: string;
}

const ADB_STATE_RE = /\s+(device|offline|unauthorized|no permissions|recovery|sideload|bootloader|connecting|authorizing)\b/;

/**
 * `adb devices -l` 解析。序列号里可能有空格和括号
 * （`adb-xxxx (2)._adb-tls-connect._tcp`），所以状态词一律从右往左找。
 */
export function parseAdbDeviceList(raw: string): RawAdbDevice[] {
  const out: RawAdbDevice[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trimEnd();
    if (!text || /^List of devices/i.test(text) || /^\*/.test(text)) continue;
    const m = ADB_STATE_RE.exec(text);
    if (!m) continue;
    const serial = text.slice(0, m.index).trim();
    if (!serial) continue;
    const rest = text.slice(m.index + m[0].length).trim();
    const model = /\bmodel:(\S+)/.exec(rest)?.[1];
    out.push({ serial, state: m[1], ...(model ? { model } : {}) });
  }
  return out;
}

export interface MdnsService {
  /** 服务名（不含服务类型），通常形如 `adb-<id>-<suffix>`。 */
  name: string;
  service: string;
  /** `ip:port` */
  address: string;
}

/**
 * `adb mdns services` 解析：
 *   List of discovered mdns services
 *   adb-xxxx-yyyy   _adb-tls-connect._tcp   192.0.2.55:37411
 * 只收 `_adb-tls-connect._tcp`（配对服务 `_adb-tls-pairing._tcp` 不能当入口）。
 */
export function parseMdnsServices(raw: string, service = "_adb-tls-connect._tcp"): MdnsService[] {
  const out: MdnsService[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || /^List of discovered/i.test(text)) continue;
    const parts = text.split(/\s+/);
    if (parts.length < 3) continue;
    const address = parts[parts.length - 1];
    const svc = parts[parts.length - 2];
    const name = parts.slice(0, parts.length - 2).join(" ");
    if (svc.toLowerCase() !== service.toLowerCase()) continue;
    if (!HOSTPORT_RE.test(address)) continue;
    out.push({ name, service: svc, address });
  }
  return out;
}

export interface TailscaleAndroidNode {
  host: string;
  ip?: string;
  online: boolean;
}

/** `tailscale status --json`：只留 `OS: android` 且**在线**的节点。 */
export function parseTailscaleAndroid(raw: string): TailscaleAndroidNode[] {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let json: unknown;
  try {
    json = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return [];
  }
  const peers = (json as { Peer?: Record<string, unknown> })?.Peer;
  if (!peers || typeof peers !== "object") return [];
  const out: TailscaleAndroidNode[] = [];
  for (const peer of Object.values(peers) as Array<Record<string, unknown>>) {
    if (!peer || typeof peer !== "object") continue;
    if (String(peer.OS ?? "").toLowerCase() !== "android") continue;
    const ips = Array.isArray(peer.TailscaleIPs) ? (peer.TailscaleIPs as unknown[]) : [];
    const ip = ips.find((v): v is string => typeof v === "string" && isTailnetIp(v));
    out.push({
      host: String(peer.HostName ?? peer.DNSName ?? "android"),
      ...(ip ? { ip } : {}),
      online: peer.Online === true,
    });
  }
  return out.sort((a, b) => Number(b.online) - Number(a.online) || a.host.localeCompare(b.host));
}

/* ------------------------------------------------------------------ *
 * 健康数据：读 / 写 / 记账
 * ------------------------------------------------------------------ */

/** `<CROSSDIVE_HOME|~>/.cache/crossdive/phone-link.json` */
export function phoneLinkPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.CROSSDIVE_HOME ?? "").trim();
  const base = override ? path.resolve(override) : os.homedir();
  return path.join(base, ".cache", "crossdive", "phone-link.json");
}

/** 读盘：缺失 / 损坏 / 结构不对一律返回空表（这个模块读路径从不抛）。 */
export function loadHealth(env: NodeJS.ProcessEnv = process.env): PhoneLinkHealthFile {
  const file = phoneLinkPath(env);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return emptyHealth();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyHealth();
  }
  const endpoints = (parsed as { endpoints?: unknown })?.endpoints;
  if (!endpoints || typeof endpoints !== "object") return emptyHealth();
  const clean: Record<string, EndpointHealth> = {};
  for (const [key, value] of Object.entries(endpoints as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const v = value as Record<string, unknown>;
    const recent = Array.isArray(v.recent) ? v.recent.filter((x): x is boolean => typeof x === "boolean").slice(-HEALTH_WINDOW) : [];
    clean[key] = {
      ...(typeof v.rttMs === "number" && Number.isFinite(v.rttMs) ? { rttMs: Math.round(v.rttMs) } : {}),
      ...(typeof v.lastOkAt === "string" ? { lastOkAt: v.lastOkAt } : {}),
      ...(typeof v.lastError === "string" ? { lastError: v.lastError } : {}),
      recent,
    };
  }
  return { version: 1, endpoints: clean };
}

/** 写盘：`mkdir -p` + tmp + rename（半个文件永远不会被读到）。返回是否写成功。 */
export function saveHealth(health: PhoneLinkHealthFile, env: NodeJS.ProcessEnv = process.env): boolean {
  const file = phoneLinkPath(env);
  const dir = path.dirname(file);
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(health, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
    return true;
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清不掉 tmp 也不影响主流程 */
    }
    return false;
  }
}

/**
 * 记一次结果：失败写 `lastError`，成功写 `rttMs` / `lastOkAt`；
 * 两种情况都往最近 5 次窗口里塞一条。**纯函数**，返回新对象。
 */
export function recordOutcome(
  health: PhoneLinkHealthFile,
  endpoint: Endpoint,
  result: LinkOutcome,
  at: Date = new Date()
): PhoneLinkHealthFile {
  const key = endpointKey(endpoint);
  const prev = health.endpoints[key];
  const recent = [...(prev?.recent ?? []), result.ok].slice(-HEALTH_WINDOW);
  const entry: EndpointHealth = { ...(prev ?? { recent: [] }), recent };
  if (result.ok) {
    entry.lastOkAt = at.toISOString();
    if (typeof result.ms === "number" && Number.isFinite(result.ms)) entry.rttMs = Math.round(Math.max(0, result.ms));
    delete entry.lastError;
  } else if (result.error) {
    entry.lastError = result.error.slice(0, 200);
  }
  return { version: 1, endpoints: { ...health.endpoints, [key]: entry } };
}

/* ------------------------------------------------------------------ *
 * 本次运行内的降档状态（连败 2 次）
 * ------------------------------------------------------------------ */

const runFailures = new Map<string, number>();
const runDown = new Set<string>();

/** 测试用：清掉"本次运行内降档"的记忆。CLI 每次进程重启天然是空的。 */
export function resetLinkRunState(): void {
  runFailures.clear();
  runDown.clear();
}

function noteFailure(endpoint: Endpoint): void {
  const key = endpointKey(endpoint);
  const next = (runFailures.get(key) ?? 0) + 1;
  runFailures.set(key, next);
  if (next >= 2) runDown.add(key);
}

function noteSuccess(endpoint: Endpoint): void {
  const key = endpointKey(endpoint);
  runFailures.delete(key);
  runDown.delete(key);
}

/* ------------------------------------------------------------------ *
 * 发现：入口名册
 * ------------------------------------------------------------------ */

function kindForAdbSerial(serial: string): EndpointKind {
  if (MDNS_RE.test(serial)) return "mdns";
  const host = HOSTPORT_RE.exec(serial)?.[1];
  if (!host) return "usb";
  return isTailnetIp(host) ? "tailscale" : "lan";
}

export async function discoverEndpoints(opts: DiscoverOptions = {}): Promise<DiscoveryResult> {
  const env = opts.env ?? process.env;
  const deps: PhoneLinkDeps = { ...defaultDeps(env), ...opts.deps };
  const health = opts.health ?? loadHealth(env);
  const notes: string[] = [];
  const sources: PhoneLinkSources = { adb: false, mdns: false, tailscale: false };

  const collected: Endpoint[] = [];
  const seen = new Set<string>();
  const take = (endpoint: Endpoint): void => {
    const keys = [endpointKey(endpoint)];
    const host = hostOf(endpoint.address);
    if (host !== endpoint.address.trim()) keys.push(host.toLowerCase());
    if (endpoint.serial) {
      keys.push(endpoint.serial.trim().toLowerCase());
      const token = mdnsBaseToken(endpoint.serial);
      if (token) keys.push(`mdns:${token}`);
    }
    const tokenOfAddress = mdnsBaseToken(endpoint.address);
    if (tokenOfAddress) keys.push(`mdns:${tokenOfAddress}`);
    if (keys.some((k) => seen.has(k))) return;
    for (const k of keys) seen.add(k);
    collected.push({ ...endpoint, cost: 0 });
  };

  /* 1) adb devices -l：USB（无冒号）、ip:port、以及 mDNS 形态的序列号 */
  const adbPath = await deps.adbPath().catch(() => null);
  let onlineSerials: string[] = [];
  if (!adbPath) {
    notes.push("adb 未找到（ADB_PATH / PATH / 默认安装路径都未命中）→ 只看得到 tailnet 候选");
  } else {
    const devices = await deps.adbDevices().catch((err: unknown) => ({ raw: "", error: String(err) }));
    if (devices.error) notes.push(`adb devices -l: ${devices.error.slice(0, 160)}`);
    const parsed = parseAdbDeviceList(devices.raw ?? "");
    sources.adb = parsed.length > 0;
    onlineSerials = parsed.filter((d) => d.state === "device").map((d) => d.serial);
    for (const d of parsed) {
      if (d.state === "unauthorized") notes.push(`${d.serial}: 未授权（手机上的「允许 USB 调试」弹框要点掉）`);
      take({ kind: kindForAdbSerial(d.serial), address: d.serial, serial: d.serial, cost: 0 });
    }
    if (parsed.length === 0 && !devices.error) {
      notes.push("adb devices -l 里没有设备（手机开「无线调试」后先 connect 一次）");
    }

    /* 2) mDNS：`adb mdns services` 的 _adb-tls-connect._tcp，序列号与 ip:port 都给 */
    const mdns = await deps.adbMdns().catch((err: unknown) => ({ raw: "", error: String(err) }));
    if (mdns.error) notes.push(`adb mdns services: ${mdns.error.slice(0, 160)}`);
    const services = parseMdnsServices(mdns.raw ?? "");
    // `adb mdns services` 有时是空表（系统 mDNS 后端没起来），但 adb 自己已经通过对等发现
    // 连上了一台 mDNS 设备 —— 那种"设备已经在"也算 mDNS 来源命中。
    sources.mdns = services.length > 0 || parsed.some((d) => kindForAdbSerial(d.serial) === "mdns");
    for (const s of services) {
      const serial = `${s.name}${s.service.startsWith(".") ? "" : "."}${s.service}`;
      take({ kind: "mdns", address: s.address, serial, cost: 0 });
    }
  }

  /* 3) tailscale：只把 online 的 android 当候选（端口未知 → candidate） */
  const ts = await deps.tailscaleStatus().catch(() => null);
  if (!ts) {
    notes.push("没有 tailscale CLI（跳过 tailnet 入口）");
  } else if (!ts.raw.trim()) {
    notes.push("tailscale status --json 无输出（跳过 tailnet 入口）");
  } else {
    const nodes = parseTailscaleAndroid(ts.raw);
    if (nodes.length === 0) notes.push("tailnet 里没有 android 节点");
    for (const node of nodes) {
      if (!node.online || !node.ip) {
        notes.push(`tailnet: ${node.host} offline（不计入名册）`);
        continue;
      }
      sources.tailscale = true;
      take({ kind: "tailscale", address: node.ip, serial: node.ip, cost: 0, candidate: true });
    }
  }

  const endpoints = rankEndpoints(collected, health);
  return { endpoints, notes, sources, onlineSerials, ...(adbPath ? { adbPath } : {}) };
}

/** 名册的可读渲染（报告 / CLI 直接用）。 */
export function formatEndpoints(result: DiscoveryResult, health?: PhoneLinkHealthFile): string {
  const lines: string[] = [
    `phone-link 入口名册 · ${result.endpoints.length} 条` +
      `（adb ${result.sources.adb ? "✓" : "✗"} / mDNS ${result.sources.mdns ? "✓" : "✗"} / tailscale ${result.sources.tailscale ? "✓" : "✗"}）`,
  ];
  result.endpoints.forEach((e, i) => {
    const tags = [`档 ${BASE_PRIORITY[e.kind]}`, `cost ${e.cost}`];
    if (e.candidate) tags.push("candidate（端口未知）");
    if (health) {
      const rate = failureRate(health, e);
      if (rate > 0) tags.push(`失败率 ${Math.round(rate * 100)}%`);
    }
    lines.push(`  ${String(i + 1).padStart(2)}. ${e.kind.padEnd(9)} ${e.address}${e.serial && e.serial !== e.address ? ` (serial ${e.serial})` : ""} · ${tags.join(" · ")}`);
  });
  for (const n of result.notes) lines.push(`  注: ${n}`);
  return lines.join("\n");
}

/* ------------------------------------------------------------------ *
 * 选路 + 重连
 * ------------------------------------------------------------------ */

interface AttemptCtx {
  deps: PhoneLinkDeps;
  deadline: number;
  now: () => number;
  onlineSerials: Set<string>;
}

interface AttemptOutcome {
  record: LinkAttempt;
  serial?: string;
}

function attemptTimeout(kind: EndpointKind): number {
  return kind === "tailscale" || kind === "manual" ? EXTERNAL_ATTEMPT_TIMEOUT_MS : LAN_ATTEMPT_TIMEOUT_MS;
}

function migrateError(err: unknown): string {
  const text = String((err as { message?: string })?.message ?? err ?? "");
  return text.trim().slice(0, 200) || "未知错误";
}

async function attemptEndpoint(endpoint: Endpoint, ctx: AttemptCtx): Promise<AttemptOutcome> {
  const started = ctx.now();
  const left = Math.max(200, ctx.deadline - ctx.now());
  const budget = Math.min(attemptTimeout(endpoint.kind), left);
  const claimed =
    ctx.onlineSerials.has(endpoint.address) || (endpoint.serial ? ctx.onlineSerials.has(endpoint.serial) : false);
  const needsConnect = isHostPort(endpoint.address) && !claimed;
  const record = (partial: { ok: boolean; error?: string }): AttemptOutcome => ({
    record: { endpoint, ok: partial.ok, ms: Math.max(0, ctx.now() - started), ...(partial.error ? { error: partial.error } : {}) },
  });

  let target = endpoint.serial ?? endpoint.address;

  if (needsConnect) {
    let connected: LinkOutcome;
    try {
      connected = await ctx.deps.connect(endpoint.address, budget);
    } catch (err) {
      return record({ ok: false, error: `adb connect 异常：${migrateError(err)}` });
    }
    if (!connected.ok) {
      return record({
        ok: false,
        error: connected.error ?? `adb connect 失败（${connected.ms ?? 0}ms）`,
      });
    }
    target = endpoint.address;
  }

  const probeBudget = Math.min(budget, Math.max(200, ctx.deadline - ctx.now()));
  try {
    const probed = await ctx.deps.probe(target, probeBudget);
    if (probed.ok) return { record: { endpoint, ok: true, ms: Math.max(0, ctx.now() - started) }, serial: target };
    return record({ ok: false, error: probed.error ?? `探活在 ${probeBudget}ms 内没有回音` });
  } catch (err) {
    return record({ ok: false, error: `探活异常：${migrateError(err)}` });
  }
}

/** 等 `promise` 落定，最多 `ms`；返回谁先到——同时把输掉的定时器清掉，不留悬空 timer。 */
function raceWithTimeout(promise: Promise<void>, ms: number): Promise<"signal" | "grace"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("grace"), Math.max(0, ms));
    void promise.then(() => {
      clearTimeout(timer);
      resolve("signal");
    });
  });
}

/** `prefer` 命中（地址或序列号）→ 钉到最前；没命中就插一条 manual 入口在最前。 */
export function pinPreferred(endpoints: Endpoint[], prefer: string): Endpoint[] {
  const want = prefer.trim().toLowerCase();
  if (!want) return endpoints;
  const index = endpoints.findIndex(
    (e) => endpointKey(e) === want || (e.serial ?? "").trim().toLowerCase() === want
  );
  if (index >= 0) {
    const hit = endpoints[index];
    return [hit, ...endpoints.slice(0, index), ...endpoints.slice(index + 1)];
  }
  return [{ kind: "manual", address: prefer.trim(), cost: BASE_PRIORITY.manual * PRIORITY_STEP_MS }, ...endpoints];
}

export async function ensurePhoneLink(opts: EnsurePhoneLinkOptions = {}): Promise<EnsurePhoneLinkResult> {
  const env = opts.env ?? process.env;
  const deps: PhoneLinkDeps = { ...defaultDeps(env), ...opts.deps };
  const now = opts.now ?? (() => Date.now());
  let health = opts.health ?? loadHealth(env);

  const discovery = await discoverEndpoints({ env, deps: opts.deps, health });
  const ranked = rankEndpoints(discovery.endpoints, health);
  const plan = opts.prefer ? pinPreferred(ranked, opts.prefer) : ranked;
  if (plan.length === 0) {
    if (opts.persist !== false) saveHealth(health, env);
    return { ok: false, tried: [] };
  }

  const hasExternal = plan.some((e) => e.kind === "tailscale" || e.kind === "manual");
  const budget = opts.timeoutMs ?? (hasExternal ? EXTERNAL_ATTEMPT_TIMEOUT_MS : LAN_ATTEMPT_TIMEOUT_MS);
  const graceMs = opts.graceMs ?? FIRST_HOP_GRACE_MS;
  const ctx: AttemptCtx = {
    deps,
    deadline: now() + Math.max(200, budget),
    now,
    onlineSerials: new Set(discovery.onlineSerials),
  };

  const tagged: Array<{ rank: number; record: LinkAttempt }> = [];
  const attemptable: Array<{ endpoint: Endpoint; rank: number }> = [];

  plan.forEach((endpoint, rank) => {
    const key = endpointKey(endpoint);
    if (endpoint.candidate) {
      tagged.push({
        rank,
        record: {
          endpoint,
          ok: false,
          ms: 0,
          error: "tailscale 节点在线但端口未知（candidate）：不直连，去手机「无线调试」页看端口",
        },
      });
      return;
    }
    if (runDown.has(key)) {
      tagged.push({
        rank,
        record: { endpoint, ok: false, ms: 0, error: "同一入口连续失败 2 次 → 本次运行内降档，不再尝试" },
      });
      return;
    }
    attemptable.push({ endpoint, rank });
  });

  let winner: AttemptOutcome | undefined;
  const waiters: Array<() => void> = [];
  const wakeUp = (): void => {
    const all = waiters.splice(0);
    for (const w of all) w();
  };
  const waitSignal = (): Promise<void> =>
    new Promise<void>((resolve) => {
      waiters.push(resolve);
    });

  const launch = (slot: { endpoint: Endpoint; rank: number }): void => {
    inflight += 1;
    launched.push({ slot, at: now() });
    void attemptEndpoint(slot.endpoint, ctx).then((outcome) => {
      inflight -= 1;
      settled.add(slot.rank);
      if (outcome.record.ok) {
        noteSuccess(slot.endpoint);
        if (!winner) winner = outcome;
      } else {
        noteFailure(slot.endpoint);
      }
      health = recordOutcome(health, slot.endpoint, {
        ok: outcome.record.ok,
        ms: outcome.record.ms,
        error: outcome.record.error,
      });
      tagged.push({ rank: slot.rank, record: outcome.record });
      wakeUp();
    });
  };

  let inflight = 0;
  const launched: Array<{ slot: { endpoint: Endpoint; rank: number }; at: number }> = [];
  const settled = new Set<number>();
  let next = 0;
  if (attemptable.length > 0) {
    launch(attemptable[next]);
    next += 1;
  }

  // 首选独占 graceMs；到点没回音就并发起下一条，先到的赢。
  while (!winner && next < attemptable.length && now() < ctx.deadline) {
    if (inflight === 0) {
      launch(attemptable[next]);
      next += 1;
      continue;
    }
    const tag = await raceWithTimeout(waitSignal(), Math.min(graceMs, Math.max(1, ctx.deadline - now())));
    if (winner) break;
    if (tag === "grace" && next < attemptable.length) {
      launch(attemptable[next]);
      next += 1;
    }
    // tag === "signal"：某条落定但没赢 → 回到循环顶，排队空就立刻起下一条。
  }

  // 全部发出去了还没赢家：等它们把原因写完，最多等到整体预算。
  while (!winner && inflight > 0 && now() < ctx.deadline) {
    await raceWithTimeout(waitSignal(), Math.min(graceMs, Math.max(1, ctx.deadline - now())));
  }
  // 赢家已定：其余不再排队等，只留 200ms 收尾，让 tried 里带上原因。
  if (winner) {
    const until = now() + 200;
    while (inflight > 0 && now() < until) {
      await raceWithTimeout(waitSignal(), Math.max(10, until - now()));
    }
  }

  // 还没落定的入口补一条显式原因，别让 tried 里凭空少一条：
  // 赢了 → 这些是"先到的赢、其余取消"；没赢 → 整体预算用尽。
  for (const item of launched) {
    if (settled.has(item.slot.rank)) continue;
    tagged.push({
      rank: item.slot.rank,
      record: {
        endpoint: item.slot.endpoint,
        ok: false,
        ms: Math.max(0, now() - item.at),
        error: winner ? "已取消（下一条先连上）" : `整体预算 ${budget}ms 用尽，未等到回音`,
      },
    });
  }

  if (opts.persist !== false) saveHealth(health, env);

  const tried = tagged.sort((a, b) => a.rank - b.rank).map((t) => t.record);
  if (!winner) return { ok: false, tried };
  return {
    ok: true,
    ...(winner.serial ? { serial: winner.serial } : {}),
    via: `${winner.record.endpoint.kind}:${winner.record.endpoint.address}`,
    tried,
  };
}

/** tried 的一行中文摘要（android 驱动 / CLI 的错误行直接用）。 */
export function summarizeTried(tried: LinkAttempt[]): string {
  if (tried.length === 0) return "没有任何入口候选（adb 无设备、mDNS 无服务、tailnet 无在线 android）";
  return tried
    .map((t, i) => {
      const head = `${i + 1}) ${t.endpoint.kind} ${t.endpoint.address}`;
      return t.ok ? `${head} ✓ ${t.ms}ms` : `${head} ✗ ${t.error ?? "失败"}`;
    })
    .join("；");
}

/* ------------------------------------------------------------------ *
 * 默认真实现（adb / tailscale）
 * ------------------------------------------------------------------ */

function resolveHome(env: NodeJS.ProcessEnv): string {
  const override = (env.CROSSDIVE_HOME ?? "").trim();
  return override ? path.resolve(override) : os.homedir();
}

/** adb 位置：ADB_PATH → PATH → 平台默认安装路径。 */
export function resolveAdbBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = (env.ADB_PATH ?? "").trim();
  if (explicit && existsSync(explicit)) return explicit;
  const exe = process.platform === "win32" ? "adb.exe" : "adb";
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  // `CROSSDIVE_HOME` 只是数据目录覆盖，真机 SDK 仍可能装在真实 HOME 下 → 两个都试。
  const homes = [...new Set([resolveHome(env), os.homedir()])];
  const defaults =
    process.platform === "darwin"
      ? [
          ...homes.map((h) => path.join(h, "Library", "Android", "sdk", "platform-tools", exe)),
          "/opt/homebrew/bin/adb",
          "/usr/local/bin/adb",
        ]
      : process.platform === "win32"
        ? [
            path.join(
              env.LOCALAPPDATA ?? path.join(homes[0], "AppData", "Local"),
              "Android",
              "Sdk",
              "platform-tools",
              exe
            ),
          ]
        : [
            ...homes.map((h) => path.join(h, "Android", "Sdk", "platform-tools", exe)),
            "/usr/lib/android-sdk/platform-tools/adb",
            "/usr/bin/adb",
            "/usr/local/bin/adb",
          ];
  return defaults.find((p) => existsSync(p)) ?? null;
}

/** tailscale 位置：TAILSCALE_PATH → PATH → 平台默认安装路径。 */
export function resolveTailscaleBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = (env.TAILSCALE_PATH ?? "").trim();
  if (explicit && existsSync(explicit)) return explicit;
  const exe = process.platform === "win32" ? "tailscale.exe" : "tailscale";
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  const defaults =
    process.platform === "darwin"
      ? ["/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]
      : process.platform === "win32"
        ? ["C:\\Program Files\\Tailscale\\tailscale.exe"]
        : ["/usr/bin/tailscale", "/usr/local/bin/tailscale", "/usr/sbin/tailscale"];
  return defaults.find((p) => existsSync(p)) ?? null;
}

interface ExecOutcome {
  ok: boolean;
  stdout: string;
  stderr: string;
  killed: boolean;
  ms: number;
}

function exec(cmd: string, args: string[], timeoutMs: number): Promise<ExecOutcome> {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = (stdout ?? "").toString();
      const errText = (stderr ?? "").toString() || (err ? String(err.message ?? "") : "");
      resolve({
        ok: !err,
        stdout: out,
        stderr: errText,
        killed: Boolean(err && (err as { killed?: boolean }).killed),
        ms: Date.now() - started,
      });
    });
  });
}

function lastLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop() ?? ""
  );
}

function defaultDeps(env: NodeJS.ProcessEnv): PhoneLinkDeps {
  return {
    adbPath: async () => resolveAdbBinary(env),
    async adbDevices() {
      const adb = resolveAdbBinary(env);
      if (!adb) return { raw: "", error: "adb 未找到（ADB_PATH / PATH / 默认安装路径都未命中）" };
      const r = await exec(adb, ["devices", "-l"], 5000);
      if (!r.ok && !r.stdout.trim()) return { raw: "", error: lastLine(r.stderr) || "adb devices -l 失败" };
      return { raw: r.stdout };
    },
    async adbMdns() {
      const adb = resolveAdbBinary(env);
      if (!adb) return { raw: "", error: "adb 未找到" };
      const r = await exec(adb, ["mdns", "services"], 4000);
      if (!r.ok && !r.stdout.trim()) return { raw: "", error: lastLine(r.stderr) || "adb mdns services 失败" };
      return { raw: r.stdout };
    },
    async tailscaleStatus() {
      const cli = resolveTailscaleBinary(env);
      if (!cli) return null;
      const r = await exec(cli, ["status", "--json"], 4000);
      // 非零退出但仍有 JSON（比如要 sudo）时照样用。
      if (r.stdout.includes("{")) return { raw: r.stdout };
      return { raw: "" };
    },
    async probe(serial, timeoutMs) {
      const adb = resolveAdbBinary(env);
      if (!adb) return { ok: false, ms: 0, error: "adb 未找到" };
      const r = await exec(adb, ["-s", serial, "shell", "echo", "ok"], timeoutMs);
      if (r.ok && /\bok\b/.test(r.stdout)) return { ok: true, ms: r.ms };
      return {
        ok: false,
        ms: r.ms,
        error: r.killed ? `${timeoutMs}ms 内无回音` : lastLine(r.stderr || r.stdout) || "探活失败",
      };
    },
    async connect(address, timeoutMs) {
      const adb = resolveAdbBinary(env);
      if (!adb) return { ok: false, ms: 0, error: "adb 未找到" };
      const r = await exec(adb, ["connect", address], timeoutMs);
      const text = `${r.stdout}\n${r.stderr}`;
      const bad = /failed|cannot|refused|unable|unreachable|no route to host/i.test(text);
      if (r.ok && !bad && /(connected to|already connected)/i.test(text)) return { ok: true, ms: r.ms };
      return {
        ok: false,
        ms: r.ms,
        error: r.killed ? `${timeoutMs}ms 内无回音` : lastLine(text) || "adb connect 失败",
      };
    },
  };
}
