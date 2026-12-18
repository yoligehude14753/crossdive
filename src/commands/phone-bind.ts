/**
 * `crossdive phone bind` — put the phone on the same tailnet as this Mac, then point
 * adb at it. Two commands, no relay, no account of ours.
 *
 * Why the phone needs an app: `adbd` only *listens*; stock Android never dials out to
 * a computer. So "computer reaches phone over the internet" needs something on the
 * phone that joins a network overlay — twice-paired Tailscale is the cheapest option,
 * and it survives network changes on its own.
 *
 * What this command does, in order:
 *   1. `tailscale status` — is this Mac on a tailnet at all?
 *   2. print a QR (Play Store link) + the exact phone steps, since the phone side is
 *      install → sign in with the same account → toggle on;
 *   3. wait for an android peer to appear online, take its 100.x address;
 *   4. `adb connect <100.x>:<port>` and verify with `shell echo ok`;
 *   5. remember the endpoint so later `crossdive phone ...` calls reuse it.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { getAdbConnector } from "../runtime/adb-connector.js";
import { endpointKey, loadHealth, recordOutcome, saveHealth, type Endpoint } from "../runtime/phone-link.js";

const execFileAsync = promisify(execFile);

const TAILSCALE_CANDIDATES = [
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
  "/usr/bin/tailscale",
];

const PLAY_STORE = "https://play.google.com/store/apps/details?id=com.tailscale.ipn";

export interface PhoneBindOptions {
  /** Wireless-debugging port on the phone. Wireless debugging picks a random one. */
  port?: string;
  /** Force the phone's adbd onto the fixed 5555 port (needs a LAN/USB connection once). */
  fixedPort?: boolean;
  /** How long to wait for the phone to show up online. */
  waitSec?: number;
  /** Skip the QR (scripts / CI). */
  noQr?: boolean;
  json?: boolean;
}

export interface PhoneBindStep {
  step: string;
  detail: string;
  ok?: boolean;
}

export interface PhoneBindResult {
  ok: boolean;
  tailscale: { binary: string; loggedIn: boolean; selfIp?: string; androidPeers: Array<{ name: string; ip: string; online: boolean }> };
  steps: PhoneBindStep[];
  qr?: string;
  endpoint?: { address: string; reachable: boolean; error?: string };
  command?: string;
}

function adbBinary(): string {
  for (const candidate of [
    process.env.ADB_PATH,
    path.join(process.env.HOME ?? "", "Library/Android/sdk/platform-tools/adb"),
    "/opt/homebrew/bin/adb",
    "/usr/local/bin/adb",
    "adb",
  ]) {
    if (candidate && (candidate === "adb" || existsSync(candidate))) return candidate;
  }
  return "adb";
}

/** A serial we can talk to right now (USB or same-LAN), used for the one-time tcpip switch. */
async function findLanSerial(): Promise<string | undefined> {
  const res = await run(adbBinary(), ["devices", "-l"], 10_000);
  if (!res.ok) return undefined;
  for (const line of res.stdout.split("\n").slice(1)) {
    const trimmed = line.trim();
    if (!trimmed || !/\sdevice\b/.test(trimmed)) continue;
    const serial = trimmed.split(/\s+/)[0];
    if (serial) return serial;
  }
  return undefined;
}

function findTailscale(): string | undefined {
  return TAILSCALE_CANDIDATES.find((p) => existsSync(p));
}

async function run(cmd: string, args: string[], timeout = 20_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { timeout });
    return { ok: true, stdout: String(stdout), stderr: String(stderr) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? e.message ?? "") };
  }
}

interface TailscalePeer {
  HostName?: string;
  OS?: string;
  TailscaleIPs?: string[];
  Online?: boolean;
}

async function tailscaleState(binary: string): Promise<PhoneBindResult["tailscale"]> {
  const res = await run(binary, ["status", "--json"]);
  if (!res.ok || !res.stdout.trim()) {
    return { binary, loggedIn: false, androidPeers: [] };
  }
  let parsed: { Self?: TailscalePeer; Peer?: Record<string, TailscalePeer> };
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    return { binary, loggedIn: false, androidPeers: [] };
  }
  const selfIp = parsed.Self?.TailscaleIPs?.[0];
  const androidPeers = Object.values(parsed.Peer ?? {})
    .filter((peer) => peer.OS === "android")
    .map((peer) => ({
      name: peer.HostName ?? "android",
      ip: peer.TailscaleIPs?.[0] ?? "",
      online: Boolean(peer.Online),
    }))
    .filter((peer) => peer.ip);
  return { binary, loggedIn: Boolean(selfIp), selfIp, androidPeers };
}

