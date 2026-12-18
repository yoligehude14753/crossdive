# 手机跨公网 / 跨网段连接配方（phone-public）

> 适用：`crossdive phone connect` / `devices` 看不到手机，或手机不在同一个 Wi-Fi。
> 前置：`adb` 可用（`crossdive doctor` 的 android 项为 ✓）；手机已开「开发者选项 › 无线调试」。
> 先跑一次只读诊断：`crossdive phone net`（`--json` 给机器看），它会告诉你**本机哪些网卡在哪条路上、tailnet 里有哪些 android 节点、每台设备现在通不通**。

---

## 0. 端口怎么找（每次配对/重启无线调试都会变）

三条路，任一即可：

```bash
adb mdns services                       # 列出 _adb-tls-connect._tcp / _adb-tls-pairing._tcp 上广播的 <ip>:<port>
adb devices -l                          # 已经连上的会直接列表，带 <ip>:<port>
# 手机上：「开发者选项 › 无线调试」页里写着「IP 地址和端口」= <ip>:<port>；配对用另一组「配对码 + 端口」
```

- mDNS 名字形如 `adb-bb7df9f5-nfk7vH (2)._adb-tls-connect._tcp`：**serial 里有空格和括号**，任何命令行都要整串加引号。
- 端口只在手机该 Wi-Fi 上有效；手机换网、重启无线调试、休眠掉线，端口都会变 —— 别写死进脚本。
- `crossdive phone net` 会把 mDNS 那台标成 `mDNS`，把 `<ip>:<port>` 标成 `lan(同网段)` / `tailnet(100.64/10)` / `public(其它)`。

---

## 1. 同一 Wi-Fi（默认路线，最稳）

**前置**：手机和本机连同一个 Wi-Fi；路由器没开 AP 隔离（隔离了就只能走第 3 条）。

```bash
crossdive phone net                       # 确认有一台 lan(同网段) 且 ✓ 可达
crossdive phone connect 192.168.1.10:41234
crossdive devices                        # 出现 android:<serial> 即成功
```

**失败排查**

| 现象 | 原因 | 处理 |
|---|---|---|
| `connection refused` | 端口过期 / 无线调试被系统关掉 | 回手机「无线调试」页看新端口，重连 |
| `failed to connect: timeout` | 不在同一 Wi-Fi、或路由器 AP 隔离 | 换同一 SSID；或改走第 2/3 条 |
| 连上了但 `unauthorized` | 手机没点「允许 USB 调试」 | 手机上点允许；`adb kill-server && adb start-server` 再看 |
| 手机 IP 变了 | DHCP 换租约 | 用 mDNS serial 直连：`crossdive phone connect` 不接 mDNS 名时，用 `adb -s "adb-xxx (2)._adb-tls-connect._tcp" shell echo ok` 验证 |

---

## 2. 跨网：手机装 Tailscale 并在线（推荐的正解）

**前置**：手机装 Tailscale App 并登录**同一个 tailnet**；手机上 Tailscale 开关打开（会占用 VPN 槽位，其它 VPN 要关）。本机也登录同一 tailnet。

```bash
crossdive phone net                       # 看 tailnet 段：android 节点是否 online，拿到 100.x.y.z
crossdive phone connect 100.75.188.28:41234   # :port 仍是手机「无线调试」页那个端口
```

- 端口不跟着 tailnet 变，但**只在手机当前 Wi-Fi 上监听**；换网就要回手机看新端口。
- 走的是 WireGuard 直连或 DERP 中继，无需端口映射、无需公网 IP。
- 判断依据就一条：`crossdive phone net` 里 `android · 在线 N`。`N=0` 时跨网一定不通，别浪费时间调 adb。

**失败排查**

| 现象 | 原因 | 处理 |
|---|---|---|
| tailnet 里 android 全 `offline` | 手机 Tailscale 没开 / 被杀后台 / 没网 | 打开 App，把 Tailscale 设为不省电；重跑 `crossdive phone net` |
| 节点 online 但 `connect` 超时 | 手机「无线调试」已关闭（换网会自动关） | 手机上重开无线调试，取新端口 |
| `100.x` ping 通、adb 不通 | 手机防火墙 / 无线调试只监听当 Wi-Fi | 保持手机与「曾经配对过」的网络一致，或重配对 |
| 本机 `tailscale status` 报版本不一致 | CLI 与 daemon 版本不同（本机已知 1.106.4 CLI vs 1.104.7 daemon） | 只看 stdout 的 JSON；不影响诊断 |

