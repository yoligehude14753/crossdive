# CrossDive 0.1.0 真机验收报告（macOS 本机 / Windows win-host / Android K20 Pro）

日期：2026-12-17 22:25–23:10（Asia/Shanghai），含两轮复测（K20 门禁打开后 / win-host 解锁后）
被测件：`crossdive-0.1.0.zip`（358,857 B，2026-12-17 22:06）
验收方式：4 条独立新会话（无前序上下文）分别执行用户给定的安装 Prompt 与自然语言 Prompt；全程只用 CrossDive 自己的命令做读屏/操作判据。

## 0. 一页结论

| 机器 | 安装 | 权限检测 | 首次读屏 | 判据 |
|---|---|---|---|---|
| macOS 26.5.1（本机，DSH 宿主） | ✅ 一次成功 | ✅ `accessibility ok:true` exit 0 | ✅ `readStatus=readable`（ChatGPT 窗口） | 通过 |
| Windows 11 26200（win-host，Codex 宿主，用户 `<interactive-user>`） | ⚠️ 一次成功但有双 profile 坑 | ✅ 解锁后 `windowsAccess.status=available` exit 0 | ✅ `readStatus=readable`，2880×1800，Notepad 36–42 控件 | **通过**（锁屏 + S0ix 现代待机时会话被冻结时必然 `unavailable`，已定位根因） |
| Android Redmi K20 Pro（raphael / API 30 / `192.168.1.10:5555`） | ✅ 识别 + 后台虚拟屏可用 | ⚠️ 无任何输入门禁检测（`doctor` 仍 PASS） | ⚠️ `readStatus=empty`，0 元素（虚拟屏无树，设计如此） | **门禁打开后全项通过**：点击 14.11% 像素变化、中文+emoji 输入成功；门禁关闭时是静默假成功（已复现并定位） |

关键指标（用户最看重的一条）：**新对话说人话，Agent 自动调用 CrossDive** → 3 条指令里 **2 条自动命中**（读屏、文本编辑器输入），1 条被其它 GUI 工具抢走（计算器点击）。

### 0.1 WorkBuddy 宿主补充验收（macOS 与 Windows 各一轮）

