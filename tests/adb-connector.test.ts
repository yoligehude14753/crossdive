/**
 * AdbConnector: one shared adb server, on a private port, never `-a`.
 *
 * Everything here runs against a fake `adb` script and an injected port/listener probe,
 * so no test starts, kills or talks to the user's real adb server.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  AdbConnector,
  adbServerInfo,
  adbServerStateFile,
  candidateAdbPaths,
  crossdiveHome,
  getAdbConnector,
  isWildcardListener,
  parseLsofListeners,
  parseNetstatListeners,
  resetAdbConnector,
} from "../src/runtime/adb-connector.js";
import { appendTokenParam, helperAuthHeaders } from "../src/drivers/android.js";

/** Every test gets its own home so token/state files never collide. */
const HOME = mkdtempSync(path.join(os.tmpdir(), "crossdive-adb-"));
process.env.CROSSDIVE_HOME = HOME;

const FAKE_ADB = path.join(HOME, "adb");
writeFileSync(
  FAKE_ADB,
  `#!/usr/bin/env bash
set -u
LOG="\${FAKE_ADB_LOG:-/dev/null}"
printf 'CALL %s\\n' "$*" >>"$LOG"
cmd=""
skip=0
for a in "$@"; do
  if [ "$skip" = "1" ]; then skip=0; continue; fi
  case "$a" in
    -P|-s) skip=1; continue;;
  esac
  cmd="$a"; break
done
case "$cmd" in
  start-server) echo "daemon started successfully";;
  kill-server) echo "killed";;
  version)
    if [ "\${FAKE_ADB_NO_VERSION:-0}" = "1" ]; then echo "cannot connect to daemon" >&2; exit 1; fi
    echo "Android Debug Bridge version 1.0.41";;
  devices) printf 'List of devices attached\\nfake1\\tdevice product:fake model:Fake_Phone\\n';;
  slow)
    name="\${!#}"
    printf 'start %s\\n' "$name" >>"$LOG"
    sleep 0.15
    printf 'end %s\\n' "$name" >>"$LOG"
    echo "done $name";;
  *) echo "ok $*";;
esac
`,
  { mode: 0o755 }
);
chmodSync(FAKE_ADB, 0o755);

function logPath(name: string): string {
  const p = path.join(HOME, `${name}.log`);
  writeFileSync(p, "");
  return p;
}

function calls(file: string): string[] {
  return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

/** Deterministic connector: fake adb, injected port probe, injected listeners. */
function connector(opts: {
  log: string;
  port?: number;
  portRange?: [number, number];
  free?: (port: number) => boolean;
  listeners?: (port: number) => string[];
  stateFile?: string;
}): AdbConnector {
  process.env.FAKE_ADB_LOG = opts.log;
  delete process.env.FAKE_ADB_NO_VERSION;
  return new AdbConnector({
    adbPath: FAKE_ADB,
    env: { ...process.env, CROSSDIVE_HOME: HOME },
    port: opts.port,
    portRange: opts.portRange,
    stateFile: opts.stateFile ?? path.join(HOME, "state", `${path.basename(opts.log)}.json`),
    noSeed: true,
    portFree: async (p) => (opts.free ? opts.free(p) : true),
    listeners: async (p) => (opts.listeners ? opts.listeners(p) : [`127.0.0.1:${p}`]),
  });
}

/* ------------------------------------------------------------------ *
 * paths
 * ------------------------------------------------------------------ */

test("adb: CROSSDIVE_HOME overrides the cache home", () => {
  assert.equal(crossdiveHome({ CROSSDIVE_HOME: "/tmp/xd" }), "/tmp/xd");
  assert.equal(crossdiveHome({}), path.join(os.homedir(), ".cache", "crossdive"));
  assert.equal(adbServerStateFile({ CROSSDIVE_HOME: "/tmp/xd" }), "/tmp/xd/adb-server.json");
  assert.ok(candidateAdbPaths({ ADB_PATH: "/opt/adb" }).includes("/opt/adb"));
});

/* ------------------------------------------------------------------ *
 * port selection + state file
 * ------------------------------------------------------------------ */

test("adb: picks a port in 18000..19000 and records it with mode 0600", async () => {
  const log = logPath("fresh");
  const stateFile = path.join(HOME, "state", "fresh.json");
  const cd = connector({ log, portRange: [18000, 19000], free: (p) => p === 18042, stateFile });

  const info = await cd.ensureServer();
  assert.equal(info.port, 18042);
  assert.equal(info.source, "fresh");
  assert.equal(info.adbPath, FAKE_ADB);
  assert.ok(info.createdAt);

  const written = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.deepEqual(Object.keys(written).sort(), ["adbPath", "createdAt", "port", "source"]);
  assert.equal(written.port, 18042);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);

  const started = calls(log).filter((l) => l.includes("start-server"));
  assert.equal(started.length, 1);
  assert.match(started[0], /-P 18042 start-server/);
});

