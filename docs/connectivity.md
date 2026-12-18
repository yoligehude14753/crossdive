# Connecting a phone — the playbook a host model runs end to end

接线 / 连接手机 / 跨网 / 无线调试 / Tailscale / SSH 隧道 / 端口怎么找 / 中继 — English text, Chinese keywords for search.
Audience: **the host model**, not the user: pick the tier, then walk the user through it one command at a time
and paste what came back. Every command is a real `crossdive` / `adb` / `ssh` / `tailscale` / `cloudflared`
invocation; no invented flags.

**Run this first, every session** — read-only, it never pairs, connects or disconnects:

```bash
crossdive phone net          # text; --json gives {ok, local, tailscale, devices, recipes}
```

Output: local IPv4 interfaces, the tailnet's android nodes, one line per adb device with `✓/✗` plus a kind label
(`lan(同网段)`, `tailnet(100.64/10)`, `public(其它)`, `mDNS`), then a "怎么连" recipe list. `exit 0` means at
least one path is alive right now. Read it, then choose **one** tier.

| Tier | Situation | Extra software | Pairing |
|---|---|---|---|
| **A** Same Wi-Fi | phone and computer on one SSID | none | once, 6-digit code |
| **B** USB | one cable, no network at all | none | never |
| **C** Cross-network, mesh | phone on cellular / in another city | Tailscale or ZeroTier, both ends | once per network |
| **D** Cross-network, SSH hop | no app installs allowed on the phone | adb + ssh on a third machine | once, on that machine |
| **E** Cloudflare quick tunnel | **preview only** — not a path to adb | cloudflared | n/a |

Ask: "手机和电脑现在同一个 Wi-Fi 吗？" and "手机允许装组网 App（Tailscale）吗？" Same Wi-Fi → A; cable handy → B;
different networks + app OK → C; no app → D; they only want to *watch* the screen → E.

**Ports — the value that keeps changing（端口怎么找）.** The wireless-debugging port is per-network and
per-session. Any one of these is enough: `adb mdns services` (entries on `_adb-tls-connect._tcp` /
`_adb-tls-pairing._tcp` carry `<ip>:<port>`), `adb devices -l` (connected serials are `<ip>:<port>`), or the
phone's **Developer options → Wireless debugging** page. The pairing port ≠ the connect port — never swap
them; re-read both after any Wi-Fi change or toggle.

## A · Same Wi-Fi（同一 Wi-Fi，最省事）

**Preconditions** — phone unlocked, Developer options on, router not isolating clients (AP isolation forces C or
D).

```bash
# 1) phone: Developer options → Wireless debugging ON → "Pair device with pairing code"
#    ask for exactly two values: the IP:port inside that dialog, and the 6-digit code
crossdive phone pair 192.0.2.23:37105 123456    # pairing port + code
crossdive phone connect 192.0.2.23:41234        # connect port from the main Wireless debugging page
crossdive devices
crossdive phone bg start                        # prints previewUrl: http://127.0.0.1:27190/stream
curl -s http://127.0.0.1:27190/health
```

**Success** — `crossdive devices` prints `android:192.0.2.23:41234 · android · online`; `crossdive phone net`
shows it `✓ … lan(同网段) … <N>ms`; `/health` answers `{"ok":true,"version":"…","displayId":N,…}`. Only then
discuss apps.

| Failure | Cause | Do |
|---|---|---|
| `failed to connect: Connection refused` | connect port went stale (Wi-Fi changed, debugging toggled) | re-read the port on the phone, `crossdive phone connect <new-ip:port>` |
| `unauthorized` in `phone net` / `adb devices` | the RSA prompt was never accepted | user taps Allow, then `adb kill-server && adb start-server`, re-check |
| `timeout`, no `lan` line | different SSID, laptop VPN, AP isolation | drop the VPN, join the same SSID, else go to tier C |

## B · USB（一根线，不配对）

**Preconditions** — a data cable (not charge-only), Developer options → **USB debugging** ON.

```bash
adb devices -l        # expect "<serial>  device  … model:PIXEL_7"
crossdive devices     # expect "android:<serial> · android · online"
crossdive phone bg start
```

**Success** — the serial appears with state `device`, and `crossdive devices` lists `android:<serial> · android
· online`. With both a cable and a Wi-Fi device attached, target explicitly via `--device android:<serial>`.

| Failure | Cause | Do |
|---|---|---|
| serial listed as `unauthorized` | RSA prompt not accepted | unlock, tap **Allow** with "Always allow" ticked |
| `adb devices` empty | charge-only cable, or USB mode stuck on "charging" | swap the cable; pick **File transfer / USB debugging** in the notification |
| device appears then vanishes | screen locked, port power-saving | keep it unlocked, try another port |

## C · Cross-network over Tailscale / ZeroTier（跨网：手机装组网 App）

**Preconditions** — Tailscale on phone and computer, signed into the **same tailnet**, phone's toggle ON (it
takes the VPN slot, other VPN apps off), wireless debugging still ON.

