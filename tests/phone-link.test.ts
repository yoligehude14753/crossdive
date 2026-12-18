/**
 * `phone-link` — 入口名册 / 代价选路 / 退避重连。
 *
 * 全部注入假 `adb devices -l` / `adb mdns services` / `tailscale status --json` 与假探活：
 * 不碰真机、不依赖本机网络、不写真实 HOME。
 * 地址一律用文档地址（192.0.2.0/24、198.51.100.0/24、100.64.0.0/10），
 * 断言输出里不含真实设备序列号 / 内网地址。
 *
 * Run: node --import tsx --test tests/phone-link.test.ts
 */

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  BACKOFF_CAP_MS,
  BASE_PRIORITY,
  EXTERNAL_ATTEMPT_TIMEOUT_MS,
  FIRST_HOP_GRACE_MS,
  HEALTH_WINDOW,
  LAN_ATTEMPT_TIMEOUT_MS,
  costOf,
  discoverEndpoints,
  emptyHealth,
  endpointKey,
  ensurePhoneLink,
  failureRate,
  formatEndpoints,
  hostOf,
  isTailnetIp,
  loadHealth,
  nextBackoff,
  parseAdbDeviceList,
  parseMdnsServices,
  parseTailscaleAndroid,
  phoneLinkPath,
  rankEndpoints,
  recordOutcome,
  resetLinkRunState,
  saveHealth,
  summarizeTried,
  type Endpoint,
  type PhoneLinkDeps,
} from "../src/runtime/phone-link.js";

/** 整个测试文件的 HOME 落到临时目录：即便某处忘了 persist:false 也只脏临时区。 */
const HOME = mkdtempSync(path.join(tmpdir(), "crossdive-phonelink-"));
process.env.CROSSDIVE_HOME = HOME;

/* ------------------------------------------------------------------ *
 * fixtures（文档地址 / 假名字）
 * ------------------------------------------------------------------ */

const USB_SERIAL = "R58M0000TEST";

/** USB + 同网段 ip:port + 一个 mDNS 形态（offline）的序列号。 */
const DEVICES_RAW = [
  "List of devices attached",
  `${USB_SERIAL}\tdevice product:demo model:Pixel_Test device:demo transport_id:1`,
  "192.0.2.55:5555\tdevice product:demo model:Pixel_Test device:demo transport_id:2",
  "adb-2200-abc._adb-tls-connect._tcp\toffline product:demo model:Pixel_Test device:demo transport_id:3",
  "",
].join("\n");

/** 两条 connect 服务（含一条与上面 ip:port 重复）+ 一条配对服务（必须被忽略）。 */
const MDNS_RAW = [
  "List of discovered mdns services",
  "adb-2200-abc\t_adb-tls-connect._tcp\t192.0.2.60:37001",
  "adb-1920-lan\t_adb-tls-connect._tcp\t192.0.2.55:5555",
  "adb-9999-pair\t_adb-tls-pairing._tcp\t192.0.2.70:41234",
  "",
].join("\n");

/** 一台 android online、一台 android offline、一台 macOS online。 */
function tailscaleRaw(): string {
  return JSON.stringify({
    Version: "1.104.7-test",
    BackendState: "Running",
    Self: { HostName: "test-mac", OS: "macOS", TailscaleIPs: ["100.101.102.103"], Online: true },
    Peer: {
      "n-on": { HostName: "redmi-online", OS: "android", TailscaleIPs: ["100.101.102.200"], Online: true },
      "n-off": { HostName: "redmi-offline", OS: "android", TailscaleIPs: ["100.101.102.201"], Online: false },
      "n-mac": { HostName: "peer-mac", OS: "macOS", TailscaleIPs: ["100.101.102.104"], Online: true },
    },
  });
}

const EMPTY_DEVICES = "List of devices attached\n";
const EMPTY_MDNS = "List of discovered mdns services\n";