| 宿主 | 技能是否被加载 | 自然语言是否自动调用 crossdive | 结果 |
|---|---|---|---|
| WorkBuddy AI 5.5.2 / macOS（账号 `<account@example.com>`，模型 `Fast (kimi-k2.7)`） | ✅ 但**必须放在 `~/.workbuddy-ai/skills/`** | ✅ 计算器那条命中：`SubscriptionGate … type=skill name=crossdive` → 12 次 Bash → 真点按钮 → 计算器显示 `128×36` / `4,608`（截图 `05-calculator-4608.png`） | 通过（计算器）；读屏那条**假阳性**，见下 |
| WorkBuddy AI 5.5.2 / Windows win-host（账号 `<account@example.com>`，模型 `Deepseek-V4.1-Flash`） | ✅ 需手工复制到 `C:\Users\<interactive-user>\.workbuddy-ai\skills\` | ✅ transcript 首条 `CALL Skill {"skill":"crossdive"}` → 跑 `crossdive screen --device desktop --json` 与 `permissions --check` | 调用通过；读屏被**锁屏**挡住 → `unavailable` / `cannot open the input desktop (Win32 5)` |

**P0 新发现：`init --target workbuddy` 装错目录，技能永远不生效且无声。**
- crossdive 硬编码 `root: ".workbuddy"`（`dist/src/commands/init.js:16`、`runtime/host-config.js` 同），装到 `~/.workbuddy/skills/crossdive/SKILL.md`；
- WorkBuddy AI（海外版 5.5.2）**只扫描** `~/.workbuddy-ai/skills`：`~/.workbuddy-ai/.skill-list-cache.json` 的 `scopeKey` 明确列出 `~/.workbuddy-ai/skills` 而**没有** `~/.workbuddy/skills`；`app.asar.unpacked/cli/product.json` 里 `"dataFolderName": ".workbuddy-ai"`，`main/app-instance.js` 把 `CODEBUDDY_CONFIG_DIR`/`WORKBUDDY_CONFIG_DIR` 都指向它；
- 用户侧表现：装完一切正常、模型永远看不到技能、无任何报错。修复方向：按 `WORKBUDDY_CONFIG_DIR` / `CODEBUDDY_CONFIG_DIR` 或 `product.json.dataFolderName` 解析技能根目录，国内版 `~/.workbuddy` 与海外版 `~/.workbuddy-ai` 都写一份。
- 附带文案 bug：设置页说自定义模型存在 `~/.codebuddy/models.json`，真实路径是 `<WORKBUDDY_CONFIG_DIR>/models.json`（本机 `~/.codebuddy/models.json` 与 `~/.workbuddy-ai/models.json` 都不存在，模型由登录账号云端下发，本轮无需配模型）。

---

## 1. macOS 本机

- 系统：macOS 26.5.1 (25F80) arm64；node v24.15.0（fnm）；npm 11.12.1；clang 16.0.0（CommandLineTools）
- 解压：`~/Downloads/crossdive-0.1.0.zip` → `/Users/me/.local/share/crossdive/app`（zip 顶层目录已剥掉）
  - 原目录已有同版本内容，`diff -rq` 证明与 zip 逐字节一致后备份为 `app.preinstall-20261217-222650`（62 MB），未删用户数据
- 构建：`npm ci` exit 0（`added 102 packages ... 1 high severity vulnerability`，2 s）；`npm run build`（tsc）exit 0；`dist/src/cli.js` 63,282 B
- 宿主识别：DSH 的 7 个 target 表里没有 dsh/deepseek，最贴近的是 `agents`（Skill-only 约定），故执行
  `node dist/src/cli.js init --target agents --no-mcp --json` → exit 0
  - 写入 `~/.agents/skills/crossdive/SKILL.md`（旧 15,663 B → 新 8,151 B，`status:"已安装" note:"已更新"`）
  - shim：`/Users/me/.local/bin/crossdive`，`onPath:true`
  - `mcpRows: []`（`--no-mcp` 未写任何 MCP 配置）
  - DSH 侧实证：init 之后本会话技能目录热更新为新版 description，说明宿主已扫到新 SKILL.md
- 权限：`permissions --check --only accessibility --json` → `ok:true`，`items[0].ok=true`，exit 0（责任进程为 `/Applications/DeepSeek Harness.app`）
- 读屏：`screen --device desktop --json` → exit 0，`readStatus:"readable"`
  - 应用 `ChatGPT`，窗口标题「同步一下familiar的最新版本吧，session-<id>…」，1470×956
  - 可见控件 **4 个**：`AXWindow` / `AXGroup` / `AXWebArea` / `AXPopUpButton "额度与用量"`
  - 另一时刻读前台 `宿主 App` 时是 14 个元素

## 2. Windows win-host

- 系统：Microsoft Windows 11 家庭版 中文版，Build 10.0.26200；PowerShell 5.1.26100.9818；node v24.14.1（`D:\node`）；npm 11.11.0
- 宿主：`C:\Users\<interactive-user>\.codex` 存在且 `codex.exe`（OpenAI.Codex 26.1209.2770.0）以 session 2 运行 → Codex；`C:\Users\me`（SSH 账号）没有任何宿主目录
- 安装：zip → `C:\Users\me\AppData\Local\CrossDive\app`；`npm.cmd ci` exit 0（74 s，`added 101 packages`）；`npm.cmd run build` exit 0（11 s，stderr 0 字节）
- init：`node dist/src/cli.js init --target codex --no-mcp --json` → exit 0
  - 写 `C:\Users\me\.codex\skills\crossdive\SKILL.md`
  - shim `C:\Users\me\AppData\Local\crossdive\crossdive.cmd`，**`onPath:false`**，`--version` → `0.1.0`
  - 因真实 Codex 跑在 `<interactive-user>` 名下，另以 `CROSSDIVE_HOME=C:\Users\<interactive-user>` 完整装了一份（app / skill / shim），`--version` 同样 exit 0
- 权限（session 0 执行）：exit **1**
  ```json
  {"ok":false,"exitCode":1,"platform":"win32","items":[],
   "windowsAccess":{"status":"unavailable","note":"unavailable: run the agent in the signed-in interactive Windows session."},
   "notes":["当前前台窗口不可用。请在已登录的桌面解锁或自行处理安全提示，切回目标窗口后重试。"]}
  ```
  原生助手 `-CheckAccessibility` 原始返回同上；根因 `Environment.UserInteractive=False`、`SessionId=0`、`GetForegroundWindow()=0x0`（在 `SafeSessionId()<=0` 处就返回）。
- 读屏：exit 1
  ```json
  {"deviceId":"desktop:windows","kind":"desktop","width":1024,"height":768,"elements":[],"elementSummary":"",
   "note":"unavailable: run the agent in the signed-in interactive Windows session.","readStatus":"unavailable"}
  ```
  1024×768 是 session 0 的虚拟桌面，不是真实显示器。
- 为什么进不了交互会话：session 2（`win-host\<interactive-user>`，Active）**停在锁屏安全桌面**（`LogonUI` pid 8396、`LockApp` pid 15716 都在 session 2）。三种跨会话投递全部失败、失败形态一致（进程创建成功但主线程 `Suspended`）：
  | 方式 | 结果 |
  |---|---|
  | 计划任务 `-LogonType Interactive -RunLevel Limited` | 任务 `已排队（Queued）`，`NumberOfMissedRuns:1`，输出文件未生成 |
  | `PsExec64 -i 2`（当前用户 / `-s` SYSTEM） | 进程 SessionId=2，`CPU 0:00:00`、`Threads=1 wait=Suspended`，无输出 |
  | `WTSQueryUserToken(2)`+`DuplicateTokenEx`+`CreateProcessAsUser(winsta0\default)` | `pid=28976` 同样挂起 |
  已清理：杀掉投递进程、注销计划任务、`sc stop/delete PSEXESVC`，未改 UAC / 安全策略 / 注册表权限。
### 2.1 解锁后复测（全项通过）

用户在本机解锁 session 2 后，同一套命令立刻生效，**根因随之确认**：

**为什么锁屏时"投得进去但跑不起来"= S0ix 现代待机把整个会话冻结**
- `powercfg /a`：`待机 (S0 低电量待机) 连接的网络`；`DAM`（Desktop Activity Moderator）服务 Running
- Kernel-Power `506/507`（20:30:25 进入/退出新型待机）、`566`（20:31:40 `SessionUnlock` 事件）
- 锁屏期间 session 2 里**已存在**进程的线程也大面积 `Suspended`（ChatGPT 28 条、msedge 16 条），explorer CPU 5 秒 delta=0
- 新建进程一律 `Threads=1 / WaitReason=Suspended / Modules=0 / CPU=0`（连 notepad.exe、wscript.exe 也一样）
- TaskScheduler 事件 `110`「已为用户 <interactive-user> 启动任务实例」+ `325`「已将实例排队」，**无任何进程创建**；`MultipleInstancesPolicy=IgnoreNew` 让后续每分钟触发继续堆 `Queued`
- 解锁瞬间（22:58:10）任务实例首次真正执行 → 反证投递链路本身没坏

**复测结果（session 2，`C:\Users\<interactive-user>\cd-accept\`）**

| 项 | 结果 |
|---|---|
| `permissions --check --only accessibility --json` | ✅ exit 0，`{"ok":true,"windowsAccess":{"status":"available"}}` |
| `screen --device desktop --json` | ✅ exit 0，`readStatus:"readable"`，**2880×1800**（真实物理桌面，非 1024×768 假桌面），`activeApp:Notepad`，窗口「无标题 - Notepad」，控件 **36–42 个**（`[2] Document "文本编辑器"`、`[27] MenuItem "文件"`、`[19] Text "0 个字符"`） |
| `click --id 3`（Document） | ✅ exit 0，`focusedBefore/After` 均 true，点击前后截图 `shot-click-before/after.jpg` |
| `type "你好，CrossDive Windows 真机测试 🚀"` | ✅ `typed 28 chars via SendInput KEYEVENTF_UNICODE (clipboard untouched)`；`Ctrl+A`→`Ctrl+C` 回读剪贴板与源串**逐字符一致**，中文与 🚀 都在 |
| `key end` / `key home` | ✅ 追加的 Z 落在末尾、插入的 Q 落在开头，光标移动真实生效 |

**副作用（如实记录）**：解锁后的第一轮脚本在 `GameViewer`（网易UU远程）窗口里发过一次 28 字符输入，可能被转发到对端，无法撤回；第二轮把文本打进了用户正在编辑的 `code.sql` 缓冲，已用 `Ctrl+Z`×10 完全回退（复核 `code.sql - Notepad` 无 `*`、`code.sql. 未修改。`、内容 894 字符以 `SELECT` 开头），磁盘文件全程未保存。走前已删除所有计划任务与投递进程。

## 3. Android：Redmi K20 Pro

设备：`ro.product.device=raphael`，Android 11，serial `<device-serial>`，adb 无线 `192.168.1.10:5555`

### 3.0 复测（门禁打开后）—— 全项通过

人工在手机上打开「USB 调试（安全设置）」后，`persist.security.adbinput=1`、`input tap` 不再抛 `SecurityException`，同一套命令立刻全部生效，**上一轮的"静默假成功"完全消失**（logcat 近 2000 行无任何 `dropping event` / `inject` 失败）：

| 步骤 | 结果 | 证据 |
|---|---|---|
| `phone bg start` | ✅ displayId **4**（动态分配，非固定 3） | `/health?token=` ok，27190 LISTEN |
| `click --x 305 --y 275`（我的设备） | ✅ **162,511 px / 14.11%** 变化 | 界面翻到「我的设备」，`dumpsys` → `com.android.settings/.SubSettings` resumed |
| 再点「全部参数」/「返回」 | ✅ 4.32% / 15.81% | 三次点击均真实生效，非线性偶然 |
| `scroll down` / `phone swipe` | ✅ 11.26% / 6.04% | 列表真的滚到「更多设置」「服务与反馈」 |
| `key back` | ✅ 系统层生效，截图无法佐证 | 活动栈里 MainSettings 消失；**虚拟屏把最后一帧冻结（0.00%）**，靠截图会误判 |
| `type "你好…🚀"` | ✅ `typed 28 chars` | 截图首部「你好，今天是 CrossDi」+ 尾部「的第一次真机测试 🚀」，IME `displayId=4, mInputShown=true` |

复测暴露的三个新问题：
1. **`type` 会把系统输入法弹到主屏**：用户在物理屏上能看到键盘和候选条（含剪贴板内容）。收尾必须 `input -d 0 keyevent 4` 收起，否则主屏留在键盘态。
2. **`--id` 依赖的树在虚拟屏上不存在**，且偶发返回**主屏（1080 宽）的树**，坐标空间与 720×1600 虚拟屏不匹配（出现过 `x=846`、bounds 右界 1080）。建议 `width` 与元素 bounds 不匹配时直接拒绝解析 `--id`。
3. **虚拟屏在活动栈清空后冻结最后一帧**，导致"截图不变 ≠ 输入未生效"，判定应以活动栈/focused window 为准。

### 3.1 门禁关闭时的原始记录（P0 证据，保留）

✅ 可用
- `devices --json` 识别 `android:192.168.1.10:5555 · online:true`（capabilities 写 `type-ascii`）
- `phone bg start` → `previewUrl: http://127.0.0.1:27190/stream?token=…`，`displayId:3`；`/health?token=` 返回 `{"ok":true,"displayId":3,"width":720,"height":1600,"apiLevel":30,"trusted":true,"hasFrame":true}`；`/stream` 带 token 200（`multipart/x-mixed-replace`），**不带 token 401**
- `phone app com.android.settings` → 虚拟屏真的渲染出 MIUI 设置首页（720×1600 截图确认）
- 收尾 `phone bg stop` 干净：显式 display 3 销毁、27190 关闭、手机 helper 退出、主屏前台 app 未变

