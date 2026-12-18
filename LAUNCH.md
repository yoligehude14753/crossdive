# LAUNCH.md — CrossDive 首发分发手册（T-0 → T+72h）

> 这是运营执行清单，不是宣言。每条都是"点哪里、填什么、发什么"。
> 所有命令只引用 `CONTRACT-CLI.md` 里冻结的写法；品牌写 `CrossDive`，命令写 `crossdive`。
> GitHub 账号 `yoligehude14753`，仓库 `https://github.com/yoligehude14753/crossdive`，官网 `https://crossdive.yoliyoli.uk`；`crossdive@0.1.1` 已发布到 npm；`assets/demo.gif` 已录，对比数据仍待补。

## 0. T-0 之前必须齐的 8 件事（缺一条就别开始计时）

| # | 项 | 验收 |
|---|---|---|
| 1 | 已发布 `crossdive@0.1.1` 到 npm（`npm view crossdive version` = 0.1.1，2026-12-18）；`crossdive-0.1.1.zip` 挂在 v0.1.1 Release 供离线安装 | 干净缓存下 `npx -y crossdive@0.1.1 demo` 30 秒内出悬浮层；`npx -y crossdive@0.1.1 init --target codex --json` 打出宿主表 |
| 2 | GitHub 公开仓库 + `LICENSE` + `README.md` | 未登录状态能打开 `https://github.com/yoligehude14753/crossdive` |
| 3 | GitHub Topics | `mcp` `mcp-server` `computer-use` `gui-agent` `android-automation` `local-llm` `cross-device` |
| 4 | `assets/demo.gif`（≤5 MB，15 秒） | README 第一屏能看；原片 1080p MP4 备着发社媒 |
| 5 | `server.json` 的 `name` 与 `package.json` 的 `mcpName` 一致 | 都为 `io.github.yoligehude14753/crossdive` |
| 6 | 3 条真机证据截图（Mac 悬浮层 / Win 控件树 / 手机后台虚拟屏） | 存 `docs/shots/`，社媒配图直接用 |
| 7 | **干净机器验证全局安装**：`npm i -g crossdive && crossdive init` | 全新 macOS 用户（无 `~/.claude`、无 npm 全局包）上：`crossdive --version` 有输出 → `init` 打印 `宿主 \| 路径 \| 状态` 且 MCP 条目写进 `~/.claude.json` → 重开 Claude Code 后工具列表出现 crossdive。任一步失败就不发版，不要用"用户自己会配"糊过去 |
| 8 | **`crossdive uninstall` 可逆**：`--dry-run` 能列、实跑能删干净 | 先 `init` 再 `uninstall`，`~/.claude.json` 只剩其他 key（crossdive 条目消失、备份文件仍在），`~/.claude/skills/crossdive/` 与 `~/.local/bin/crossdive` 都不在了；随后 `git diff` 级别的对比证明非 crossdive 内容零改动 |

**一句话定位（所有渠道不许跑偏）**：跨端（桌面 + 安卓）、悬浮层穿透不抢焦点、纯本地零费用。

---

## 1. MCP 市场：按这个顺序提交（前一个能验证再进下一个）

顺序有依赖：Official Registry 是其余站点的"可信来源"，Glama 的评分徽章是部分 awesome 列表的入库前提。

### 1.1 Official MCP Registry（第 1 天第 1 小时）

前置：npm 已发布 —— `crossdive@0.1.1` 已上线（`npm view crossdive version` = 0.1.1）；`package.json` 有 `mcpName`；仓库根有 `server.json`。

```bash
# 安装发布器
brew install mcp-publisher

# 确认 server.json 已就位（本项目已有，不需要再 init）
ls server.json

# GitHub 命名空间走 OAuth
mcp-publisher login github

# 发布
mcp-publisher publish

# 验证（GitHub 账号 yoligehude14753）
curl "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.yoligehude14753/crossdive"
```

要点：
- `name` 必须是 `io.github.yoligehude14753/crossdive`，账号与 `mcp-publisher login github` 登录的 `yoligehude14753` 一致，否则报 `Namespace not authorized`。
- npm 包的归属校验读 `package.json` 的 `mcpName`，与 `server.json.name` 一字不差；不一致报 `Package validation failed`。
- 之后每次改 `server.json` 都要抬 package 版本再 `publish`，registry 不接受同版本覆盖。

### 1.2 Glama（第 1 天第 2 小时）