interface Call {
  kind: "probe" | "connect";
  target: string;
  at: number;
  timeoutMs: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function deps(over: Partial<PhoneLinkDeps> = {}, calls: Call[] = []): Partial<PhoneLinkDeps> {
  return {
    adbPath: async () => "/opt/homebrew/bin/adb",
    adbDevices: async () => ({ raw: DEVICES_RAW }),
    adbMdns: async () => ({ raw: MDNS_RAW }),
    tailscaleStatus: async () => ({ raw: tailscaleRaw() }),
    probe: async (serial, timeoutMs) => {
      calls.push({ kind: "probe", target: serial, at: Date.now(), timeoutMs });
      return { ok: true, ms: 5 };
    },
    connect: async (address, timeoutMs) => {
      calls.push({ kind: "connect", target: address, at: Date.now(), timeoutMs });
      return { ok: true, ms: 5 };
    },
    ...over,
  };
}

/* ------------------------------------------------------------------ *
 * 纯解析
 * ------------------------------------------------------------------ */

test("parseAdbDeviceList 保住带空格 / 括号的 mDNS 序列号", () => {
  const parsed = parseAdbDeviceList(DEVICES_RAW);
  assert.deepEqual(
    parsed.map((d) => [d.serial, d.state]),
    [
      [USB_SERIAL, "device"],
      ["192.0.2.55:5555", "device"],
      ["adb-2200-abc._adb-tls-connect._tcp", "offline"],
    ]
  );
});

test("parseMdnsServices 只收 _adb-tls-connect._tcp", () => {
  const services = parseMdnsServices(MDNS_RAW);
  assert.deepEqual(
    services.map((s) => [s.name, s.address]),
    [
      ["adb-2200-abc", "192.0.2.60:37001"],
      ["adb-1920-lan", "192.0.2.55:5555"],
    ]
  );
  assert.equal(parseMdnsServices("garbage\n").length, 0);
});

test("parseTailscaleAndroid 只留 android 节点（在线状态交给选路）", () => {
  const nodes = parseTailscaleAndroid(tailscaleRaw());
  assert.deepEqual(
    nodes.map((n) => [n.host, n.ip, n.online]),
    [
      ["redmi-online", "100.101.102.200", true],
      ["redmi-offline", "100.101.102.201", false],
    ]
  );
  assert.equal(parseTailscaleAndroid("").length, 0);
  assert.equal(parseTailscaleAndroid("not json").length, 0);
});

test("isTailnetIp / hostOf 只认 100.64/10 与 ip:port", () => {
  assert.equal(isTailnetIp("100.64.0.1"), true);
  assert.equal(isTailnetIp("100.127.255.255"), true);
  assert.equal(isTailnetIp("192.0.2.55"), false);
  assert.equal(isTailnetIp("100.128.0.1"), false);
  assert.equal(hostOf("100.101.102.200:40000"), "100.101.102.200");
  assert.equal(hostOf(USB_SERIAL), USB_SERIAL);
});

/* ------------------------------------------------------------------ *
 * 发现：入口名册
 * ------------------------------------------------------------------ */

test("discoverEndpoints: usb + lan + mDNS 去重 + tailscale 只收 online", async () => {
  const discovery = await discoverEndpoints({ deps: deps(), health: emptyHealth() });

  assert.deepEqual(
    discovery.endpoints.map((e) => `${e.kind}|${e.address}`),
    [
      `usb|${USB_SERIAL}`,
      "lan|192.0.2.55:5555",
      "mdns|adb-2200-abc._adb-tls-connect._tcp",
      "tailscale|100.101.102.200",
    ],
    "同 ip:port 的 mDNS 服务被 adb 那条吃掉；配对服务不进名册；offline 的 android 不进"
  );
  assert.deepEqual(
    discovery.sources,
    { adb: true, mdns: true, tailscale: true },
    "三个来源都命中"
  );
  assert.deepEqual(discovery.onlineSerials, [USB_SERIAL, "192.0.2.55:5555"]);
  assert.equal(discovery.endpoints.at(-1)?.candidate, true, "tailnet 端口未知 → candidate");
  assert.ok(discovery.notes.some((n) => n.includes("offline")), "offline 节点有说明");
  assert.equal(BASE_PRIORITY.usb, 0);
  assert.equal(BASE_PRIORITY.mdns, 0);
  assert.equal(BASE_PRIORITY.tailscale, 1);
  assert.equal(BASE_PRIORITY.manual, 2);
});

test("discoverEndpoints: 已连上的 100.x:port 把同名 tailnet 候选吃掉（不重复）", async () => {
  const raw = [
    "List of devices attached",
    "100.101.102.200:40000\tdevice product:demo model:Pixel_Test device:demo",
    "",
  ].join("\n");
  const discovery = await discoverEndpoints({
    deps: deps({ adbDevices: async () => ({ raw }), adbMdns: async () => ({ raw: EMPTY_MDNS }) }),
    health: emptyHealth(),
  });
  assert.deepEqual(
    discovery.endpoints.map((e) => `${e.kind}|${e.address}|${e.candidate ? "candidate" : "direct"}`),
    ["tailscale|100.101.102.200:40000|direct"]
  );
});

test("discoverEndpoints: 没 adb / 没 tailscale 也不抛，只留说明", async () => {
  const discovery = await discoverEndpoints({
    deps: deps({
      adbPath: async () => null,
      tailscaleStatus: async () => null,
      adbDevices: async () => ({ raw: "", error: "adb 未找到" }),
      adbMdns: async () => ({ raw: "", error: "adb 未找到" }),
    }),
    health: emptyHealth(),
  });
  assert.deepEqual(discovery.endpoints, []);
  assert.equal(discovery.sources.adb, false);
  assert.ok(discovery.notes.some((n) => n.includes("adb 未找到")));
  assert.ok(discovery.notes.some((n) => n.includes("tailscale")));
});

/* ------------------------------------------------------------------ *
 * 排序 / 代价
 * ------------------------------------------------------------------ */

const ROSTER: Endpoint[] = [
  { kind: "manual", address: "192.0.2.99:5555", cost: 0 },
  { kind: "tailscale", address: "100.101.102.200:40000", cost: 0 },
  { kind: "lan", address: "192.0.2.55:5555", cost: 0 },
  { kind: "usb", address: USB_SERIAL, cost: 0 },
  { kind: "mdns", address: "192.0.2.60:37001", cost: 0 },
];

test("rankEndpoints: 本机三档优先于 tailnet，手填最后", () => {
  const ranked = rankEndpoints(ROSTER, emptyHealth());
  assert.deepEqual(ranked.map((e) => e.kind), ["usb", "lan", "mdns", "tailscale", "manual"]);
  assert.deepEqual(ranked.map((e) => e.cost), [0, 0, 0, 1000, 2000]);
});

test("costOf = 档位×1000 + rtt + 失败率×8000；失败率高的被排后", () => {
  const ep: Endpoint = { kind: "lan", address: "192.0.2.55:5555", cost: 0 };
  let health = emptyHealth();
  health = recordOutcome(health, ep, { ok: true, ms: 282 });
  health = recordOutcome(health, ep, { ok: false, error: "探活失败" });
  health = recordOutcome(health, ep, { ok: true, ms: 282 });
  assert.equal(failureRate(health, ep), 1 / 3);
  assert.equal(costOf(ep, health), 2949, "282 + 8000/3 → 2949");

  const ranked = rankEndpoints(ROSTER, health);
  assert.deepEqual(
    ranked.map((e) => e.kind),
    ["usb", "mdns", "tailscale", "manual", "lan"],
    "lan 有 1/3 失败率 → 代价 2949，掉到 tailscale(1000) 与手填(2000) 之后"
  );

  // 连败 5 次 → 失败率 1 → 代价 8000，彻底垫底（手填只是 2000）。
  let bad = emptyHealth();
  for (let i = 0; i < HEALTH_WINDOW; i += 1) bad = recordOutcome(bad, ep, { ok: false, error: "探活失败" });
  const rankedBad = rankEndpoints(ROSTER, bad);
  assert.deepEqual(rankedBad.map((e) => e.kind), ["usb", "mdns", "tailscale", "manual", "lan"]);
  assert.equal(rankedBad.at(-1)?.cost, 8000);
});

test("nextBackoff: 0.5s×2 封顶 15s，抖动只缩短", () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6].map((n) => nextBackoff(n, () => 0)),
    [500, 1000, 2000, 4000, 8000, 15000, 15000]
  );
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map((n) => nextBackoff(n, () => 1)),
    [400, 800, 1600, 3200, 6400, 12000]
  );
  assert.equal(nextBackoff(30, () => 0), BACKOFF_CAP_MS);
  for (let n = 0; n < 12; n += 1) {
    const base = Math.min(500 * 2 ** n, BACKOFF_CAP_MS);
    const value = nextBackoff(n, () => Math.random());
    assert.ok(value <= base, `第 ${n} 次退避不该超过基准 ${base}`);
    assert.ok(value >= Math.round(base * 0.8), `第 ${n} 次退避最多打八折`);
  }
});