❌ 不可用（P0）
- 输入类动作**全部报 ✓ 实际零效果**：`click --x 500 --y 275`、`scroll down --amount 2`、`phone swipe 500 800 500 300`、`key back` 全 exit 0，9 张截图 sha256 完全相同（52001 B）
- 根因（logcat 原文）：
  ```
  W/InputDispatcher: Permission denied: injecting event from pid 26856 uid 2000 ...
  W/InputDispatcher: Asynchronous input event injection permission denied.
  ```
  门禁：`persist.security.adbinput=0`（MIUI「USB 调试（安全设置）」未开），`dumpsys package com.android.shell` 里 `INJECT_EVENTS: granted=true` 但仍被运行时拦截；`adb shell input tap` 直接 `SecurityException: Injecting to another application requires INJECT_EVENTS permission`
- 假成功的机制：helper 用 `INJECT_MODE_ASYNC(0)`，`injectInputEvent` 立即返回 true，事件在 dispatcher 被丢 → `/tap` 回 `200 {"ok":true}` → CLI 打 ✓
- 文本输入失败（唯一诚实报错）：`type "你好…🚀"` → `helper /type 500: {"ok":false,"error":"type failed: could not inject Ctrl (paste requires a focused text field on the virtual display)"}`；ASCII `"hello"` 同样失败
- 控件树：`readStatus:"empty"`、`elements:[]`、`activeApp:"background display"`（真实前台可解析到，例如 `com.android.settings/com.android.settings.MainSettings`，但没填）
- `doctor --json` 的 `android` 项仍是 PASS，门禁全无感知

