/**
 * `crossdive phone net` — 跨公网 / 跨网段诊断。
 *
 * 全部注入：假 `tailscale status --json`、假 `adb devices -l`、假探活，
 * 不碰真机、不依赖本机网络。IP 一律用文档地址（192.0.2.0/24、198.51.100.0/24、
 * 100.64.0.0/10），断言输出里不含真实设备序列号 / 内网地址。
 *
 * Run: node --import tsx --test tests/phone-net.test.ts
 */

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  buildRecipes,
  classifyAddress,
  classifyAdbError,
  findTailscale,
  formatPhoneNet,
  inCidr,
  isTailnetIp,
  listLocalIPv4,
  parseTailscaleStatus,
  PROBE_TIMEOUT_MS,
  runPhoneNet,
  TAILNET_CIDR,
  type LocalIPv4,
  type PhoneNetDeps,
} from "../src/commands/phone-net.js";

/* ------------------------------------------------------------------ *
 * fixtures（全部文档地址 / 假名字）
 * ------------------------------------------------------------------ */

const LOCAL: LocalIPv4[] = [
  { iface: "en0", address: "192.0.2.10", prefix: 24, cidr: "192.0.2.10/24", role: "physical", tailscale: false },
  { iface: "utun5", address: "198.51.100.7", prefix: 24, cidr: "198.51.100.7/24", role: "tunnel", tailscale: false },
  { iface: "utun4", address: "100.101.102.103", prefix: 32, cidr: "100.101.102.103/32", role: "tailscale", tailscale: true },
  { iface: "lo0", address: "127.0.0.1", prefix: 8, cidr: "127.0.0.1/8", role: "loopback", tailscale: false },
];

/** 两台：一台同网段、一台 tailnet。 */
const DEVICES_RAW = [
  "List of devices attached",
  "192.0.2.55:5555        device product:eos model:Redmi_Note_13_Pro device:eos transport_id:7",
  "100.101.102.200:41234  device product:eos model:Redmi_Note_13_Pro device:eos transport_id:9",
  "",
].join("\n");

/** 自机 macOS + 两个 peer：一个 macOS online，一个 android offline。 */
function tailscaleRaw(): string {
  return JSON.stringify({
    Version: "1.104.7-test",
    BackendState: "Running",
    TailscaleIPs: ["100.101.102.103", "fd7a:115c:a1e0::1"],
    Self: {
      HostName: "test-mac",
      DNSName: "test-mac.example.ts.net.",
      OS: "macOS",
      TailscaleIPs: ["100.101.102.103"],
      Online: true,
    },
    Peer: {
      "node-mac": {
        HostName: "peer-mac",
        DNSName: "peer-mac.example.ts.net.",
        OS: "macOS",
        TailscaleIPs: ["100.101.102.104"],
        Online: true,
        LastSeen: "0001-01-01T00:00:00Z",
      },
      "node-android": {
        HostName: "redmi-node",
        DNSName: "redmi-node.example.ts.net.",
        OS: "android",
        TailscaleIPs: ["100.101.102.200", "fd7a:115c:a1e0::2"],
        Online: false,
        LastSeen: "2026-12-11T10:48:24.1Z",
      },
    },
  });
}

interface ProbeCall {
  serial: string;
  timeoutMs: number;
}

function deps(
  overrides: Partial<PhoneNetDeps> = {},
  calls: ProbeCall[] = []
): Partial<PhoneNetDeps> {
  return {
    listLocalIPv4: () => LOCAL,
    tailscaleStatus: async () => ({ cli: "/opt/homebrew/bin/tailscale", raw: tailscaleRaw() }),
    adbDevices: async () => ({ adbPath: "/opt/homebrew/bin/adb", raw: DEVICES_RAW }),
    probe: async (serial, timeoutMs) => {
      calls.push({ serial, timeoutMs });
      return serial.startsWith("192.0.2.")
        ? { ok: true, ms: 12 }
        : { ok: false, reason: "timeout" as const, detail: "1500ms 内无回音" };
    },
    ...overrides,
  };
}

/* ------------------------------------------------------------------ *
 * IPv4 基础
 * ------------------------------------------------------------------ */