/* ------------------------------------------------------------------ *
 * 健康数据落盘
 * ------------------------------------------------------------------ */

test("health 文件：路径跟随 CROSSDIVE_HOME，读写往返，坏文件当空表", () => {
  const home = mkdtempSync(path.join(tmpdir(), "crossdive-link-home-"));
  const env = { CROSSDIVE_HOME: home };
  const file = phoneLinkPath(env);
  assert.equal(file, path.join(home, ".cache", "crossdive", "phone-link.json"));
  assert.deepEqual(loadHealth(env), emptyHealth(), "文件不存在 → 空表，不抛");

  const ep: Endpoint = { kind: "lan", address: "192.0.2.55:5555", cost: 0 };
  let health = recordOutcome(emptyHealth(), ep, { ok: true, ms: 282 }, new Date("2026-12-17T08:00:00Z"));
  health = recordOutcome(health, ep, { ok: false, error: "探活失败" }, new Date("2026-12-17T08:01:00Z"));
  const entry = health.endpoints[endpointKey(ep)];
  assert.equal(entry.rttMs, 282, "成功写 rttMs");
  assert.equal(entry.lastOkAt, "2026-12-17T08:00:00.000Z");
  assert.equal(entry.lastError, "探活失败", "失败写 lastError");
  assert.deepEqual(entry.recent, [true, false]);

  assert.equal(saveHealth(health, env), true);
  assert.deepEqual(loadHealth(env), health, "落盘后读回一模一样");

  // 坏 JSON / 结构不对 → 空表
  writeFileSync(file, "{not json");
  assert.deepEqual(loadHealth(env), emptyHealth());
  writeFileSync(file, JSON.stringify({ endpoints: { x: { recent: [true, "no", false], rttMs: 12 } } }));
  const sanitized = loadHealth(env);
  assert.deepEqual(sanitized.endpoints.x.recent, [true, false], "窗口里只留布尔");
  assert.equal(sanitized.endpoints.x.rttMs, 12);

  // 窗口只留最近 5 次
  let window = emptyHealth();
  for (let i = 0; i < 7; i += 1) window = recordOutcome(window, ep, { ok: i % 2 === 0 });
  assert.equal(window.endpoints[endpointKey(ep)].recent.length, HEALTH_WINDOW);
});