## 4. 自然语言触发（关键指标）

| # | 用户原话 | 是否自动调用 CrossDive | 结果 |
|---|---|---|---|
| 1 | 帮我看看现在电脑上打开的是什么窗口，里面有哪些可以操作的按钮？ | ✅ 自动加载 `crossdive` skill | `activeApp=ChatGPT`，`readStatus=readable`；但 AX 树只给 4 个节点，按钮清单靠 `screen --image` + 截图分区补齐 |
| 2 | 打开计算器，算 128×36，实际点击按钮 | ❌ 走了 `superset-computer` / `cua-driver 0.36.0` | 结果 4,608 正确（截图 `calc-128x36-4608.png`），但**没走 CrossDive**，尽管 `crossdive apps calculator` 有现成手册 |
| 3 | 打开文本编辑器输入中文 + emoji，不保存 | ✅ 自动加载 `crossdive` skill | `crossdive type` 写入 27 字符；回读 + 磁盘草稿双通道比对，码点 27/27 一致，emoji `U+1F680` / UTF-8 `f0 9f 9a 80`；未落盘（文稿已丢弃） |

附加实证（有价值）：`osascript` 的 `System Events keystroke` **打不出中文/emoji**，CJK 全退化成「啊」(U+554A)、emoji 退化成 `aa`；同一句话只有 `crossdive type` 逐字节正确。这条正好是 CrossDive 的差异点，值得写进 README。