test("adb: reuses the cached port instead of allocating a new server", async () => {
  const log = logPath("reuse");
  const stateFile = path.join(HOME, "state", "reuse.json");

  const first = connector({ log, portRange: [18505, 18505], stateFile });
  assert.equal((await first.ensureServer()).port, 18505);

  const secondLog = logPath("reuse2");
  const second = connector({ log: secondLog, portRange: [18600, 18600], stateFile });
  const info = await second.ensureServer();
  assert.equal(info.port, 18505, "cached port must win over a new random one");
  assert.equal(info.source, "cache");
  assert.ok(
    calls(secondLog).some((l) => /-P 18505 start-server/.test(l)),
    "the cached server is (re)started on its old port"
  );
  assert.ok(
    !calls(secondLog).some((l) => /-P 18600/.test(l)),
    "no command may touch the throwaway port"
  );
});

test("adb: a cached port that cannot be reopened moves to a fresh one and says so", async () => {
  const log = logPath("stale");
  const stateFile = path.join(HOME, "state", "stale.json");
  mkdirSync(path.dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ port: 18999, adbPath: FAKE_ADB, createdAt: "2026-01-01T00:00:00.000Z" }));

  process.env.FAKE_ADB_NO_VERSION = "1"; // nothing on that port answers as an adb server
  const cd = connector({ log, portRange: [18777, 18777], free: (p) => p === 18777, stateFile });
  process.env.FAKE_ADB_NO_VERSION = "1";
  const info = await cd.ensureServer();
  assert.equal(info.port, 18777);
  assert.equal(info.source, "fresh");
  assert.match(info.note ?? "", /cached adb port 18999 is gone/);
});

test("adb: ANDROID_ADB_SERVER_PORT pins the port", async () => {
  const log = logPath("env-port");
  process.env.FAKE_ADB_LOG = log;
  const cd = new AdbConnector({
    adbPath: FAKE_ADB,
    env: { ...process.env, ANDROID_ADB_SERVER_PORT: "17777", CROSSDIVE_HOME: HOME },
    stateFile: path.join(HOME, "state", "env.json"),
    noSeed: true,
    portFree: async () => false, // a pinned port must not move even when the probe fails
    listeners: async (p) => [`127.0.0.1:${p}`],
  });
  const info = await cd.ensureServer();
  assert.equal(info.port, 17777);
  assert.equal(info.source, "env");
  assert.ok(calls(log).some((l) => /-P 17777 start-server/.test(l)));
});

/* ------------------------------------------------------------------ *
 * `-a` detection
 * ------------------------------------------------------------------ */

test("adb: listener parsing understands lsof and netstat shapes", () => {
  const lsof = [
    "COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME",
    "adb     19926  me   13u  IPv6 0x1234  0t0  TCP *:5037 (LISTEN)",
    "adb     19926  me   14u  IPv4 0x1235  0t0  TCP 127.0.0.1:5037 (LISTEN)",
  ].join("\n");
  assert.deepEqual(parseLsofListeners(lsof, 5037), ["*:5037", "127.0.0.1:5037"]);

  const netstat = [
    "  TCP    0.0.0.0:5037    0.0.0.0:0    LISTENING    4242",
    "  TCP    127.0.0.1:5037   0.0.0.0:0    LISTENING    4242",
  ].join("\r\n");
  assert.deepEqual(parseNetstatListeners(netstat, 5037), ["0.0.0.0:5037", "127.0.0.1:5037"]);

  assert.equal(isWildcardListener("*:5037"), true);
  assert.equal(isWildcardListener("0.0.0.0:5037"), true);
  assert.equal(isWildcardListener("[::]:5037"), true);
  assert.equal(isWildcardListener("127.0.0.1:5037"), false);
  assert.equal(isWildcardListener(""), false);
});