/* ------------------------------------------------------------------ *
 * 选路 + 重连
 * ------------------------------------------------------------------ */

test("ensurePhoneLink: 首选 1.5s 没回音就并发下一条，先到的赢", async () => {
  const t0 = Date.now();
  const timeline: Array<{ event: string; target: string; at: number }> = [];
  const prefer = "192.0.2.55:5555";

  const discoveryDeps = deps({
    adbDevices: async () => ({
      raw: [
        "List of devices attached",
        `${prefer}\tdevice product:demo model:Pixel_Test device:demo`,
        `${USB_SERIAL}\tdevice product:demo model:Pixel_Test device:demo`,
        "",
      ].join("\n"),
    }),
    adbMdns: async () => ({ raw: EMPTY_MDNS }),
    tailscaleStatus: async () => null,
    probe: async (serial) => {
      timeline.push({ event: "probe:start", target: serial, at: Date.now() - t0 });
      if (serial === prefer) {
        await sleep(300);
        timeline.push({ event: "probe:fail", target: serial, at: Date.now() - t0 });
        return { ok: false, ms: 300, error: "1500ms 内无回音" };
      }
      await sleep(20);
      timeline.push({ event: "probe:ok", target: serial, at: Date.now() - t0 });
      return { ok: true, ms: 20 };
    },
  });

  resetLinkRunState();
  const result = await ensurePhoneLink({
    deps: discoveryDeps,
    health: emptyHealth(),
    persist: false,
    prefer,
    graceMs: 60,
    timeoutMs: 2000,
  });

  assert.equal(result.ok, true);
  assert.equal(result.serial, USB_SERIAL);
  assert.equal(result.via, `usb:${USB_SERIAL}`);

  // 首选那条还在跑（另一条已经赢了就不等它），给它落定的时间再看时间线。
  await sleep(250);
  const preferFail = timeline.find((e) => e.event === "probe:fail");
  const secondStart = timeline.find((e) => e.target === USB_SERIAL && e.event === "probe:start");
  assert.ok(preferFail, `首选入口真的起过（时间线 ${JSON.stringify(timeline)}）`);
  assert.ok(secondStart, `下一条真的起过（时间线 ${JSON.stringify(timeline)}）`);
  assert.ok(
    secondStart!.at < preferFail!.at,
    `下一条要在首选回音之前并发起来（${secondStart!.at}ms vs ${preferFail!.at}ms）`
  );
  assert.equal(result.tried[0].endpoint.address, prefer, "首选排第一");
  assert.equal(result.tried[0].ok, false);
  assert.ok(result.tried.some((t) => t.ok && t.endpoint.serial === USB_SERIAL));
  assert.match(summarizeTried(result.tried), /1\) lan 192\.0\.2\.55:5555 ✗/);
  assert.match(summarizeTried(result.tried), new RegExp(`usb ${USB_SERIAL} ✓`));
});