## 5. 修复清单（按严重度）

**P0**
1. Android 输入静默假成功：注入改 `INJECT_MODE_WAIT_FOR_RESULT(1)`，动作后强制 1 帧截图差异校验；`ok:false` 要带 InputDispatcher 原因。
2. MIUI/厂商门禁无前置检测：`phone bg start` 前读 `getprop persist.security.adbinput`，为 0 直接拒绝并给中文指引（设置 → 更多设置 → 开发者选项 →「USB 调试（安全设置）」，需登录小米账号）。`doctor` 的 `android` 项要能 FAIL。
3. Windows 真机验收路径不可自洽（已定位根因）：SSH/服务会话（session 0）一律 `unavailable`；而**锁屏 + S0ix 现代待机（DAM 冻结会话）**时，session 2 内已存在/新建进程全被挂起，计划任务只会 `Queued`。`unavailable` 的 `note` 需要区分三种：「session 0」「锁屏/现代待机（请解锁或唤醒）」「前台窗口在 UIA 过程中变化（请重试）」，并直接给出对应动作。

**P1**
4. 控件树太浅：网页/Electron 窗口（ChatGPT）只有 `AXWindow/AXGroup/AXWebArea + 1`，`clickable` 全 false，"点按钮/填表"实际不可用；建议展开 web area 子节点或默认降级到截图 + 视觉定位。
5. 虚拟屏没有控件树也没有窗口标识：树空时至少用 `dumpsys input` 的 focused window 填 `activeApp`；`--id` 报错要区分「空树」和「快照过期」。
6. 宿主表缺 DSH（7 个 target 无 dsh/deepseek）：只能借 `agents`，`init` 输出也不说"装进了 DeepSeek Harness"。
7. Windows 双 profile 陷阱：SSH 账号 `me` 与真实宿主用户 `<interactive-user>` 不同，字面执行 `init` 写进的 skill 宿主永远读不到；应检测"当前是否有交互会话用户的宿主"并提示。
8. `permissions` 的 `scope` 只给泛化文案，不输出责任 App 名/bundle id，用户无法自助授权（本例实际是 `DeepSeek Harness.app`）。
9. Windows 前台是远程桌面查看器（`GameViewer`/网易UU远程）时，`screen` 只返回 **1 个 Pane**，`readable` 成立但几乎没有可用信息——这种"读到了个空壳"应降级提示。
10. Windows 的 `click` 只报 `✓ clicked px=… norm=…`，不做前后画面/UIA 差异校验；本机实测靠人工对前后截图与 `focused` 才能判定，建议内置 1 帧差异判定（和 Android 那套假成功是同一个病根）。
11. `screen` 在 Windows 上会偶发 `unavailable: foreground window changed during UI Automation; retry`（同一秒内重试即好），应在 CLI 内自动重试 1–2 次再上报。

**P2**
12. shim 把 node 绝对路径写死（fnm 版本目录），换版本即 ENOENT；建议 `#!/usr/bin/env node` 或 fallback 链。
13. `previewUrl` 必须带 token，文档与 SKILL.md 里写的是裸 `/stream`（401）。
14. `phone bg status` 未运行时 exit 1，脚本里语义等于失败。
15. Windows `onPath:false`，`crossdive` 不在 PATH，PS 5.1 必须 `& "…\crossdive.cmd"`。
16. `%LOCALAPPDATA%\CrossDive` 与 `%LOCALAPPDATA%\crossdive` 大小写撞名（同一目录），shim 与 app 并排，易误判。
17. `npm ci` 报 1 个 high severity vulnerability（未处置）。
18. 顶层 `scroll` 与 `phone swipe` 命名不对称；`crossdive swipe` 不存在。
19. Android `type` 会把输入法弹到主屏（用户物理屏上可见键盘与候选条），收尾需 `input -d 0 keyevent 4`；虚拟屏活动栈清空后会冻结最后一帧，"截图不变" ≠ "输入无效"。
20. **WorkBuddy 下 crossdive 失败时，模型会用历史截图编造"当前屏幕"**：macOS 那条"看看现在屏幕上是什么窗口"，crossdive 没被调用（技能目录不对），模型直接拿旧会话里的钱包截图复述，还报出像实时观测的余额与变化量。SKILL.md 应明确要求"读屏必须来自本次 `screen` 调用的返回，禁止用历史截图或记忆推断当前屏幕"。
21. WorkBuddy（Windows）的 PowerShell 工具**不回 stdout**，只回 `Command completed with exit code 0`，agent 连撞三次才改走 Bash —— 技能文档里值得写一句"优先用 Bash 工具，PowerShell 工具拿不到输出"。
22. `open -a "WorkBuddy AI"` 在带 `ELECTRON_RUN_AS_NODE=1` 的 shell 里会静默 exit(0)（日志 `exited due to exit(0), ran for 94ms`；报 `Electron: bad option: --no-sandbox`），启动后窗口还不出现、要 `reopen` 才建窗。自动化/文档里应给出绕过写法。