- 入口：glama.ai 用 GitHub 登录 → "Add MCP Server" → 填 `https://github.com/yoligehude14753/crossdive`。
- 它会自动拉仓库、跑构建、算分，生成徽章。**把徽章贴回 README 顶部**——`punkpeye/awesome-mcp-servers` 一类列表的维护者会看这个。
- 要点：确保 `crossdive mcp` 无参数即启动 stdio server（不要额外 flag）；描述里保留 `computer use` / `android` / `local` 三个词，站点搜索靠它们。

### 1.3 mcp.so（第 1 天第 2 小时，可与 Glama 并行）

- 网页 Submit → 仓库 URL、分类选 **Developer Tools / OS Automation**、一句话描述、logo 用仓库 social preview。
- 要点：描述别写营销句，写"它能干什么"：`Reads the accessibility tree and clicks by element id on desktop and inside an Android background virtual display.`

### 1.4 MCP Market（第 1 天第 3 小时）

- 网页 Submit server → GitHub URL + 分类 + 支持客户端清单（Claude Code / Cursor / Codex / 其他 MCP 宿主）。
- 要点：客户端清单别只填一个；这个站点按"能在哪些客户端用"做筛选。

### 1.5 Smithery（第 1 天第 3 小时）

- 仓库根已有 `smithery.yaml`；smithery.ai 登录 → 添加 server → 选 GitHub 仓库 → 让它构建。
- 成功后地址形如 `https://smithery.ai/server/<namespace>/crossdive`，回到 README 的快速安装（Quick start）段加一行"或在 Smithery 一键装"。
- 要点：stdio server 需要 `startCommand` 配置正确（`npx -y crossdive mcp`）；构建失败多半是 Node 版本或启动命令路径，按站点日志改 `smithery.yaml`，不要改 CLI。

---

## 2. 6 个 Awesome PR（一天内发完，每个 PR 只改一行）

规则：先读该仓库 `CONTRIBUTING.md`；按它的字母序/分类插入；PR 标题用 `Add CrossDive`；正文一句话 + 一句自证（可复现命令）。

| # | 仓库 | 分类归属 | PR 文案（一行，直接用） |
|---|---|---|---|
| 1 | `punkpeye/awesome-mcp-servers` | `🖥️ OS Automation` | `CrossDive — click-by-element-id GUI control for desktop (macOS/Windows/Linux) and Android background virtual displays; click-through overlay, local-model loop, MIT.` |
| 2 | `hesreallyhim/awesome-claude-code` | `## Skills` | `crossdive — a skill that teaches Claude Code to read a numbered accessibility tree, click by id, and drive an Android background display with handoff; ships an MCP server too.` |
| 3 | `e2b-dev/awesome-ai-agents` | 新条目，`Category: General purpose, Productivity` | `CrossDive — cross-device GUI agent: desktop plus Android second display, click-through overlay, runs against any OpenAI-compatible local endpoint.` |
| 4 | `rafska/awesome-local-llm` | `Tools → Computer Use` | `CrossDive — local-first GUI agent loop (Strata/Ollama/vLLM); keeps only the last two screenshots to protect KV cache, reads element trees instead of pixels.` |
| 5 | `ranpox/awesome-computer-use` | `Projects` | `CrossDive — open-source computer-use agent spanning desktop and Android; normalized [0,1000] coordinates, id-based clicking, MIT.` |
| 6 | `spencerpauly/awesome-cursor-skills` | `Skills → Utilities` | `crossdive — Cursor skill for real GUI control: numbered element tree, click by id, Android background display with browser preview and handoff.` |

PR 正文模板（英文，60 词内）：

```
Adds CrossDive, an MIT-licensed GUI agent that works on desktop and Android.

Why it belongs here: it is the only entry I know of that drives an Android
*background* virtual display (main screen stays free) while also exposing a
click-through overlay on the host, and it runs fully against a local
OpenAI-compatible endpoint.

Verify: npx -y crossdive@0.1.1 demo   (read-only, 30 s, no permissions needed)
Repo: https://github.com/yoligehude14753/crossdive
```

发完在 `LAUNCH.md` 同目录记一张表（仓库 / PR 链接 / 状态），72 小时内回一次评论即可，不要催。

---

## 3. 社媒：每渠道 1 个标题 + 1 个正文模板（克制，不标题党）

统一素材：`assets/demo.gif` + 一张手机后台虚拟屏截图 + 一条 30 秒命令。

### 3.1 Hacker News（Show HN）

标题（≤80 字符，不要感叹号）：
`Show HN: CrossDive – a GUI agent that also drives an Android background display`