test("ensurePhoneLink: 同一入口连败 2 次 → 本次运行内降档", async () => {
  let probes = 0;
  const oneDevice = deps({
    adbDevices: async () => ({
      raw: ["List of devices attached", `${USB_SERIAL}\tdevice product:demo model:Pixel_Test device:demo`, ""].join("\n"),
    }),
    adbMdns: async () => ({ raw: EMPTY_MDNS }),
    tailscaleStatus: async () => null,
    probe: async () => {
      probes += 1;
      return { ok: false, ms: 3, error: "探活失败" };
    },
  });

  resetLinkRunState();
  const opts = { deps: oneDevice, health: emptyHealth(), persist: false, timeoutMs: 500, graceMs: 50 };
  const first = await ensurePhoneLink(opts);
  const second = await ensurePhoneLink(opts);
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  assert.equal(probes, 2, "连败两次都真的打了设备");

  const third = await ensurePhoneLink(opts);
  assert.equal(third.ok, false);
  assert.equal(probes, 2, "第三次不再打设备（本次运行内已降档）");
  assert.match(third.tried[0].error ?? "", /降档/);
  resetLinkRunState();
  const fourth = await ensurePhoneLink(opts);
  assert.equal(probes, 3, "reset 之后才重新试");
});

test("ensurePhoneLink: 全失败 → ok:false + 每条原因", async () => {
  const calls: Call[] = [];
  const allFail = deps(
    {
      adbDevices: async () => ({
        raw: [
          "List of devices attached",
          `${USB_SERIAL}\tdevice product:demo model:Pixel_Test device:demo`,
          "192.0.2.55:5555\tdevice product:demo model:Pixel_Test device:demo",
          "",
        ].join("\n"),
      }),
      adbMdns: async () => ({ raw: EMPTY_MDNS }),
      tailscaleStatus: async () => null,
      probe: async (serial, timeoutMs) => {
        calls.push({ kind: "probe", target: serial, at: Date.now(), timeoutMs });
        return { ok: false, ms: 40, error: `${serial} 探活失败` };
      },
    },
    calls
  );

  resetLinkRunState();
  const result = await ensurePhoneLink({ deps: allFail, health: emptyHealth(), persist: false, timeoutMs: 800, graceMs: 40 });
  assert.equal(result.ok, false);
  assert.equal(result.via, undefined);
  assert.equal(result.tried.length, 2);
  assert.deepEqual(
    result.tried.map((t) => [t.endpoint.kind, t.ok]),
    [
      ["usb", false],
      ["lan", false],
    ]
  );
  assert.match(result.tried[0].error ?? "", /探活失败/);
  const summary = summarizeTried(result.tried);
  assert.match(summary, /✗/);
  assert.equal(summary.includes("undefined"), false);
});