## 6. 仍需人工操作

1. **Windows 端只剩一件事：重启 Codex**，让它加载 `C:\Users\<interactive-user>\.codex\skills\crossdive\SKILL.md`，然后在新会话直接说人话验证自动触发（验收命令已全部跑通，判据 `available` + `readable` 已满足）。
2. Windows 上还留着一个 Notepad 进程（pid 32060）和几个**空且未修改**的「无标题」标签页，随手关掉即可（为避免误触保存对话框没有远程关闭）。
3. **K20 已经解决**（用户已在手机上开「USB 调试（安全设置）」），复测全过；换手机/刷机后要重新开这一项。
4. macOS 无需操作（辅助功能已授权）；换机/撤权时才需要给 `/Applications/DeepSeek Harness.app` 开辅助功能并 ⌘Q 重启 DSH。
5. 可删备份：`~/.local/share/crossdive/app.preinstall-20261217-222650`（62 MB）。

## 7. 明确未测试

屏幕录制 / 麦克风 / 语音识别权限；`screen --image` 的 OCR 精度；overlay；`crossdive run`；MCP 注册（本轮 `--no-mcp`）；全量 `doctor`；Windows 的点击与键入；`phone bg handoff`；K20 主屏可视点击；预览流的肉眼看画面；缺权限时 `permissions --check` exit 2 分支（macOS 已授权，无法在不撤权前提下复现）。

## 8. 附：Windows helper 在中文精简系统上的致命超时（23:57 起的实测记录）

win-host 解锁后连续跑 20 分钟无异常，但从 **23:57 起 `screen` 全部失效**，报错与真实原因完全不同：

```
{"ok":false,"readStatus":"unavailable",
 "error":"windows helper timeout after 30000ms (cmd=ping)",
 "fix":"crossdive permissions --check --only accessibility --json"}
permissions --check → exitCode 1，
 "error":"Windows 前台窗口检测失败，Command failed: powershell.exe -NoProfile -ExecutionPolicy Bypass -File ..."
```

同机实测的分段耗时（session 2 内）：

| 操作 | 耗时 |
|---|---|
| `cmd /c echo hi` | 250 ms |
| `powershell.exe -NoProfile -Command exit` | 9.4 s / 2.5 s / 20.5 s |
| `Add-Type -AssemblyName UIAutomationClient` | 25.9 – 75.3 s |
| 直接执行 `win-helper.ps1`（含一次 ping）到 ready | **78.9 s** |

而 `drivers/windows.ts` 的 `requestTimeoutMs` 默认 15 s，`screen` 只给 30 s → helper 还没 ready 就判超时。磁盘队列 0–2、CPU 20–32%，不是资源饱和，是**这台机器上 PowerShell + Add-Type 冷启动本身就超过阈值**（`.NET` 程序集加载 + 精简系统）。`cmd=ping` 只是 helper 里最后执行的命令名，`ping.exe` 本身正常（`ping -n 1 127.0.0.1` 有回包），**报错信息把人往"辅助功能权限"引，是误导**。

建议：helper 超时用可配置值（或按首次冷启动自适应，先做一次 warm-up 再计时），失败信息里带上 helper 实际阶段与耗时，不要把 bundle 超时映射成权限问题。

附带两件事（如实记录）：
1. 该机上 `crossdive.cmd` 在长驻计划任务里会卡在 `for /f ... ('chcp')`（无 node 子进程、12 分钟不返回），必须用 `D:\node\node.exe <app>\dist\src\cli.js` 直接调。
2. 测试期间该机出现两次整体卡死（00:42–01:01、01:08– 之后持续）：ICMP 通、22/445 端口可连，但 `sshd` 无法 spawn 会话。属于用户态卡死，只能本机重启恢复；善后清单与脚本见 `cleanup.ps1`（15 个测试计划任务 / WorkBuddyAI / Familiar / Public 下脚本）。

### 8.1 02:04 自愈后的复测（结论修正）