正文（≤150 词）：

```
Skydive-style agents are desktop-only, and the phone is where half my work is —
the app with no desktop build, the 2FA prompt, the price that only shows up in
the mobile app.

CrossDive treats Android as a first-class target. It creates a background
virtual display on the phone over adb (no APK), prints a live browser preview at
127.0.0.1:27190, and drives apps there while your main screen stays free. Payment
and password pages hand back to the real screen in one command.

On desktop the overlay is click-through: a status bar plus a 0.4 s labelled
ripple that never takes focus. Everything speaks one coordinate space, [0,1000],
on both devices. The loop runs against any OpenAI-compatible endpoint and keeps
only the last two screenshots to protect the KV cache.

npx -y crossdive@0.1.1 demo — read-only, 30 seconds, no permissions needed.
MIT. Feedback on the Android virtual-display approach especially welcome.
```

### 3.2 r/LocalLLaMA

标题：`A GUI agent loop built for local models: element trees first, only 2 screenshots kept`

正文（≤150 词）：

```
Most computer-use loops burn your context on screenshots. I built the loop the
other way: read the numbered accessibility tree, click by element id, re-read.
Text history is kept in full (cheap, and it plays well with prefix/KV cache);
screenshots are capped at the last two, older frames collapse to a placeholder.

It also reaches past the desktop: Android gets a background virtual display over
adb, so the agent works in a second display while your main screen stays usable,
with a browser preview and a one-command handoff to the real screen.

Any OpenAI-compatible endpoint works — Strata, Ollama, llama.cpp, LM Studio,
vLLM; no --model means "first model the endpoint reports". Rough sizing from my
own runs: 7–8B needs ~8 GB VRAM class, 14B ~16 GB, 32B ~24 GB.

MIT, npx -y crossdive@0.1.1 demo takes 30 s. I would like critique of the
image-windowing tradeoff, not stars.
```

### 3.3 r/ClaudeAI

标题：`A skill + MCP server that lets Claude Code click by element id on desktop and Android`

正文（≤150 词）：

```
Claude Code is good at reading text and bad at touching a GUI. This is a skill
plus a stdio MCP server that gives it an actual loop:

- crossdive screen → numbered tree, one line per element: [7] AXButton "Appearance" @(180,300)
- crossdive click --id 7 --label "open Appearance" → clicks, draws a 0.4 s ripple
- re-read before the next action; ids are only valid for the frame you just read

The overlay is click-through, so it never steals focus from what you are doing.
Android is included: a background virtual display means the agent works in a
second display, your main screen stays yours, and phone bg handoff returns the
page to the real screen at payment or password steps.

Installs with npx -y crossdive@0.1.1 init; SKILL.md is plain language you can edit.
MIT.
```

### 3.4 r/cursor

标题：`CrossDive: a Cursor skill for real GUI control (numbered tree, click by id, Android too)`

正文（≤150 词）：

```
Cursor can edit the app; it cannot click through the app's settings to verify the
change. This skill closes that loop.

crossdive screen returns a numbered element tree; crossdive click --id <n> clicks
by id instead of guessing pixels, then you re-read and confirm. On desktop the
click is preceded by a 0.4 s labelled ripple in a click-through overlay — visible
to you, invisible to focus.

It also drives Android. phone bg start creates a background virtual display (no
APK), gives you a live browser preview, and you operate apps there while your
phone's main screen stays free; phone bg handoff returns the page to the phone
when a flow hits something sensitive.

npx -y crossdive@0.1.1 init wires it into Cursor in about 10 seconds;
npx -y crossdive@0.1.1 demo is a read-only 30-second look. MIT, macOS/Windows/Linux.
```

### 3.5 X（一条主推 + 3 条 thread）

主推（≤280 字符）：

```
Skydive-style agents stop at the desktop.

CrossDive does desktop *and* Android: a background virtual display on the phone
(no APK, main screen stays free), a click-through overlay that never steals
focus, a loop on your own model.

npx -y crossdive@0.1.1 demo — 30 s, read-only. MIT.
```

Thread：
1. `The overlay is the part people notice: status bar + a 0.4 s ripple with the label you passed, drawn click-through so focus never moves. You watch the agent work without losing your window.`
2. `Android is not screen mirroring. It is a second display created over adb. Your main screen stays usable; a browser tab at 127.0.0.1:27190 shows the agent's screen; one command hands the page back to the phone at payment steps.`
3. `Local by default: any OpenAI-compatible endpoint, element trees before screenshots, only the last two frames kept so the KV cache survives. 8B class runs in ~8 GB VRAM.`