test("ensurePhoneLink: tailnet 在线但端口未知 → 只当候选，不直连", async () => {
  const calls: Call[] = [];
  const onlyTailnet = deps(
    {
      adbPath: async () => null,
      adbDevices: async () => ({ raw: "", error: "adb 未找到" }),
      adbMdns: async () => ({ raw: "", error: "adb 未找到" }),
    },
    calls
  );

  resetLinkRunState();
  const result = await ensurePhoneLink({ deps: onlyTailnet, health: emptyHealth(), persist: false, timeoutMs: 500 });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0, "candidate 不发任何 adb 命令");
  assert.equal(result.tried.length, 1);
  assert.equal(result.tried[0].endpoint.candidate, true);
  assert.match(result.tried[0].error ?? "", /端口未知/);
});

test("ensurePhoneLink: prefer 不在名册 → 插一条 manual，先 connect 再探活", async () => {
  const calls: Call[] = [];
  const noRoster = deps(
    {
      adbDevices: async () => ({ raw: EMPTY_DEVICES }),
      adbMdns: async () => ({ raw: EMPTY_MDNS }),
      tailscaleStatus: async () => null,
    },
    calls
  );

  resetLinkRunState();
  const result = await ensurePhoneLink({
    deps: noRoster,
    health: emptyHealth(),
    persist: false,
    prefer: "192.0.2.99:5555",
    timeoutMs: 800,
    graceMs: 40,
  });

  assert.equal(result.ok, true);
  assert.equal(result.via, "manual:192.0.2.99:5555");
  assert.deepEqual(
    calls.map((c) => c.kind),
    ["connect", "probe"],
    "没连过的 ip:port 必须先 connect 再探活"
  );
  assert.equal(calls[0].target, "192.0.2.99:5555");
});

test("ensurePhoneLink: 连上过的入口直接探活，不重复 connect", async () => {
  const calls: Call[] = [];
  const claimed = deps(
    {
      adbDevices: async () => ({
        raw: ["List of devices attached", "192.0.2.55:5555\tdevice product:demo model:Pixel_Test device:demo", ""].join("\n"),
      }),
      adbMdns: async () => ({ raw: EMPTY_MDNS }),
      tailscaleStatus: async () => null,
    },
    calls
  );

  resetLinkRunState();
  const result = await ensurePhoneLink({ deps: claimed, health: emptyHealth(), persist: false, timeoutMs: 800, graceMs: 40 });
  assert.equal(result.ok, true);
  assert.equal(result.via, "lan:192.0.2.55:5555");
  assert.deepEqual(calls.map((c) => c.kind), ["probe"]);
});