function qrFor(text: string): string | undefined {
  if (!existsSync("/opt/homebrew/bin/qrencode") && !existsSync("/usr/local/bin/qrencode")) return undefined;
  return text;
}

/** Phone side, in the fewest steps that actually work. */
function phoneSteps(): PhoneBindStep[] {
  return [
    { step: "1", detail: "手机上装 Tailscale（App Store / Play Store 都行），或者扫下面的码直达" },
    { step: "2", detail: "用**和这台 Mac 同一个账号**登录（Google / GitHub / 邮箱都行，跟电脑一致即可）" },
    { step: "3", detail: "打开开关（第一次会要 VPN 授权，允许；建议顺手打开「始终开启的 VPN」，重启后自动连）" },
    { step: "4", detail: "保持「开发者选项 → 无线调试」开着（端口已由本机固定成 5555，不用你抄任何 IP/端口）" },
    { step: "5", detail: "回来本机再跑一次：crossdive phone bind（手机上线后它自己连）" },
  ];
}

export async function runPhoneBind(opts: PhoneBindOptions = {}): Promise<PhoneBindResult> {
  const steps: PhoneBindStep[] = [];
  const binary = findTailscale();
  if (!binary) {
    return {
      ok: false,
      tailscale: { binary: "", loggedIn: false, androidPeers: [] },
      steps: [
        { step: "0", detail: "这台 Mac 没装 Tailscale：brew install --cask tailscale，或 https://tailscale.com/download/mac" },
        ...phoneSteps(),
      ],
    };
  }

  const ts = await tailscaleState(binary);
  steps.push({
    step: "1",
    detail: ts.loggedIn
      ? `Mac 已在 tailnet（${ts.selfIp}）`
      : "Mac 还没登录 tailnet —— 先跑 `tailscale up`，浏览器授权一次即可",
    ok: ts.loggedIn,
  });

  // One-time LAN/USB step that removes the "port changes every time" problem:
  // `adb tcpip 5555` makes adbd listen on a fixed port, so the tailnet endpoint
  // becomes <100.x>:5555 and stays valid until the phone reboots.
  let port = (opts.port ?? "").trim();
  let lanNote: string | undefined;
  if (!port && opts.fixedPort !== false) {
    const lan = await findLanSerial();
    if (lan) {
      const tcpip = await run(adbBinary(), ["-s", lan, "tcpip", "5555"], 20_000);
      // `adb tcpip` prints "restarting…" only when it actually changes something, so
      // ask the device back instead of grepping the message.
      const since = await run(adbBinary(), ["-s", lan, "shell", "getprop", "service.adb.tcp.port"], 10_000);
      const nowFixed = since.ok && since.stdout.trim() === "5555";
      if (nowFixed || /restarting in TCP mode port: 5555/i.test(tcpip.stdout + tcpip.stderr)) {
        port = "5555";
        lanNote = `手机 adbd 已在固定端口 5555（${lan}）；手机重启后在本机再跑一次本命令即可`;
      } else {
        lanNote = `手机在局域网里（${lan}），但没能切到固定端口 5555：${(tcpip.stderr || tcpip.stdout).trim().slice(0, 120)}`;
      }
    }
  }
  const waitSec = Math.max(0, opts.waitSec ?? 1);
  const deadline = Date.now() + waitSec * 1000;
  let state = ts;
  let target = state.androidPeers.find((peer) => peer.online);
  while (!target && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    state = await tailscaleState(binary);
    target = state.androidPeers.find((peer) => peer.online);
  }

  const online = state.androidPeers.filter((peer) => peer.online);
  steps.push({
    step: "2",
    detail: online.length > 0
      ? `tailnet 里在线 Android：${online.map((p) => `${p.name} ${p.ip}`).join("、")}`
      : `tailnet 里登记了 ${state.androidPeers.length} 台 Android，但**现在都不在线**（手机上 Tailscale 没开或没登录同一账号）`,
    ok: online.length > 0,
  });

  if (lanNote) steps.push({ step: "2b", detail: lanNote, ok: port === "5555" });
  const qrText = qrFor(PLAY_STORE);
  const result: PhoneBindResult = {
    ok: false,
    tailscale: state,
    steps: [...steps, ...phoneSteps()],
    ...(qrText && !opts.noQr ? { qr: qrText } : {}),
  };

  if (!target) return result;

  if (!port) port = "5555";
  if (!/^\d{2,5}$/.test(port)) {
    result.steps.push({
      step: "3",
      detail: `手机已在 tailnet（${target.ip}），还差无线调试端口：在手机「无线调试」页看到 \`${target.ip}:<端口>\` 后跑 crossdive phone bind --port <端口>`,
    });
    return result;
  }

  const address = `${target.ip}:${port}`;
  const adb = getAdbConnector();
  const connect = await adb.exec(["connect", address], { timeoutMs: 20_000 }).catch((err: Error) => ({
    ok: false,
    stdout: "",
    stderr: err.message,
  }));
  const verify = connect.ok ? await adb.exec(["-s", address, "shell", "echo", "ok"], { timeoutMs: 10_000 }).catch(() => ({ ok: false, stdout: "", stderr: "probe failed" })) : { ok: false, stdout: "", stderr: connect.stderr };
  const reachable = verify.ok && verify.stdout.trim() === "ok";

  result.endpoint = {
    address,
    reachable,
    ...(reachable ? {} : { error: (connect.stderr || verify.stderr || "连接失败").trim().slice(0, 200) }),
  };
  result.ok = reachable;
  result.command = `crossdive phone connect ${address}`;
  result.steps.push({
    step: "3",
    detail: reachable
      ? `adb 通了：${address}（以后直接用 ${result.command}，或 crossdive devices 里会一直有它）`
      : `adb 没连上 ${address}：${result.endpoint.error}`,
    ok: reachable,
  });

  if (reachable) {
    try {
      const endpoint: Endpoint = { kind: "tailscale", address, cost: 0 };
      const health = recordOutcome(loadHealth(), endpoint, { ok: true, ms: 0 });
      saveHealth(health);
      void endpointKey(endpoint);
    } catch {
      /* the bind itself already succeeded */
    }
  }
  return result;
}