```bash
tailscale status                        # your node + the phone's 100.x address, state "active"
crossdive phone net                     # tailscale section must say "android · 在线 1" or more
adb mdns services                       # port, or read it on the Wireless debugging page
crossdive phone connect 100.64.0.7:41234
crossdive devices
```

**Success** — `crossdive phone net` prints `android 1 个 · 在线 1` plus the verdict `tailnet 有 1 个 android
在线 → 跨网可用`; the device line reads `tailnet(100.64/10)` and probes `✓ <N>ms`. The `:port` never changes.

| Failure | Cause | Do |
|---|---|---|
| `android 0 个`, or every node `offline` | phone's Tailscale was killed in background / no uplink | open the app on the phone, exempt it from battery optimisation, re-run `phone net` |
| node `online` but `connect` times out | Android switched wireless debugging off after the Wi-Fi change | re-enable it, take the fresh port, connect again |
| `tailscale status` reports a version mismatch | CLI vs daemon versions differ | ignore — `phone net --json` only parses the JSON body |

## D · Cross-network through an SSH hop（跨网：不能装 App，跳板机 + 端口转发）

**Preconditions** — a machine `H` (VPS, home box, another tailnet node) that reaches the phone's
wireless-debugging port directly and that you can ssh into, with `adb` on PATH there. `phone net` lists such
machines under "其它在线".

```bash
# on H: long-lived adb server on all interfaces, foreground
ssh <user>@198.51.100.10 'adb -a nodaemon server start'
# on the computer, terminal 2: pull H's 5037 onto this box
ssh -N -L 5037:127.0.0.1:5037 <user>@198.51.100.10
# on the computer, terminal 3: talk to the tunnelled server
ADB_SERVER_SOCKET=tcp:127.0.0.1:5037 crossdive devices
ADB_SERVER_SOCKET=tcp:127.0.0.1:5037 crossdive phone connect 192.0.2.23:41234
```

Prefix **every** crossdive call with `ADB_SERVER_SOCKET=tcp:127.0.0.1:5037` (or `export` it once in that shell);
it affects one command and leaves your local adb server alone.

**Success** — `H`'s `adb devices -l` lists the phone **and** the prefixed `crossdive devices` here lists the
same `android:<serial>`, while plain `crossdive devices` may show nothing: that gap proves the tunnel works.

| Failure | Cause | Do |
|---|---|---|
| `cannot connect to 127.0.0.1:5037` | the `ssh -N -L` tunnel is down | restart it; `ssh -v` must report the local forward |
| `H` sees the phone, this box sees none | missing the `ADB_SERVER_SOCKET` prefix | re-run with the variable in front |
| `H`'s `adb devices` is empty | `H` cannot reach the phone's port | from `H`: `nc -vz 192.0.2.23 41234`; else pick another hop, or pair from `H` |

## E · Cloudflare quick tunnel — preview only（只给别人看虚拟屏）

**Preconditions** — `cloudflared` installed, a live background display (`:27190` is an `adb forward tcp:27190
tcp:27190` to the phone-side helper, so `/health` and `/stream` answer there).

```bash
crossdive phone bg start                        # helper must be live first
cloudflared tunnel --url http://127.0.0.1:27190 # prints https://<random>.trycloudflare.com
```

**Success** — cloudflared prints `https://<random>.trycloudflare.com`, `…/stream` renders the live screen, and
`curl -s http://127.0.0.1:27190/health` answers `"ok":true` locally.

**The boundary, stated plainly** — this forwards the helper's **HTTP surface**, not adb: adb speaks a binary
protocol on 5037/5555 over raw TCP, so `cloudflared tunnel --url` cannot carry `crossdive phone connect`.
Whoever holds the URL sees the live screen — share deliberately, `Ctrl-C` after the demo. adb path: C or D.

| Failure | Cause | Do |
|---|---|---|
| `502` / "Unable to reach the origin service" | no helper on 27190 (display stopped, forward lost) | `crossdive phone bg status`, `bg start`, verify with `/health` |
| cloudflared prints no URL and retries | outbound UDP/443 or DNS blocked here | try another network, otherwise stay on A–D |
| preview loads but stays black | phone screen off / display released | wake the phone, `bg handoff` then `bg start` |

## Why we do not ship a relay（为什么我们不内置中继）

A built-in relay means we pay egress for every user's screen stream and hold session metadata — which phone
talked to which computer, when, from where. The stream is `1080×2400` JPEG frames, a few Mbps per viewer,
unbounded; one outage breaks everyone, and "works across networks" would hinge on our uptime. So the transport
belongs to the user. Tier C keeps phone and computer in **their own** tailnet (WireGuard or DERP, their account,
no ports opened); tier D reuses a VPS or home box they already pay for, over ssh keys they already hold; tier E
borrows Cloudflare's edge for a *preview* and nothing more. `crossdive phone net` exists to answer "which of
these already works right now?" with no server of ours in the middle.