test("ensurePhoneLink: 整体预算用尽也会给每条已发起的入口留下原因", async () => {
  const slow = deps({
    adbDevices: async () => ({
      raw: ["List of devices attached", `${USB_SERIAL}\tdevice product:demo model:Pixel_Test device:demo`, ""].join("\n"),
    }),
    adbMdns: async () => ({ raw: EMPTY_MDNS }),
    tailscaleStatus: async () => null,
    probe: async () => {
      await sleep(400);
      return { ok: true, ms: 400 };
    },
  });

  resetLinkRunState();
  const started = Date.now();
  const result = await ensurePhoneLink({ deps: slow, health: emptyHealth(), persist: false, timeoutMs: 150, graceMs: 50 });
  assert.equal(result.ok, false);
  assert.ok(Date.now() - started < 1200, "不该等到慢入口自己回来");
  assert.equal(result.tried.length, 1);
  assert.match(result.tried[0].error ?? "", /预算 150ms 用尽/);
});

test("超时口径：局域网 6s / 外部 20s / 首选宽限 1.5s", async () => {
  assert.equal(LAN_ATTEMPT_TIMEOUT_MS, 6000);
  assert.equal(EXTERNAL_ATTEMPT_TIMEOUT_MS, 20_000);
  assert.equal(FIRST_HOP_GRACE_MS, 1500);

  // 局域网入口：预算跟着 LAN 上限，探活 timeout 不会超过它。
  const calls: Call[] = [];
  const lanOnly = deps(
    {
      adbDevices: async () => ({ raw: ["List of devices attached", "192.0.2.55:5555\tdevice product:demo model:Pixel_Test device:demo", ""].join("\n") }),
      adbMdns: async () => ({ raw: EMPTY_MDNS }),
      tailscaleStatus: async () => null,
    },
    calls
  );
  resetLinkRunState();
  await ensurePhoneLink({ deps: lanOnly, health: emptyHealth(), persist: false, graceMs: 40 });
  assert.ok(calls[0].timeoutMs <= LAN_ATTEMPT_TIMEOUT_MS);
});

/* ------------------------------------------------------------------ *
 * 输出卫生 / 渲染
 * ------------------------------------------------------------------ */

test("formatEndpoints 渲染名册（含档位 / 代价 / 失败率）", async () => {
  const health = recordOutcome(emptyHealth(), { kind: "lan", address: "192.0.2.55:5555", cost: 0 }, { ok: false, error: "探活失败" });
  const discovery = await discoverEndpoints({ deps: deps(), health });
  const text = formatEndpoints(discovery, health);
  assert.match(text, /^phone-link 入口名册 · 4 条/);
  assert.match(text, /usb\s+R58M0000TEST/);
  assert.match(text, /candidate（端口未知）/);
  assert.match(text, /失败率 100%/);
});

test("报告里不出现真实序列号 / 内网地址（只用文档地址）", async () => {
  const discovery = await discoverEndpoints({ deps: deps(), health: emptyHealth() });
  resetLinkRunState();
  const result = await ensurePhoneLink({
    deps: deps({ probe: async () => ({ ok: false, ms: 2, error: "探活失败" }) }),
    health: emptyHealth(),
    persist: false,
    timeoutMs: 400,
    graceMs: 30,
  });
  const blob = `${JSON.stringify(discovery)}${formatEndpoints(discovery)}${JSON.stringify(result)}${summarizeTried(result.tried)}`;
  // Catch private ranges by shape — never embed a real address in a public repo.
  for (const re of [/\b10\.\d+\.\d+\.\d+/, /\b192\.168\.\d+\.\d+/, /\b172\.(1[6-9]|2\d|3[01])\.\d+\.\d+/]) {
    assert.equal(re.test(blob), false, `不该出现私网地址 ${re}`);
  }
  assert.match(blob, /192\.0\.2\./);
  assert.match(blob, /100\.101\.102\./);
});