test("inCidr / isTailnetIp 只认 100.64/10", () => {
  assert.equal(inCidr("192.0.2.55", "192.0.2.10/24"), true);
  assert.equal(inCidr("192.0.3.55", "192.0.2.10/24"), false);
  assert.equal(inCidr("100.101.102.200", TAILNET_CIDR), true);
  assert.equal(inCidr("100.128.0.1", TAILNET_CIDR), false);
  assert.equal(isTailnetIp("100.64.0.1"), true);
  assert.equal(isTailnetIp("100.127.255.255"), true);
  assert.equal(isTailnetIp("192.0.2.122"), false);
  assert.equal(inCidr("not-an-ip", "192.0.2.0/24"), false);
});

test("listLocalIPv4 分开标注 physical / tunnel / tailscale / loopback", () => {
  const local = listLocalIPv4({
    en0: [{ address: "192.0.2.10", netmask: "255.255.255.0", family: "IPv4", cidr: "192.0.2.10/24" }],
    utun5: [{ address: "198.51.100.7", netmask: "255.255.255.0", family: "IPv4" }],
    utun4: [{ address: "100.101.102.103", netmask: "255.255.255.255", family: "IPv4" }],
    lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4" }],
    awdl0: [{ address: "fe80::1", netmask: "ffff::", family: "IPv6" }],
  });
  const byIface = Object.fromEntries(local.map((l) => [l.iface, l]));
  assert.equal(byIface.en0.role, "physical");
  assert.equal(byIface.utun5.role, "tunnel");
  assert.equal(byIface.utun4.role, "tailscale");
  assert.equal(byIface.utun4.tailscale, true);
  assert.equal(byIface.lo0.role, "loopback");
  assert.equal(byIface.awdl0, undefined, "IPv6 不列");
  assert.equal(byIface.utun5.cidr, "198.51.100.7/24", "没有 cidr 时按 netmask 反推前缀");
});

test("classifyAddress: mDNS / loopback / lan / tailnet / public", () => {
  assert.equal(classifyAddress("adb-abc123-xyz (2)._adb-tls-connect._tcp", LOCAL).kind, "mDNS");
  assert.equal(classifyAddress("adb-abc123-xyz._adb-tls-pairing._tcp", LOCAL).kind, "mDNS");
  assert.equal(classifyAddress("127.0.0.1:5037", LOCAL).kind, "loopback");
  assert.equal(classifyAddress("emulator-5554", LOCAL).kind, "loopback");
  assert.equal(classifyAddress("192.0.2.55:5555", LOCAL).kind, "lan");
  assert.equal(classifyAddress("100.101.102.200:41234", LOCAL).kind, "tailnet");
  assert.equal(classifyAddress("203.0.113.9:5555", LOCAL).kind, "public");

  // 同网段判定跟着本机网卡走：换一个 /24 就不是 lan。
  const other: LocalIPv4[] = LOCAL.map((l) => (l.iface === "en0" ? { ...l, cidr: "192.0.9.10/24" } : l));
  assert.equal(classifyAddress("192.0.2.55:5555", other).kind, "public");
});

test("classifyAdbError 把 adb 报错归到三类原因", () => {
  assert.equal(classifyAdbError("error: device unauthorized."), "unauthorized");
  assert.equal(classifyAdbError("error: device offline"), "offline");
  assert.equal(classifyAdbError("error: device 'x' not found"), "unreachable");
  assert.equal(classifyAdbError("adb: failed to connect: Connection refused"), "unreachable");
  assert.equal(classifyAdbError("command timed out"), "timeout");
  assert.equal(classifyAdbError("weird"), "error");
});

/* ------------------------------------------------------------------ *
 * tailscale status 解析
 * ------------------------------------------------------------------ */

test("parseTailscaleStatus: 自身节点 + 只按 OS=android 过滤", () => {
  const ts = parseTailscaleStatus(tailscaleRaw());
  assert.ok(ts);
  assert.equal(ts!.self.name, "test-mac");
  assert.equal(ts!.self.ip, "100.101.102.103");
  assert.equal(ts!.self.online, true);
  assert.equal(ts!.backendState, "Running");

  assert.equal(ts!.android.length, 1, "macOS peer 不算 android");
  assert.deepEqual(
    ts!.android.map((a) => [a.host, a.ip, a.online]),
    [["redmi-node", "100.101.102.200", false]]
  );
  assert.equal(ts!.onlineAndroid, 0);
  assert.equal(ts!.onlinePeers, 1);
  assert.deepEqual(ts!.onlineOthers.map((o) => o.host), ["peer-mac"]);
  assert.match(ts!.android[0].lastSeen ?? "", /^2026-12-11/);

  // 版本告警混进 stdout 也能解析（取第一个 { 到最后一个 }）。
  const noisy = `Warning: client version mismatch\n${tailscaleRaw()}\n`;
  assert.equal(parseTailscaleStatus(noisy)?.self.ip, "100.101.102.103");
  assert.equal(parseTailscaleStatus(""), null);
  assert.equal(parseTailscaleStatus("not json at all"), null);
});