### 3.6 V2EX（分享创造节点）

标题：`[分享创造] CrossDive：让 Agent 真的能操作安卓——后台虚拟屏，不占你主屏`

正文（≤150 词）：

```
做这个的起因很具体：桌面 Agent 一堆，但一半的活儿在手机上——只有移动端的 App、验证码、只在 App 里显示的价格。

CrossDive 把安卓当一等公民：走 adb 在手机上开一块后台虚拟屏（不推 APK），电脑浏览器打开 127.0.0.1:27190 就能实时看它在干什么，你的主屏一直空着。走到付款或密码页，一条命令把页面交还手机主屏，你自己收尾。

桌面这边悬浮层是穿透的：状态条 + 点击前 0.4 秒带文字的波纹，不抢焦点、不挡窗口。桌面和手机共用一套 [0,1000] 归一化坐标。

模型可以完全本地：任何 OpenAI 兼容端点都行，循环只留最近两张截图，保 KV 缓存。

MIT，`npx -y crossdive@0.1.1 demo` 30 秒只读体验。欢迎拍砖，尤其是虚拟屏那块的取舍。
```

### 3.7 小红书

标题：`把手机交给 AI 干活，我的主屏还能正常刷`

正文（≤150 词）：

```
说个我最近天天在用的东西。

电脑上的 AI 能帮我改代码，但一到"你去手机上把这个设置改一下"，它就瞎了。CrossDive 补的就是这一步：它在手机后台开一块虚拟屏，自己在里面点，我主屏照常刷消息，电脑浏览器还能实时看它在干嘛。

最舒服的是它不抢焦点。屏幕顶上一条状态条，点哪儿先闪一下带文字的圈，我一眼就知道它在做什么，不用切窗口。

走到付款、输密码这种地方，一条命令就把页面还回我手机，我自己来。

装起来就一句 npx -y crossdive@0.1.1 init，三十秒能看个只读演示。

开源 MIT，跑本地模型也行，不花 token 钱。
```

> 发帖纪律：一天内不在超过 3 个渠道重复同一段话；HN 和 Reddit 用不同开头；所有渠道先给可复现命令，再给观点。

---

## 4. Roadmap Issue 模板（6 个，发完就别再刷空壳）

每个都用同一骨架：**背景（为什么现在不做会痛）/ 方案要点 / 验收标准（可执行）**。

### Issue 1 — `Wayland (GNOME/KDE) first-class desktop support`
背景：X11 走 `XTest` 就够，Wayland 一律被合成器拦住，Linux 用户实际用不了。
方案：走 `xdg-desktop-portal` 的 `RemoteDesktop` + `ScreenCast`，权限一次性授权，驱动内部仍用 `[0,1000]`。
验收：GNOME 46 与 KDE 6 上 `crossdive doctor` 的 desktop 检查为 `ok:true`；`crossdive screen` 返回非空控件树；`crossdive click --id <n>` 命中目标；`docs/shots/wayland-gnome.png` 与 `wayland-kde.png` 进仓库。

### Issue 2 — `Windows: element tree for WebView2 / Electron apps`
背景：UIA 对 Chromium 系只给一层壳，控件树为空就只能退化成截图 + 坐标，Token 成本翻倍。
方案：接 `IUIAutomation` 的 MSAA/`IAccessible2` 桥，或开 Chromium 的 accessibility 开关后重读。
验收：VS Code（Electron）与一个 WebView2 应用上 `crossdive screen` 至少返回 20 个可点元素；`click --id` 成功率 ≥ 90%（连续 20 次脚本化点击记录）；`tests/` 里加一条离线快照用例。

### Issue 3 — `One helper, many virtual displays`
背景：现在 `phone bg start` 一块屏，两个 App 并行就得串行等待，长任务互相堵。
方案：helper 侧维护 `displayId` 池，`--device android:<serial>` 外再加 display 选择；`phone bg status` 输出列表而非单值。
验收：同一台手机上同时开 2 块虚拟屏，`crossdive screen --device android` 能指定 display 读树；两块屏各自 `handoff` 互不影响；`phone bg stop` 后 `ps` 与 `dumpsys display` 均无残留。

### Issue 4 — `Strata: schema-constrained actions`
背景：小模型偶尔输出不存在的 id 或越界坐标，循环靠重试兜，浪费步数。
方案：给 tool-call 加 JSON Schema 约束（`id` 必须来自上一帧、坐标整数且在 `[0,1000]`），不合规直接本地拒绝并回喂错误。
验收：一个 4B 模型在 50 步基准上"非法动作"比例从当前值降到 <2%；`--max-steps` 平均消耗下降；`tests/` 覆盖拒绝路径。