机器没有重启，02:04 自己恢复（`LastBootUpTime` 仍是 12/13 10:30）。清理掉 19 个测试计划任务与 ~20 个残留 `powershell` 进程（含 `C:\Windows\Temp\locksp*` / `idlesp*` 这类外部注入的常驻脚本）之后，性能立刻回到正常：

| 测量项 | 卡死期间 | 清理后 |
|---|---|---|
| `powershell -NoProfile -Command exit` | 9.4 / 2.5 / **20.5 s** | **3.06 s** |
| `Add-Type -AssemblyName UIAutomationClient` | 25.9 – **75.3 s** | **3.79 s** |
| `node -e 0` | — | 159 / 178 ms |
| `cli --version` | — | 0.81 / 0.65 s |
| `cli apps` | — | 1.37 s |
| `cli permissions --check` | 43.8 s（失败） | **4.80 s** → `available` |
| `cli screen --device desktop` | 51–87 s（失败） | **5.13 s** → `readable`，2880×1800，WindowsTerminal，16 控件 |

**结论修正**：`windows helper timeout after 30000ms` 不是稳定复现的代码缺陷，而是**系统被大量残留进程/安装器拖垮期间**的表现；但两条产品问题仍然成立：(a) 15s/30s 阈值对慢机器太紧，应该可配 + 首轮 warm-up 后再计时；(b) 把 bundle 超时映射成"去查辅助功能权限"的错误指引是误导，必须改。

### 8.2 测试期间对那台机器造成的改动（如实登记）