/* ------------------------------------------------------------------ *
 * --json 结构
 * ------------------------------------------------------------------ */

test("runPhoneNet --json: 字段齐全 + 地址分类 + 可达性 + 四类配方", async () => {
  const calls: ProbeCall[] = [];
  const { report } = await runPhoneNet({ deps: deps({}, calls) });

  assert.deepEqual(Object.keys(report), ["ok", "local", "tailscale", "devices", "recipes"]);
  assert.equal(report.ok, true, "有一台可达就算有路");
  assert.equal(report.local.length, 4);
  assert.ok(report.tailscale);
  assert.equal(report.devices.length, 2);

  const [lanDev, tailnetDev] = report.devices;
  assert.equal(lanDev.serial, "192.0.2.55:5555");
  assert.equal(lanDev.kind, "lan");
  assert.equal(lanDev.reachable, true);
  assert.equal(lanDev.reason, null);
  assert.equal(lanDev.ms, 12);

  assert.equal(tailnetDev.kind, "tailnet");
  assert.equal(tailnetDev.address, "100.101.102.200:41234");
  assert.equal(tailnetDev.reachable, false);
  assert.equal(tailnetDev.reason, "timeout");

  assert.deepEqual(calls, [
    { serial: "192.0.2.55:5555", timeoutMs: PROBE_TIMEOUT_MS },
    { serial: "100.101.102.200:41234", timeoutMs: PROBE_TIMEOUT_MS },
  ]);
  assert.equal(PROBE_TIMEOUT_MS, 1500);

  // 四类配方，顺序固定，命令可直接抄。
  assert.deepEqual(
    report.recipes.map((r) => r.case),
    ["同一 Wi-Fi（同网段）", "跨网直连（手机装了 Tailscale）", "手机不在 tailnet（跳板机 + ssh 端口转发 adb）", "家宽公网 IP 直连 adb（不推荐）"]
  );
  assert.equal(report.recipes[0].command, "crossdive phone connect 192.0.2.55:5555");
  assert.equal(report.recipes[1].command, "crossdive phone connect 100.101.102.200:41234");
  assert.match(report.recipes[2].command, /adb -a nodaemon server start/);
  assert.match(report.recipes[2].command, /ssh -N -L 5037:127\.0\.0\.1:5037 <user>@100\.101\.102\.104/);
  assert.match(report.recipes[2].command, /ADB_SERVER_SOCKET=tcp:127\.0\.0\.1:5037 crossdive devices/);
  assert.match(report.recipes[3].command + (report.recipes[3].note ?? ""), /不推荐|不做/);
});

test("runPhoneNet --json 里没有真实序列号 / 内网地址", async () => {
  const { report } = await runPhoneNet({ deps: deps() });
  const json = JSON.stringify(report);
  // Catch private ranges by shape — never embed a real address in a public repo.
  for (const re of [/\b10\.\d+\.\d+\.\d+/, /\b192\.168\.\d+\.\d+/, /\b172\.(1[6-9]|2\d|3[01])\.\d+\.\d+/]) {
    assert.equal(re.test(json), false, `不该出现私网地址 ${re}`);
  }
  assert.match(json, /192\.0\.2\./);
});

/* ------------------------------------------------------------------ *
 * 边界
 * ------------------------------------------------------------------ */

test("没有 tailscale CLI: tailscale=null + 配方仍四条 + 文本标注跳过", async () => {
  const { report, text, notes } = await runPhoneNet({
    deps: deps({ tailscaleStatus: async () => null }),
  });
  assert.equal(report.tailscale, null);
  assert.equal(report.recipes.length, 4);
  assert.match(report.recipes[1].note ?? "", /没有 tailscale CLI/);
  assert.ok(notes.some((n) => /tailscale CLI/.test(n)));
  assert.match(text, /tailscale · 不可用（跳过）/);
  assert.match(text, /跨网暂不可用/);
});