### Issue 5 — `Record and replay a session`
背景：重复流程（每天导一次报表）不该每次都跑模型，用户也想审一遍再放行。
方案：`screen → click/type/key` 序列落成 JSON（含前后帧哈希），回放时哈希不匹配就停下并要求人工确认。
验收：录一段 10 步流程，回放 3 次全绿；故意改一处布局后回放停在预期步骤并打印差异；文件格式写进 `docs/replay-format.md`。

### Issue 6 — `Android: multi-touch gestures and clipboard bridge`
背景：双指缩放、长按拖拽目前只能靠单点 swipe 近似，剪贴板也过不去，跨端复制粘贴要人手动搬。
方案：helper 侧加多指 `InputEvent` 注入；剪贴板走 `/clipboard` 路由（仅本地回环）。
验收：地图类 App 上双指缩放可用；`crossdive type` 支持从本机剪贴板取文本的显式开关；隐私说明里写清剪贴板只走 `127.0.0.1`。

---

## 5. 首日时间线（T-0 = `npm publish 0.1.1` 成功那一刻，2026-12-18）

| 时间 | 动作 | 完成标志 |
|---|---|---|
| T-0h | 干净容器里复核 npm 路径：`npx -y crossdive@0.1.1 init --target codex --json`，再 `npx -y crossdive@0.1.1 demo` | `init` 打出宿主表 + MCP 条目，重开宿主后工具可见；`demo` 30 秒内出悬浮层 |
| T-0h | 干净容器里 `crossdive uninstall` 收尾 | crossdive 条目与文件全部消失，其他配置零改动 |
| T-0h | 推公开仓库 + 打 Topics + 建 6 个 Roadmap Issue | Issue 全部有验收标准 |
| T+0~1h | Official MCP Registry：`mcp-publisher publish` + curl 验证 | `search` 返回本条目 |
| T+1~2h | Glama 提交并拿到徽章 → 贴回 README；mcp.so 提交 | 两个站点点开能搜到 |
| T+2~3h | MCP Market + Smithery 提交；Smithery 构建通过 | Smithery server 页面可访问 |
| T+3~4h | 6 个 Awesome PR 全部发出（按 §2 表） | 6 条 PR 链接记录在案 |
| T+4~5h | 写 HN 草稿，自读一遍删形容词；准备 3 张截图 | 草稿 ≤150 词 |
| T+5h | HN 发布（美东上午 = 北京 21:00~23:00 区间） | 拿到 item id |
| T+5~8h | 守着 HN 回评论：只答技术问题，不辩论定位 | 每条实质评论 1 小时内回 |
| T+8~10h | r/LocalLLaMA 发（HN 之后 3 小时，别同时） | 帖子在线 |
| T+10~12h | X 主推 + 3 条 thread；V2EX 分享创造 | 两条都发出 |
| T+12~14h | r/ClaudeAI + r/cursor（间隔 1 小时，正文不同） | 两条在线 |
| T+14~16h | 小红书发（配 GIF 首帧 + 手机截图） | 笔记过审 |
| T+16~24h | 收口：把重复提问整理成 README 的 Troubleshooting 条目 | README 多 2~4 条 |
| T+24h | 复盘：哪个渠道带来 `npm` 下载、哪个带来 Issue | 一张 4 列小表（渠道/曝光/下载/Issue） |
| T+24~30h | 给 6 个 PR 各回一次礼貌 ping（只 ping 一次） | 无未回 PR |
| T+30~40h | 处理首批 Issue：能当天修的当天 PR，不能的写清"为什么现在不做" | 无空壳 Issue |
| T+40~48h | 发一条"first 48h"技术帖（Android 虚拟屏实现细节） | 帖子带架构图 |
| T+48~60h | 收 Glama/mcp.so/Smithery 的收录反馈并改描述文案 | 三个站点描述一致 |
| T+60~72h | 结算：`npm` 下载曲线、Star、Issue、PR 状态写进 `LAUNCH-LOG.md` | 一页纸复盘，不再加渠道 |

**72 小时后停手**：不再新增渠道、不再刷 Issue、不再改 README 定位。把时间投到 Issue 1（Wayland）和 Issue 2（Electron 控件树）——这两个决定了 Windows/Linux 用户的留存。