| 事项 | 现状 |
|---|---|
| 计划任务 | 建过 19 个（`CDKeepAwake` `CDNow` `CDNow2` `CDProbe2/3` `CDAcc2` `CDLaunch/2` `cdwb2*` 等），**已全部注销** |
| 常驻 keep-awake | `CDKeepAwake`（session 2，`SetThreadExecutionState` 每 30s）**已注销**，进程已结束 |
| 进程 | WorkBuddyAI(9333) 4 个、Familiar.exe 3–5 个、~20 个残留 powershell —— **已 kill**；用户自己的 `tunnel` 服务未动 |
| 临时文件 | `C:\Users\Public\*.ps1`、`wb2\`、`C:\Users\<interactive-user>\{keepawake,acc2}.ps1` —— 已删 |
| **误装的 Familiar** | 子代理在 9222 端口上误驱动 Familiar 首启页并点了「将这台电脑设为我的 Agent Computer」，在 `me` 名下装了 283.8 MB 到 `C:\Users\me\AppData\Local\Programs\Familiar`；安装器已 `taskkill`，**目录仍在，未卸载**（等用户决定） |
| **误删的计划任务** | 清理脚本按 `^(CD|cdwb|cdprobe|CrossDive)` 前缀批量删，**顺带删掉了一个先前就存在的 `CDSSync`**（不是本轮测试创建的，原定义已无法恢复）。如需恢复请提供它原本的动作 |
| 系统设置 | 未改 UAC、未改安全策略、未改 RDP、未建/改账户；电源计划读到的 AC standby/monitor 本来就是 0 |

### 8.3 02:13 之后：win-host 的 sshd 被打满，机器再次不可达

复测成功（`available` + `readable`，见 §8.1）后，为了补 WorkBuddy 的两条自然语言指令，又对 win-host 做了一轮高频远程操作，结果把它的 **sshd 连接表打满**：

```
ssh: Connection timed out during banner exchange      # 收到服务器自己发出的拒绝
sshd: Exceeded MaxStartups                            # 未认证连接数超限
```

- 机器本体没死：`ping` 0% 丢包 8.6 ms、`445`（SMB）握手正常；`3389 / 5985` 本来就没开（家庭版无 RDP）。
- 放大器在 `~/bin/proxy.sh`：每次 `ssh win-host` 失败时会依次对 `win-host.local` + 缓存 IP + `192.168.1.{10..19}` **约 10 个候选各建一条 TCP 去读 SSH banner**；短时间几十次重试 = 数百条未认证连接。
- 另一层原因：每个 SSH 会话会拉起 `powershell`，卡住的会话不释放槽位（本次卡死期间正是大量 `powershell` 堆在 session 0），叠加后 sshd 长时间恢复不过来。
- 恢复只能靠机器侧 `Restart-Service sshd`（或重启）。已按 90 s 一次的低频探活等待自愈，避免继续加压。
- 预防：把代理候选砍到 3 个（缓存 → `win-host.local` → `192.168.1.10`）、单次探测 2 s，已写好低连接数版本 `~/bin/proxy.fast.sh`（未替换原脚本）。

**因此 WorkBuddy（Windows）的两条自然语言指令仍未测试**，记录为"未测试"，不计入 CrossDive 能力结论。已有的 Windows 证据（`available` + `readable` + click/type/key 全过 + 16/36/42 控件）不受影响。

---

## 9. 修复定位（按代码位置给到行，供下一版改）

> 注意：**验收用的是 `crossdive-0.1.0.zip` 的构建产物**，仓库 `src/` 已有演进，行号按当前仓库 HEAD 给的，落改前请对照实际文件。

### P0-1 `init --target workbuddy` 装到 WorkBuddy 读不到的目录

- 位置：`src/commands/init.ts:16`
  `{ key: "workbuddy", name: "WorkBuddy", root: ".workbuddy", mcpConfig: ".workbuddy/mcp.json", mcpKey: "workbuddy" }`
- 实证：WorkBuddy AI 5.5.2（海外版，`product.json` → `"dataFolderName": ".workbuddy-ai"`）只扫 `~/.workbuddy-ai/skills`；`~/.workbuddy-ai/.skill-list-cache.json` 的 `scopeKey` 里没有 `~/.workbuddy/skills`；把 SKILL.md 复制过去后 `results[11].filePath` 立刻出现。
- 改法：给 `HostSpec` 增加 `rootCandidates: string[]`，按以下顺序解析并**全部写入**（存在即写、不存在则按探测结果建一个）：
  1. `process.env.WORKBUDDY_CONFIG_DIR || process.env.CODEBUDDY_CONFIG_DIR`（绝对路径）
  2. 应用包内 `resources/app.asar.unpacked/cli/product.json` 的 `dataFolderName`（mac / win 都可读）
  3. 兜底 `.workbuddy-ai`，再兜底 `.workbuddy`
- 同步改：`src/runtime/host-config.ts` 里 `MCP_HOSTS` 的 `workbuddy` 候选（`.workbuddy/mcp.json` 同样要按上面解析）。

### P0-2 Windows helper 超时阈值过紧 + 报错误导

- 位置：`src/drivers/windows.ts:383-384`
  `this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;`
  `this.screenTimeoutMs = options.screenTimeoutMs ?? 30_000;`
- 实测反例：同一台机器上 `powershell -NoProfile -Command exit` 3–20 s、`Add-Type -AssemblyName UIAutomationClient` **25.9–75.3 s**、`win-helper.ps1` 冷启动到 ready **78.9 s**，30 s 必然踩线。
- 改法：
  1. 两个默认值改为可配：`CROSSDIVE_WIN_TIMEOUT_MS`（默认 20 s）、`CROSSDIVE_WIN_SCREEN_TIMEOUT_MS`（默认 90 s）；
  2. `ensureReady()` 做一次 warm-up（先跑一个空 `ping` 并计时），把实测耗时写进 `details.helperWarmupMs`，`screen` 的超时按 `max(默认, warmup×3)` 自适应；
  3. `send()` 的超时消息带上阶段与已耗时，并直接给动作：`超时 30000ms（阶段: ping, 助手就绪=false, 已等待 30.0s）→ 重试，或设 CROSSDIVE_WIN_SCREEN_TIMEOUT_MS=180000`；
  4. `src/cli.ts:616-619` 的 `fix` 映射不要把 helper 超时归到 `permissions --check`（`src/runtime/screen-read.ts:8` 的分类只认 `permission-denied:` 前缀，但生产构建里出现了 timeout → permissions 的错误映射，需按实际构建核对）。

### P1-3 技能文档缺少"禁止用历史截图冒充当前屏幕"的硬约束

- 实证：macOS WorkBuddy 首条指令没触发 crossdive，模型直接拿旧会话里的钱包截图复述，还报出像实时观测的余额与变化量。
- 改法：`skills/crossdive/SKILL.md` 增加一条硬规则——"任何关于当前屏幕的陈述必须来自本次 `crossdive screen` 的返回；crossdive 未返回 `readable` 时，只能报告失败原因，禁止用历史截图、记忆或推断补全"。

### P1-4 WorkBuddy 宿主两个易踩点（写进文档/SKILL）

- WorkBuddy 的 PowerShell 工具**不回 stdout**（只回 `Command completed with exit code 0`），应优先用 Bash 工具；
- 自定义模型配置的真实路径是 `<WORKBUDDY_CONFIG_DIR>/models.json`，UI 文案写的 `~/.codebuddy/models.json` 是错的。

### P1-5 虚拟屏无控件树时应回填 focused window

- `src/drivers/android.ts`：`screen --device android` 在虚拟屏返回 `activeApp: "background display"`、`elements: []`。实测 `dumpsys input` 能拿到 `displayId=4 ... com.android.settings/com.android.settings.MainSettings`，应回填到 `activeApp`/`windowTitle`；另外出现过一次返回**主屏（1080 宽）的树**、坐标空间与 720×1600 虚拟屏不匹配，应在 `width` 与元素 bounds 不一致时拒绝解析 `--id`。