test("全部不可达 → ok=false，原因是 unauthorized / offline / timeout", async () => {
  const raw = [
    "List of devices attached",
    "192.0.2.55:5555   unauthorized product:eos model:Redmi_Note_13_Pro device:eos",
    "192.0.2.56:5555   offline product:eos model:Redmi_Note_13_Pro device:eos",
    "100.101.102.200:41234 device product:eos model:Redmi_Note_13_Pro device:eos",
    "",
  ].join("\n");
  const calls: ProbeCall[] = [];
  const { report, text } = await runPhoneNet({
    deps: deps(
      {
        adbDevices: async () => ({ adbPath: "/opt/homebrew/bin/adb", raw }),
        probe: async (serial, timeoutMs) => {
          calls.push({ serial, timeoutMs });
          return { ok: false, reason: "timeout" as const };
        },
      },
      calls
    ),
  });

  assert.equal(report.ok, false, "没有可达设备 + 无在线 android");
  assert.deepEqual(
    report.devices.map((d) => [d.state, d.reason]),
    [["unauthorized", "unauthorized"], ["offline", "offline"], ["device", "timeout"]]
  );
  assert.equal(calls.length, 1, "已 unauthorized / offline 的设备不再花 1.5s 探活");
  assert.equal(calls[0].serial, "100.101.102.200:41234");
  assert.match(text, /未授权/);
  assert.match(text, /（当前无可用路径）/);
});

test("没有 adb / 没有设备也能出报告，不抛", async () => {
  const noAdb = await runPhoneNet({
    deps: deps({ adbDevices: async () => ({ adbPath: null, raw: "", error: "adb 未找到" }) }),
  });
  assert.deepEqual(noAdb.report.devices, []);
  assert.ok(noAdb.notes.some((n) => /adb/.test(n)));

  const noDevice = await runPhoneNet({
    deps: deps({ adbDevices: async () => ({ adbPath: "/opt/homebrew/bin/adb", raw: "List of devices attached\n" }) }),
  });
  assert.deepEqual(noDevice.report.devices, []);
  assert.equal(noDevice.report.ok, false);
  assert.match(noDevice.report.recipes[0].command, /crossdive phone connect <lan-ip>:<port>/);
});

test("文本输出四块齐全，且 tailnet / lan 标注可读", async () => {
  const { text } = await runPhoneNet({ deps: deps() });
  assert.match(text, /^phone net · 只读诊断/);
  assert.match(text, /本机 IPv4 · 4/);
  assert.match(text, /tailscale/);
  assert.match(text, /adb devices -l · 2 台/);
  assert.match(text, /lan\(同网段\)/);
  assert.match(text, /tailnet\(100\.64\/10\)/);
  assert.match(text, /怎么连（可直接抄）/);
  assert.match(text, /结论: 同网段可用（1 台可达）/);
  assert.match(text, /全部 offline → 跨网暂不可用/);
});

test("formatPhoneNet 空报告也不炸", () => {
  const text = formatPhoneNet({ ok: false, local: [], tailscale: null, devices: [], recipes: buildRecipes({ local: [], tailscale: null, devices: [] }) });
  assert.match(text, /本机 IPv4 · 0/);
  assert.match(text, /adb devices -l · 0 台/);
});

test("findTailscale: TAILSCALE_PATH > PATH > 平台默认路径", () => {
  assert.equal(findTailscale({ TAILSCALE_PATH: "/bin/sh", PATH: "" })?.source, "TAILSCALE_PATH");

  const dir = mkdtempSync(path.join(tmpdir(), "crossdive-ts-"));
  const fake = path.join(dir, process.platform === "win32" ? "tailscale.exe" : "tailscale");
  writeFileSync(fake, "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(findTailscale({ PATH: dir })?.path, fake);

  // 本机真装了 tailscale（brew / 官方 pkg）时，不给 PATH 也能靠默认路径命中；没装就是 null。
  const byDefault = findTailscale({ PATH: "" });
  assert.ok(byDefault === null || byDefault.source === "default-path");
});
