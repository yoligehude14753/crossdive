# CrossDive 项目现状

截至 2026 年 12 月 18 日，CrossDive 已在 [GitHub](https://github.com/yoligehude14753/crossdive) 公开，0.1.1 发布到 npm（`npx -y crossdive@0.1.1`，`npm view crossdive version` = 0.1.1），[v0.1.1 源码包](https://github.com/yoligehude14753/crossdive/releases/download/v0.1.1/crossdive-0.1.1.zip) 仍可离线下载。仓库默认展示[英文 README]

## 当前能力

| 能力 | 当前状态与主要缺口 | 详情 |
|---|---|---|
| 安装与首次使用 | 安装、诊断和卸载共用目录规则。优先使用宿主指定的配置根。显式选择的宿主配置根与 `CROSSDIVE_HOME` 隔离范围冲突时，写入前停止并说明原因。显式选择 WorkBuddy 且没有配置变量时，同时安装到 `.workbuddy-ai` 和 `.workbuddy`。AGY 使用 `.gemini/config/skills`。共享目录用 `--target agents`，其他扫描目录用 `--skills-dir` 指定绝对路径。文件存在只证明已落盘，宿主调用需看新会话记录。 | [本地首页](../site/index.html) · [安装说明](../README.zh-CN.md#快速安装) · [Skill](../skills/crossdive/SKILL.md) |
| 桌面操作 | macOS 展开 AX 可访问子树并标注浅树。Windows 区分 Session 0、未登录、安全桌面和前台变化。CLI、MCP 和本地循环按设备绑定读屏记录，macOS 和 Windows 输入前核对窗口，按编号点击时重新比对控件。目标变化、读屏失败或操作未确认时停止，不自动重放。 | [桌面驱动](../src/drivers/) · [权限检查](../src/commands/permissions.ts) · [快照](../src/runtime/snapshot-cache.ts) |
| Android 后台屏 | 逐台检查厂商输入开关，等待系统分发结果并核对同屏变化。Android 11 起按显示器查询窗口并核对根节点，区分可见应用 `visibleApp` 和输入焦点 `activeApp`。读树失败保留错误并返回 `unavailable`，仅在核实窗口没有可用控件时返回 `empty`。K20 用当前 ZIP 在虚拟屏 10 打开设置页，滚动一次后返回 `frame-changed`，两次读屏均为 `readable`，控件由 31 个变为 30 个。停止后无助手、虚拟屏或专用转发残留。厂商开关关闭时的拒绝分支仅有模拟验证。 | [驱动](../src/drivers/android.ts) · [窗口读取](../android-helper/src/dev/crossdive/helper/TreeProbe.java) · [原始真机报告](testing/crossdive-0.1.0-real-device-acceptance-2026-12-17.md) |
| AI 指针（规划，未实现） | 现状：输入走真实系统指针（macOS `CGEventPost(kCGHIDEventTap)`、Windows `SendInput` 绝对坐标），点击只有 0.42 秒一次性波纹，无持久指针实体。调研+实测结论：系统只有一根硬件光标，第二指针只能「语义操作 + 覆盖层」。L1 按目标类 mac 5/10、Windows 覆盖更窄且 9/32 用例会抢焦点；L2 macOS 11/15 生效（遮挡/不在当前 Space/最小化 3/3 过，全屏与 cmd-click 失败），Windows 仅 RichEdit 认 PostMessage；L3 两边本机都做不到（mac 虚拟显示器只是「看不见的工作面」，Windows 隐藏桌面无光标/显示/UIA），真隔离需另一台机器或 VM。CuaDriver 0.36 用 SkyLight 私有通道做到后台点击 8/8、指针 0px；自建 PoC 0px、0 次前台切换、59.4fps。 | [调研总纲](research/cursor-independence/00-独立AI指针-调研与规划-20261218.md) · [三层实测](research/cursor-independence/09-三层实测结论-20261218.md) · [索引](research/cursor-independence/README.md) · [PoC](internal/cursor-poc/) |
| 模型与语音 | 默认处理宿主已提交的文字或语音请求。单独录音时，`voice` 负责转写，`voice --run` 在采集完成后交给模型执行。可按需发现本地模型、复用已有识别服务或 Whisper。 | [模型和语音验证](../internal/REPORT-WAVE6.md) |
| 官网与演示 | [crossdive.yoliyoli.uk](https://crossdive.yoliyoli.uk) 的[中文](../site/index.html?lang=zh)和[英文](../site/index.html?lang=en)页面使用[新标志](../site/mark.svg)，静音自动轮播六个场景，支持手动切换。演示涵盖 YouTube 选片和换片、Mac 剪辑、Windows CAD 打印预览、手机发送徒步路线到手表、查高铁或航班、起草回信。语音文字和执行状态随播放进度切换。「开始使用」的宿主清单、终端命令与 `init.ts` 支持的 9 个 `--target` 一致。两版 README 均使用对应语言的 Mac 剪辑动图，链接到官网同一场景，并提供独立有声 MP4 下载。 | [演示轮播](../site/app.js) · [语音时间线](../site/voice.js) · [安装](../site/setup.js) · [录屏工程](../scripts/preview/) |

[十二条双语录屏](../site/media/)使用合成语音。网页用[无字幕视频](../site/media/player/)配同步语音条，独立 MP4 内嵌动态字幕。中文高铁片剪自 12306 真机录屏，其余使用离线交互页面模拟。Mac 演示使用系统指针和 0.42 秒红色点击波纹，手机指针用于标示触点。手表片停在等待同步。未实测助手端到端完成这些任务。[YouTube](../scripts/preview/youtube.cjs) 和 [Mac 剪辑](../scripts/preview/mac-video.cjs) 使用本机 Apple 壁纸素材，公开前需确认再分发授权或更换。

## 接入与发布边界

- 官网是纯静态目录 `site/`，部署在 Cloudflare Pages 项目 `crossdive`（`wrangler pages deploy site`），自定义域 `crossdive.yoliyoli.uk` 由 Pages 签发证书，没有源站、没有隧道、没有常驻机器。12 条演示视频与 `crossdive-0.1.1.zip` 不在 Pages 上分发：`site/app.js` 在非本机访问时指向 GitHub Release `v0.1.1` 的资产（实测 3.5–4.2 MB/s），页脚与安装步骤的下载链接同样指向该 Release。真实浏览器整页加载 2.0 s，其中 HTML 0.47–0.54 s。已知上限：本机到 Cloudflare 的边缘链路会偶发抖动（同一分钟内 0.8–15 s），与源站位置无关；视频走 GitHub 正是为了绕开这一段。
- 主安装路径是 npm：`npx -y crossdive@0.1.1 init --target <host> --json`，包在 2026-12-18 发布（tag `latest`）。`init` 会把 runtime 落到 `~/.local/share/crossdive/runtimes/0.1.1` 并写 `shim.path`，之后的命令走该绝对路径。离线时改用 Release 里的 `crossdive-0.1.1.zip`，解压后 `npm ci && npm run build` 再 `node dist/src/cli.js init`。[安装器](../src/commands/init.ts)通过 `--target` 限定宿主，默认安装 Skill 与[本地启动器](../src/runtime/host-config.ts)，自动更新已知旧版和未改动的受管 Skill。`--mcp` 可额外注册 MCP，Claude Desktop 仅用 MCP。启动器和 MCP 均绑定本机 Node 与 CLI 的绝对路径，移动目录或更换 Node 后需重新安装。
- 当前 0.1.1 ZIP 的 SHA-256 为 `330e2ee40b5df28f37589e4ec198c164d7eb3c84d623b8adf8b73d0e99aefd8b`。Windows 11 win-host、macOS 和 K20 的验收均从该包解压构建。全量回归 341 项，339 项通过、0 项失败。自动跳过的两项已另测，win-host 实际运行原生权限探针，Mac 用合成音频验证原生编码器输出 16 kHz 单声道 PCM WAV。
- win-host 的交互会话 1 返回 `available`，首次读屏耗时 2079 毫秒。真实 WinForms 测试窗口内按编号点击一次，计数变为 1。输入 `验收 中文🚀 A7` 一次，表单事件和 UI Automation 回读均逐字一致。SSH 会话 0 正确返回 `session-zero`，临时任务、测试进程及远端目录已清理。此前的 30 秒握手超时未复现，原因仍未确定。
- Windows 输入通过 `focusId` 绑定读屏时的控件，发送前检查焦点和可编辑性，发送后核对完整文本。切换到同窗另一输入框、只读框均在发送前拒绝。限长框把 `ABC` 截为 `A` 时退出码为 1，保留已写入字符，不重放。缺少可读 UIA 值或无法核实非空文本选区的控件暂不支持输入。PowerShell 5.1 默认代码页 936 已验证中文、空格、Emoji 路径和错误信息。
- Mac 本地 WKWebView 的 `AXWebArea` 下可读到按钮和输入框。首次焦点未就绪时拒绝读取，重新读屏后按编号点击一次，页面计数由 0 变 1，中文和 Emoji 回读一致。未据此判定 ChatGPT 的全部网页控件都可用。此前 DSH 新对话已自动调用同版 Skill，在系统计算器按键 7 次并回读 `128×36` 和 `4,608`。
- WorkBuddy 双目录、Claude Code、Codex、AGY、共享目录和自定义目录均已核对安装内容。Codex 在最终包的独立项目中自动读取 Skill 并执行 `apps calculator --json`，返回数字键盘、清除键和等号。Claude Code 已注册 Skill，本机网关列出的 8 个 Claude 模型均返回 400，提示没有上游承接。AGY 已列出 Skill，账号服务返回 403。两者均在工具调用前停止，尚未验证自然语言触发。
- 跨网络操作需要可达的私有连接，现有记录仅确认同网段设备在线。待手机端接入私网后再验收跨网连接、操作与重连。