test("adb: a wildcard listener triggers kill-server + restart and a relink note", async () => {
  const log = logPath("wildcard");
  let seen = 0;
  const cd = connector({
    log,
    portRange: [18300, 18300],
    listeners: (p) => {
      seen += 1;
      return seen === 1 ? [`*:${p}`] : [`127.0.0.1:${p}`];
    },
  });

  const info = await cd.ensureServer();
  const lines = calls(log);
  assert.equal(info.port, 18300);
  assert.equal(lines.filter((l) => /kill-server/.test(l)).length, 1, "one kill, then restart");
  assert.equal(lines.filter((l) => /start-server/.test(l)).length, 2, "started twice: before and after the relink");
  assert.match(info.note ?? "", /relink: adb server was listening on \*:18300/);
  assert.match(info.note ?? "", /127\.0\.0\.1:18300/);
});

test("adb: a loopback listener is left alone", async () => {
  const log = logPath("loopback");
  const cd = connector({ log, portRange: [18301, 18301], listeners: (p) => [`127.0.0.1:${p}`] });
  const info = await cd.ensureServer();
  assert.equal(calls(log).filter((l) => /kill-server/.test(l)).length, 0);
  assert.equal(calls(log).filter((l) => /start-server/.test(l)).length, 1);
  assert.equal(info.note, undefined);
});

/* ------------------------------------------------------------------ *
 * serialisation
 * ------------------------------------------------------------------ */

test("adb: concurrent exec calls are serialised and keep their own output", async () => {
  const log = logPath("serial");
  const cd = connector({ log, portRange: [18302, 18302] });
  await cd.ensureServer();

  const [a, b] = await Promise.all([cd.exec(["slow", "a"]), cd.exec(["slow", "b"])]);
  assert.equal(a.stdout.trim(), "done a");
  assert.equal(b.stdout.trim(), "done b");

  const markers = calls(log).filter((l) => l.startsWith("start ") || l.startsWith("end "));
  assert.deepEqual(markers, ["start a", "end a", "start b", "end b"], `interleaved adb calls: ${markers.join(" | ")}`);
});

test("adb: execBuffer returns raw bytes from the same argv pipeline", async () => {
  const log = logPath("buffer");
  const cd = connector({ log, portRange: [18303, 18303] });
  const res = await cd.execBuffer(["shell", "screencap", "-p"]);
  assert.equal(res.ok, true);
  assert.ok(Buffer.isBuffer(res.buf));
  const line = calls(log).find((l) => l.includes("screencap")) ?? "";
  assert.match(line, /-P 18303 shell screencap -p/);
  assert.ok(!line.includes(" -s "), "no serial requested, none injected");
});

test("adb: -s <serial> is inserted before the command, never shell-quoted", async () => {
  const log = logPath("serial-arg");
  const cd = connector({ log, portRange: [18304, 18304] });
  const serial = "adb-01234567-demo (2)._adb-tls-connect._tcp";
  await cd.exec(["shell", "wm", "size"], { serial });
  const line = calls(log).find((l) => l.includes("shell wm size")) ?? "";
  assert.ok(line.includes(`-s ${serial}`), `serial must survive intact: ${line}`);
  assert.ok(!line.includes("'"), "no quoting: argv arrays only");
});

/* ------------------------------------------------------------------ *
 * info surface for doctor / phone-net
 * ------------------------------------------------------------------ */