---

## 3. 手机不在 tailnet：跳板机 + ssh 端口转发（最通用的兜底）

**前置**：有一台机器 H（云主机 / 家里另一台电脑）**能直连手机的无线调试端口**，且本机能 ssh 到 H。把 adb server 起在 H 上，本机只是把 5037 端口拉过来。

```bash
# ① 在 H 上常驻 adb server（-a 监听所有网卡，nodaemon 前台跑，别用默认后台 server）
ssh <user>@<host> 'adb -a nodaemon server start'

# ② 本机建隧道
ssh -N -L 5037:127.0.0.1:5037 <user>@<host>

# ③ 本机另开一个终端，让 crossdive 用这条隧道
ADB_SERVER_SOCKET=tcp:127.0.0.1:5037 crossdive devices
ADB_SERVER_SOCKET=tcp:127.0.0.1:5037 crossdive phone connect 192.168.1.10:41234
```

- `ADB_SERVER_SOCKET` 只对该条命令生效，不污染本机默认 server；本机自己的 `adb` 仍连本地 5037。
- H 可以是本 tailnet 里在线的机器（`crossdive phone net` 的「其它在线」那行会列出来，例如 `aliyun-bj(100.95.54.114)`），这时 ② 直接 `ssh -N -L 5037:127.0.0.1:5037 <user>@100.95.54.114`，不用开任何公网端口。

**失败排查**

| 现象 | 原因 | 处理 |
|---|---|---|
| ③ 报 `cannot connect to 127.0.0.1:5037` | ② 的隧道没起 / ssh 掉了 | 重开 ②，`ssh -v` 看端口转发是否 `remote forward success` |
| `adb devices` 在 H 上能看到手机、本机看不到 | `ADB_SERVER_SOCKET` 没带 | 每条 crossdive 命令都要前置该变量，或 `export` 一次 |
| H 上 `adb devices` 是空的 | H 到手机不通（不同网段/防火墙） | 在 H 上 `nc -vz <phone-ip> <port>`；不通就换 H |
| 隧道断了 adb 报 `protocol fault` | adb 版本不一致（H 与本机） | 两边 platform-tools 对齐到同一版本 |
| 想长期用 | 每次手搭隧道很烦 | 用 `autossh -M 0 -N -L 5037:127.0.0.1:5037 <host>`，再配 systemd/launchd 常驻 |

---

## 4. 家宽公网 IP 直连 adb —— **不推荐，默认不提供**

把 5555/5037 映射到公网 = 把**无鉴权的 adb** 交给全网扫描器：adb 的 `shell` 就是 root 级命令执行，扫到即拿设备；ADB over TLS 的配对只保护配对流程，不保护已放行的 server 端口。

- 本仓库**不提供**该路线的一键配方，也不提供端口映射 / 免鉴权反代脚本。
- 需要"从外面连回家里的手机"时，按优先级取替代：

1. **手机装 Tailscale**（第 2 条）：出口就是加密的 WireGuard，零端口暴露；
2. **手机不在 tailnet** → 跳板机 ssh 转发（第 3 条）：只开 ssh，且建议只开 `AllowTcpForwarding`；
3. 两者都不行 → 把手机接到一台能 ssh 的内网机器上（第 3 条同款），仍然不开 adb 端口；
4. 实在要远程，暴露的是 **ssh**（密钥 + fail2ban + 非 22 端口），不是 adb。

---

## 5. 决策表（照抄即可）

| 场景 | 命令 | 判定方式 |
|---|---|---|
| 同一 Wi-Fi | `crossdive phone connect <lan-ip>:<port>` | `phone net` 里 `lan(同网段)` 且 ✓ |
| 跨网，手机有 Tailscale | `crossdive phone connect <100.x>:<port>` | `phone net` 里 `android · 在线 ≥1` |
| 手机不在 tailnet | `adb -a nodaemon server start`（H）+ `ssh -N -L 5037:127.0.0.1:5037 <host>` + `ADB_SERVER_SOCKET=tcp:127.0.0.1:5037 crossdive devices` | H 上 `adb devices -l` 有手机 |
| 家宽公网直连 | **不做** | —— |

```bash
crossdive phone net              # 先诊断，再按结论选一行
crossdive phone net --json       # 机器可读：{ok, local, tailscale, devices, recipes}
```