export function formatPhoneBind(result: PhoneBindResult): string {
  const lines: string[] = [];
  lines.push("phone bind · 手机接进 tailnet（扫码 → 同账号登录 → 回本机连）");
  for (const step of result.steps) {
    const mark = step.ok === true ? "✓" : step.ok === false ? "✗" : "·";
    lines.push(`${mark} ${step.step}. ${step.detail}`);
  }
  if (result.qr) {
    lines.push("");
    lines.push("扫码装 Tailscale（已装可跳过）：");
    lines.push(`  ${result.qr}`);
    lines.push("  本机可直接渲染：qrencode -t ANSIUTF8 " + JSON.stringify(result.qr));
  }
  if (result.command) lines.push(`\n下一步：${result.command}`);
  return lines.join("\n");
}

/** Terminal QR rendering, used by the CLI when qrencode exists. */
export async function renderQr(text: string): Promise<string | undefined> {
  const binary = ["/opt/homebrew/bin/qrencode", "/usr/local/bin/qrencode"].find((p) => existsSync(p));
  if (!binary) return undefined;
  const res = await run(binary, ["-t", "ANSIUTF8", text]);
  return res.ok ? res.stdout : undefined;
}

export const phoneBindHelp = `crossdive phone bind [--port <端口>] [--wait <秒>] [--no-qr] [--json]

  把手机接进和这台 Mac 同一个 tailnet，然后用 adb 连它。手机端只需要装 Tailscale、
  登录同一个账号、打开开关；不需要我们的 App、不需要中继、不需要账号体系。

  --port <端口>   手机「无线调试」页显示的那个端口（每次重开都会变）
  --wait <秒>     等手机上线的最长时间，默认 1；扫完码可以 --wait 120
  --no-qr         不打印二维码
  --port <n>      直接指定端口（默认：自动把手机 adbd 固定到 5555）
  --no-fixed-port 不自动切固定端口（保留无线调试的随机端口）
  --wait <秒>     等手机上线
  --json          机器可读

为什么手机要装东西：adbd 只会“听”，原生 Android 不会主动连电脑，所以跨公网必须
在手机上加入一个 overlay 网络 —— Tailscale 是其中要装的东西最少的一个。
`;