test("adb: adbServerInfo() reads the state file written by the singleton", async () => {
  resetAdbConnector();
  const log = logPath("info");
  const stateFile = adbServerStateFile(process.env); // CROSSDIVE_HOME -> HOME/adb-server.json
  const cd = connector({ log, portRange: [18305, 18305], stateFile });
  await cd.ensureServer();
  assert.ok(existsSync(stateFile));

  const info = adbServerInfo(process.env);
  assert.equal(info?.port, 18305);
  assert.equal(info?.source, "fresh");

  // The singleton is what every host (MCP/CLI/run) shares.
  const a = getAdbConnector();
  const b = getAdbConnector();
  assert.equal(a, b);
  resetAdbConnector();
});

/* ------------------------------------------------------------------ *
 * helper token (:27190 must not answer without it)
 * ------------------------------------------------------------------ */

const TOKEN_SERIAL = "adb-token-test._adb-tls-connect._tcp";

function startTokenHelper(expected: string): Promise<{
  port: number;
  seen: { auth?: string; query: string | null; path: string }[];
  close: () => Promise<void>;
}> {
  return new Promise((resolve) => {
    const seen: { auth?: string; query: string | null; path: string }[] = [];
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      seen.push({ auth: req.headers.authorization, query: url.searchParams.get("token"), path: url.pathname });
      const ok =
        req.headers.authorization === `Bearer ${expected}` || url.searchParams.get("token") === expected;
      if (!ok) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized: bad or missing token" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ ok: true, version: "0.1.0", displayId: 3, width: 720, height: 1600, apiLevel: 34 })
      );
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        port,
        seen,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test("token: helperAuthHeaders / appendTokenParam build the two accepted forms", () => {
  assert.deepEqual(helperAuthHeaders(undefined), {});
  assert.deepEqual(helperAuthHeaders("t0k"), { authorization: "Bearer t0k" });
  assert.equal(appendTokenParam("http://127.0.0.1:27190/stream", "t0k"), "http://127.0.0.1:27190/stream?token=t0k");
  assert.equal(
    appendTokenParam("http://127.0.0.1:27190/screenshot?maxWidth=900", "t0k"),
    "http://127.0.0.1:27190/screenshot?maxWidth=900&token=t0k"
  );
});

test("token: the driver presents the persisted token and the helper answers 200", async () => {
  const { AndroidDriver, helperTokenFor } = await import("../src/drivers/android.js");
  const token = helperTokenFor(TOKEN_SERIAL); // 64 hex chars = 32 random bytes
  assert.match(token, /^[0-9a-f]{64}$/);

  const mock = await startTokenHelper(token);
  try {
    const drv = new AndroidDriver({ helperPort: mock.port, serial: TOKEN_SERIAL });
    const health = await drv.helperHealth(TOKEN_SERIAL);
    assert.equal(health?.ok, true);
    assert.equal(health?.displayId, 3);
    assert.equal(mock.seen.at(-1)?.auth, `Bearer ${token}`);
  } finally {
    await mock.close();
  }
});

test("token: a wrong token gets 401 and the driver sees no helper", async () => {
  const { AndroidDriver, helperTokenFor } = await import("../src/drivers/android.js");
  const serial = "adb-wrong-token._adb-tls-connect._tcp";
  const realToken = helperTokenFor(serial);

  const mock = await startTokenHelper("deadbeef".repeat(8));
  try {
    // Direct HTTP: no header / wrong header / right header.
    const base = `http://127.0.0.1:${mock.port}`;
    const anon = await fetch(`${base}/health`);
    assert.equal(anon.status, 401);
    const wrong = await fetch(`${base}/health`, { headers: { authorization: "Bearer nope" } });
    assert.equal(wrong.status, 401);
    const query = await fetch(`${base}/health?token=${"deadbeef".repeat(8)}`);
    assert.equal(query.status, 200);

    // Driver: it mints/loads its own token, which this helper does not know.
    const drv = new AndroidDriver({ helperPort: mock.port, serial });
    assert.equal(await drv.helperHealth(serial), undefined);
    assert.equal(mock.seen.at(-1)?.auth, `Bearer ${realToken}`);
  } finally {
    await mock.close();
  }
});
