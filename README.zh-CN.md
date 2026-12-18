# CrossDive

让你已有的 AI 助手查看和操作电脑及 Android 手机。你可以直接在原来的对话里说「看看当前窗口」或「把手机上的地址填到电脑表格里」。

![license](https://img.shields.io/badge/license-MIT-blue) ![node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen)

## 安装到当前助手

从 [v0.1.1 release](https://github.com/yoligehude14753/crossdive/releases/download/v0.1.1/crossdive-0.1.1.zip) 下载 `crossdive-0.1.1.zip`，解压到长期保留的目录，用助手打开它。需要 Node.js 20 或更高版本和 npm。

**复制给助手**

```text
请只为当前助手安装本目录的 CrossDive。用 Node.js 20+ 依次执行 npm ci 和 npm run build，Windows 用 npm.cmd，失败就停止。运行 node dist/src/cli.js init --target <host> --no-mcp --json。将 <host> 换成当前宿主标识（Codex=codex、Claude Code=claude、Cursor=cursor、WorkBuddy AI/WorkBuddy=workbuddy、Qoder=qoder、AGY=agy、Gemini=gemini）。其他 Skill 宿主把 --target <host> 换成 --skills-dir 和带引号的实际 Skill 扫描目录绝对路径。无法确定就先问我。Claude Desktop 仅用 --target claude-desktop --json，重开后调用 get_screen_state 读取 desktop。
检查 ok 和 warnings。仅在 Skill 安装成功后，用本次返回的 shim.path 绝对路径 运行 permissions --check --only accessibility --json。PowerShell 在带引号的路径前加 &。macOS 仅在确认缺少辅助功能权限时运行 permissions --open accessibility，告诉我该授权给哪个应用，授权后复查。Windows 查看 windowsAccess.status，仅在 available（0）时继续。permission-denied（2）请我切换到普通窗口，unavailable（1）请说明原因，必要时等我解锁或处理 UAC。不要提权。检测出错就停止并报告原因。通过后执行一次 screen --device desktop --json。
只认本轮成功读取 desktop 的 CLI 标准输出 JSON 或 MCP 返回。仅在 readStatus=readable 且有实际窗口或控件信息时简述所见，省略敏感信息。只有标题或 Pane 就只报外层窗口。缺少证据时说明原因，不得用安装结果、退出码、历史、缓存或其他工具代替。不要点击、输入、截图或配置手机、语音和模型。
```

**也可以在源码目录运行一条命令**。以下以 Codex 为例。

macOS / Linux

```bash
npm ci && npm run build && node dist/src/cli.js init --target codex --no-mcp --json
```

Windows PowerShell 5.1 / PowerShell 7 / cmd

```powershell
cmd.exe /d /c "npm.cmd ci && npm.cmd run build && node dist/src/cli.js init --target codex --no-mcp --json"
```

命令只安装文件。完成后在同一个助手里说「看看我当前的电脑窗口」。如果助手要重新加载 Skill，开一个新会话再说这句话。请助手仅报告本次读到的窗口或控件，读不到时说明原因。

### 选择宿主和更新

- `--target agy`（Antigravity / AGY）安装到用户级 `~/.gemini/config/skills`。`--target gemini` 安装到 `~/.gemini/skills`。其他标识有 `claude`（Claude Code）、`codex`、`cursor`、`workbuddy`、`qoder` 和 `agents`（共享 `~/.agents/skills`）。省略目标和自定义目录会自动探测多个宿主。
- Claude Code 和 Codex 分别使用 `CLAUDE_CONFIG_DIR` 和 `CODEX_HOME` 指定的配置根目录。WorkBuddy 优先使用 `WORKBUDDY_CONFIG_DIR`，其次使用 `CODEBUDDY_CONFIG_DIR`。未设置时，`--target workbuddy` 同时写入 WorkBuddy AI 的 `~/.workbuddy-ai/skills` 和 WorkBuddy 的 `~/.workbuddy/skills`，自动探测只写入已存在的配置根目录。
- 设置 `CROSSDIVE_HOME` 后，显式选择的宿主配置目录必须在该目录内。如果配置根指向外部，`init` 会在写入前停止。请清除冲突的环境变量或将配置目录移入隔离目录。
- 其他宿主可在构建后运行 `node dist/src/cli.js init --skills-dir "<绝对目录>" --no-mcp --json`。将占位符换成宿主实际扫描的 Skill 目录，安装器直接在其中写入 `crossdive/SKILL.md`。也可用 `CROSSDIVE_SKILLS_DIR`，两种方式均不能与 `--target`、`--all` 或 `--mcp` 同用。`doctor` 和 `uninstall` 可指定同一目录，指定目录卸载时保留共享启动器和 MCP。
- 支持 Skill 的助手默认安装 `SKILL.md` 和本机 CLI 启动器。`--no-mcp` 禁止写入 MCP 配置。需要给支持 MCP 的宿主注册工具时，改用 `--mcp`。Claude Desktop 仅支持 MCP，构建后执行 `node dist/src/cli.js init --target claude-desktop --json`，按 `restartHosts` 提示重开，用 `get_screen_state` 指定 `device` 为 `desktop`，仅在 `readStatus=readable` 时确认读取成功。该路径没有 `shim.path`。
- 启动器和 MCP 使用安装时的 Node 与 CLI 绝对路径。保留源码、依赖和构建产物。移动目录或更换 Node 后重新执行安装命令。下文的 `crossdive` 代表 `init --json` 返回的 `shim.path`，路径含空格时请加引号。
- 重新安装会更新已知旧版及未经修改的受管 Skill。若看到保留本地修改的提示，检查内容后再决定是否加 `--force` 覆盖。

## 权限

首次验证使用 `permissions --check --only accessibility --json`。

- **Windows** 的 `items` 为空。在 Windows 上，`permissions --check` 默认检查前台窗口的 UI Automation 访问权限。显式检查仅适用于 macOS 的项目会返回未验证，退出码为 `1`。读取 `windowsAccess.status` 判断前台窗口的 UI Automation 访问状态。`available`（退出码 `0`）时继续读屏。`permission-denied`（`2`）时切换到非管理员窗口或由本人完成该步。`unavailable`（`1`）时查看诊断信息，必要时解锁、处理 UAC 或切回交互桌面后重试。助手不会自动提权。PowerShell 中，将本次 `init --json` 返回的 `shim.path` 完整绝对路径赋给 `$shim`，运行 `& "$shim" permissions --check --only accessibility --json`。
- **macOS** 返回 `0` 表示已授权，`2` 表示缺少授权，`1` 表示检测失败。以系统列出的应用为准，按 `restartRequired` 提示重开并复查。
- **Linux** 返回空的 `items`，以实际读屏结果为准。

| 任务 | macOS 权限 | 检查命令 |
|---|---|---|
| 读取控件、点击或输入 | 辅助功能 | `crossdive permissions --check --only accessibility --json` |
| 截图 | 屏幕录制 | `crossdive permissions --check --only screen-recording --json` |
| 单独录音 | 麦克风 | `crossdive permissions --check --only microphone --json` |
| 使用 macOS 系统语音识别 | 语音识别 | `crossdive permissions --check --only speech --json` |

macOS 只有确认缺少当前所需权限时，才用 `crossdive permissions --open <id>` 打开对应设置。使用助手自带的语音输入无需为 CrossDive 单独录音。`crossdive permissions` 可查看四项状态，`crossdive doctor --json` 仅用于排查故障。

## 演示

![CrossDive 桌面演示——状态胶囊、带标签的点击波纹、用点击画出的示意图](assets/demo.gif)

第一屏是一次真实的 CLI 运行：状态胶囊滑出，然后一串带标签的点击在活画布上画出东西。每次点击先闪 0.4 秒带文字的波纹，全程不抢焦点。`phone bg start` 走 `adb` 在手机上开第二块屏（手机上不装任何东西），浏览器实时预览，`bg handoff` 请求把页面交还手机，`bg stop` 干净释放。

片子从仓库里重新生成：`./scripts/record-desktop-demo.sh` 和 `./scripts/record-phone-demo.sh`。`scripts/` 不随 npm 包发布——没 clone 仓库就忽略这两条命令。

## 连通性

这里没有任何一条要求"手机和电脑一直待在同一个局域网"，也没有任何一条要求一直连着线。

完整剧本（四档：同一 Wi-Fi / USB / 组网 / SSH 跳板）——每档都写了前置条件、确切命令、成功判据和三个常见失败：见 [docs/connectivity.md](docs/connectivity.md)。现场诊断先跑 `crossdive phone net`。

| 模式 | 什么时候用 | 跑什么 |
|---|---|---|
| **本机直连**（默认） | 只操作桌面 | 什么都不用——桌面驱动是本机进程，零网络 |
| **同一 Wi-Fi · 无线调试** | 手机日常场景，最省事 | 一次性 `crossdive phone pair <ip:port> <code>`，之后 `crossdive phone connect <ip:port>` |
| **USB** | 完全没有网络（锁死的 Wi-Fi、飞行模式、酒店） | 插线、开 USB 调试就行——`adb` 走线缆，不用 `phone connect`；`crossdive devices` 能看到它，要指名就加 `--device android:<serial>` |
| **跨网** | 手机在蜂窝网、电脑在别处 | 两端挂同一个私有组网（Tailscale / ZeroTier），然后 `crossdive phone connect <100.x.y.z:5555>`；或者把手机那侧的 `adb` 端口 SSH 隧道到本机，连 `127.0.0.1:<隧道端口>` |

电脑断开后，手机上的应用可能仍在运行，但助手无法继续通过断开的连接读屏或发送操作。恢复连接后运行 `crossdive phone bg status`，重新读取目标屏幕，确认进度再继续。

如需本机预览，只在本机浏览器打开 `crossdive phone bg start --json` 为本次会话和目标屏幕返回的完整 `previewUrl`。链接可能含令牌，不要自行拼接、复用旧链接、写入日志或发到聊天里。未返回链接时说明预览不可用。

## App 操作手册

会读控件树 ≠ 知道微信怎么排布。`crossdive apps` 列出内置手册，`crossdive apps <id>` 看详情：

```bash
crossdive apps               # id · 名称 · 平台 · tree: node|shot
crossdive apps wechat        # 入口、固定底栏、"发出去之前先问"的边界
```

内置 8 个：

| id | 平台 · 读树方式 | 手册写了哪些入口 |
|---|---|---|
| `wechat` | Android · shot | 四个 tab（微信 / 通讯录 / 发现 / 我）；点会话行、按发送、进 我 → 服务 都属"先问再做" |
| `feishu` | Android · shot | Messenger / Calendar / 云文档 / Contacts；打开文档、发消息属于"先问再做" |
| `chrome` | 双端 · node | `ctrl+l` 打地址栏、`ctrl+1…9` 切标签、⋮ 菜单；导航和提交表单属于"先问再做" |
| `android-settings` | Android · node | 顶层列表、开发者选项、重置选项（只看页面，绝不点重置） |
| `macos-system-settings` | 桌面 · node | 侧边栏、Privacy & Security，以及上面**权限**那四个面板 |
| `calculator` | 双端 · node | 数字键盘、`AC` / `C`、`=`——任何设备上最快的冒烟测试 |
| `notes` | 桌面 · node | Folders / Notes 侧边栏、New Note、搜索；分享笔记属于"先问再做" |
| `files` | 双端 · node | 汉堡菜单、搜索、排序；移动或改名文件属于"先问再做" |

每份手册都写明 `tree: node`（按 `--id` 点，稳）还是 `tree: shot`（虚拟屏没有辅助功能树：看实时预览、点归一化 `--x/--y`，把意图写进 `--label`），以及哪些动作属于**对外动作**、必须先确认。

**没有手册的 App 不是死路。** 走通用循环：`screen` → 挑 role 和 label 对得上的控件 → `click --id` / `type` → **再读一遍** → 决定下一步。连续两次点击没反应，说明 id 过期或树是空的——重读，并退到 `--image` + 坐标。手册是捷径，不是前置条件。

## 为什么

Skydive 这一代 Agent 都停在桌面，而且干活的时候大多把你机器占了：一个抢焦点的浮窗、一个跟你抢的鼠标指针、一颗正好盖住你正在读的内容的状态胶囊。

两个口子一直没人补：

1. **一半的活儿在手机上。** 只有移动端的 App、2FA 验证码、只在手机 App 里显示的价格。桌面为主的 Agent 只能给你一张截图，然后摊手。
2. **"本地"通常只是"一部分本地"。** 语音本地、点击本地、决策上云——屏幕画面还是发出去了。

CrossDive 把这两个口子一起补上：Android 是一等公民目标，悬浮层天生穿透，整条循环可以完全跑在你自己机器上的模型上。

## 它做什么

```
        你的 Agent（Codex · Claude Code · Cursor · WorkBuddy · Qoder · Antigravity）
                             │  MCP over stdio  /  shell
                    ┌────────▼──────────┐
                    │     crossdive     │  同一套坐标空间 [0,1000]
                    │  读树 → 点击 →    │  悬浮层穿透，从不抢焦点
                    │      再读         │
                    └───┬───────────┬───┘
       桌面 helper       │           │   adb（USB 或 Wi-Fi，不推 APK）
              ┌─────────▼───┐   ┌───▼─────────────────────────────┐
              │ macOS       │   │ Android · 后台虚拟屏            │
              │ Windows     │   │ 第二块屏，主屏照常用            │
              │ Linux/X11   │   │ 127.0.0.1:27190 实时预览        │
              └─────────────┘   └──────────────┬──────────────────┘
                                               │
                                 浏览器实时预览 + 一句命令交还用户
```

### 桌面 —— macOS / Windows / Linux

每个系统一个原生 helper（辅助功能 / UI Automation / X11），返回的是带编号的控件树：

```
$ crossdive screen
desktop · System Settings · 1440x900
[1] AXWindow "System Settings" @(500,60)
[7] AXButton "Appearance" @(180,300)

$ crossdive click --id 7 --label "open Appearance" --hold 0.4
✓ click · desktop · Clicking "open Appearance" → (259,270)
```

按 **id** 点，不靠猜像素——布局漂了 id 还对；`--x/--y` 只是兜底。每次点击先闪 0.4 秒光圈波纹，把你给的 `--label` 带上去，旁边看的人永远知道刚发生了什么；`--hold <秒>` 让波纹多停一会儿，`--hold 0` 直接不等。悬浮层是穿透的：不抢焦点，不挡底下那个 App。

### Android —— 是第二块屏，不是你的屏

`crossdive phone bg start` 通过 `adb` 创建后台虚拟屏。操作前核对返回的 `displayId`。遇到敏感步骤，停止操作，用 `crossdive phone bg handoff` 请求将应用切回主屏，检查结果后再告知用户是否已交还。`crossdive phone bg stop` 用于释放虚拟屏。

### 一套输出形状，通吃所有设备

坐标在桌面和手机上都是整数 `[0,1000]`，默认输出是紧凑纯文本（宿主的模型读起来省 Token），要结构就加 `--json`。1440×900 的桌面和 1080×2400 的手机，模型只需要一套心智模型。

| 桌面 | Android | 悬浮层、手册 & Agent |
|---|---|---|
| `crossdive doctor` | `crossdive phone pair <ip:port> <code>` | `crossdive overlay status` |
| `crossdive permissions` | `crossdive phone connect <ip:port>` | `crossdive overlay flash --x 500 --y 500 --label "test"` |
| `crossdive devices` | `crossdive phone bg start` | `crossdive apps` / `crossdive apps wechat` |
| `crossdive screen --image <path>` | `crossdive phone bg handoff` | `crossdive mcp` |
| `crossdive click --id <n> --label "…"` | `crossdive phone app <package>` | `crossdive run "<goal>" --max-steps 25` |
| `crossdive type "<text>" --enter` | `crossdive phone swipe <x1> <y1> <x2> <y2>` | `crossdive demo` / `crossdive voice` |
| `crossdive key "ctrl+l"` / `crossdive scroll down --amount 3` | `crossdive phone back` / `crossdive phone home` | `crossdive init` / `crossdive uninstall` |

## 和其他方案比

| | **CrossDive** | Skydive（OpenAI） | Freefall | Opensky | localdive |
|---|---|---|---|---|---|
| **跨端范围** | macOS · Windows · Linux · **Android** | 仅 macOS | macOS 14+ | macOS · Windows · Linux | macOS · Windows · Linux |
| **悬浮层穿透、不抢焦点** | **有** —— 原生状态条 + 0.4 秒带文字的点击波纹，浮在目标 App 上 | partial —— 只在 ChatGPT 窗口里做标注 | —（未见说明） | —（未见说明） | —（未见说明） |
| **Android 后台虚拟屏** | **有** —— 第二块屏、浏览器实时预览、一句命令交还 | 无 | 无 | 无 | 无 |
| **纯本地零费用** | **是** —— CLI + 悬浮层 + Strata 循环；不要账号、不要 API Key，云端可选 | 否 —— 付费套餐 + 云端模型 | partial —— 可接本地模型 | partial —— 离线 Ollama 模式 | 是 |
| **安装依赖** | 源码、Node.js 20+ 和 npm | ChatGPT 桌面端 + 套餐 | macOS 应用安装包 | 签名安装包 | pip / npm |
| **许可证** | MIT | 专有 | MIT | MIT | Apache-2.0 |

`partial` = 部分成立 / 取决于所选模型。`—` = 该项目自己的 README 里没写，不等于做不到。数据取自 2026-12-17 的公开 README，对外引用前请再核一遍。

## 本地模型（Strata）

一行把 Strata 拉起来——不要 TUI、视觉走 GPU、128k 上下文、所有确认一次给完：

```bash
strata launch --family qwen4 --model compact --vision gpu --context 128k --yes --no-tui
```

两个权重覆盖全部场景：

- **`Qwen4-35B-A3B compact`** —— 默认主推。12 GB 显存吃得下，Mac 上 16 GB 统一内存也够。稀疏 MoE，但照样能读编号控件树、选中对的控件、把桌面 ↔ 手机的多步目标一次走完，不靠反复重试。
- **`Qwen3.8-Flash-Next`** —— 高速旗舰：总参约 125B、激活约 6B。12 GB 显存 + 32 GB 内存跑起来，首个动作基本是秒回；目标长、机器有余量就上它。

稠密的 14B/32B 也还能跑，只是在"每 GB 显存换多少效果"这件事上不如上面两个。

### 先看本机有什么：`crossdive models`

```bash
crossdive models
# endpoint                  | model                    | ctx   | vision
# http://127.0.0.1:11434/v1 | qwen3-vl:4b-instruct     | 32k   | yes
# 硬件：24 GB · Apple M4 · metal · 建议 13B
```

并行探测 **LM Studio(`1234`) · Ollama(`11434`) · llama.cpp(`8080`) · vLLM(`8000`) · 个人隧道(`18099`)**（各 800ms，没有就静默跳过），读真实的**上下文长度与视觉能力**（`input_modalities` → Ollama `/api/show` → 名字启发），再用 `--vision` / `--prefer largest|fastest` 选一个；`crossdive run` 不传 `--base-url` 时走同一套选择，不用记模型名。查不到的字段显示 `?`，不编默认值。

Strata 起来之后就是一个 **`http://127.0.0.1:8080/v1`** 的 OpenAI 兼容端点，`crossdive run` 默认就连它。Ollama 是另一条日常路线，用它自己的端口 `11434`：

```bash
crossdive run "打开设置，切到深色模式，截图给我看" \
  --base-url http://127.0.0.1:8080/v1 --max-steps 20
```

任何 OpenAI 兼容端点都一样能接——llama.cpp、LM Studio、vLLM，或者拿个人隧道把远端箱子映射成 `http://127.0.0.1:18099/v1` 这种本地转发端口。不给 `--model` 时自动用端点报上来的第一个模型，结果行会打印它**实际用的** `baseUrl`。

| 模型 | 内存占用（数量级） | 适合干什么 |
|---|---|---|
| **`Qwen4-35B-A3B compact`**（MoE，激活约 3B） | 约 12 GB | **默认** —— 读树、点、输入、多步目标 |
| **`Qwen3.8-Flash-Next`**（总参约 125B / 激活约 6B） | 12 GB 显存 + 32 GB 内存 | 高速旗舰 —— 长目标、首个动作最快 |
| 稠密 14B | 约 16 GB | 多步表单、桌面 ↔ 手机交还 |
| 稠密 32B | 约 24 GB | 长目标、少走弯路、选控件更准 |

**经验值**，按 4-bit 量化量级估的：量化方式、上下文长度、推理框架都能让它上下浮动好几个 GB。统一内存的 Mac 请当成内存占用来读。

循环本身是为本地模型写的：全部文本动作历史都留（便宜，还吃 KV 缓存），但**只保留最近两张截图**，更早的帧压成 `[screenshot omitted to preserve KV cache]`。优先读控件树，只在树为空或模型主动要求时才附图。三道刹车：`Esc` 按两下立刻终止，连续三次完全相同的动作自动停，`--max-steps` 兜住总步数。

## 语音（零模型 ASR）

`crossdive voice` 录一句话（16 kHz / 16-bit / 单声道 WAV），转成文字打到 stdout；加 `--run` 就把这段文字交给驱动屏幕的同一个循环去执行。包里不带模型、不下载任何权重——它复用你已经有的 ASR 能力，按顺序取第一条命中的：

1. **你显式指定的那个。** `--asr-url` 或 `CROSSDIVE_ASR_URL`：任何 OpenAI 兼容的 `POST /v1/audio/transcriptions`——Qwen3-ASR、`whisper-server`、Groq、OpenAI 本身都行。token 用 `--asr-key-file <路径>`（或 `CROSSDIVE_ASR_KEY`）从文件读，不打印、不进日志。
2. **本机已经在跑的。** 自动探 `:8178`、`:8000`、`:8080` 上的 `/v1/audio/transcriptions`，上周随手起的转写服务不用加任何参数就能被接上。
3. **本机已装的 CLI。** 先 `mlx_whisper`，再 `whisper-cli` / `whisper-cpp`。
4. **macOS 系统语音。** `SFSpeechRecognizer`，语言包支持时纯离线，识别中的半句实时刷到悬浮层上。这一条要先给**麦克风 + 语音识别**权限（见上面「权限」）——第一次录音前两项都开好。

```bash
crossdive voice                  # 只转写并打印——先看文字对不对
crossdive voice --run            # 同一段录音，转写完直接当目标执行
crossdive voice --lang zh-CN --max-sec 20 --silence-ms 1500
```

离开本机的只有 16 kHz 单声道 WAV；录到全静音时直接短路成空转写，不会变成一次失败请求。`Esc` 按两下照样中止录音。`doctor` 会显示它命中了上面哪一级，作为**可选**检查项，永远不影响体检总结果。

## 安全

- **`Esc` 按两下，永远有效。** 物理急停——正在跑的循环和悬浮层立刻消失。开始任何桌面会话前，先跟用户说这一句。
- **`SKILL.md` 就是约定。** 边界写在一个人能读、能改的自然语言文件里：真实付款、对外发消息、删数据、改账号安全设置——这四件事前先停下问。
- **敏感操作由用户完成。** 遇到付款页或密码页，暂停操作并检查 `crossdive phone bg handoff` 的返回结果。交还失败时停止并说明原因。

## 运行要求

- **Node.js 20+ 和 npm** 用于源码安装。
- **桌面** 支持 macOS 13+（需要 Command Line Tools，权限按任务授予）、Windows 10/11（UI Automation）和 Linux X11（Wayland 仅部分支持）。
- **Android：** 11+；在 Android 15（API 35）上验证过。需要 platform-tools 里的 `adb`。同一 Wi-Fi 无线调试最省事；USB 不需要网络；其余拓扑用 Tailscale/ZeroTier 或 SSH 隧道覆盖。
- **本地模型（可选）：** 任意 OpenAI 兼容端点；默认的 `Qwen4-35B-A3B compact` 约 12 GB 显存（Mac 上 16 GB 统一内存即可）。
- **网络** 通常在 `npm ci` 下载依赖时需要。本机桌面驱动可离线使用，远程手机和模型端点需保持可达。

## 常见问题

- **找不到 `crossdive`**。使用本次 `init --json` 返回的 `shim.path` 绝对路径。Windows 请保留完整的 `.cmd` 文件名，在 PowerShell 中用 `&` 调用带引号的路径。
- **安装后看不到 MCP 工具**。Skill 模式直接调用启动器。显式注册 MCP 后，请检查 `mcpRows`，按 `restartHosts` 提示重开对应宿主。
- **想彻底清掉** → `crossdive uninstall --dry-run`，再 `crossdive uninstall`。只删 crossdive 自己的 key 和文件。
- **macOS helper 编译不过** → 只需要 Command Line Tools：`xcode-select --install`。helper 是 Objective-C，首次运行时用系统 `clang` 编译并缓存——不用装 Xcode，也不用 Swift 工具链，没有别的配置。
- **首次读屏没有内容**。`readStatus` 为 `empty` 时，将普通应用窗口切到前台后重试。`permission-denied` 时检查对应权限。`unavailable` 时查看驱动错误。仅当本轮返回 `readable` 和实际窗口或控件信息时才能确认读屏，缺少状态字段或仅有退出码 `0` 都无法确认。
- **`--image` 没产出文件**。在 macOS 上先检查 `screen-recording`，若已授权则查看截图错误和输出路径。
- **macOS 语音识别被拒绝**。确认缺少 `speech` 授权后，执行 `crossdive permissions --open speech`。
- **`adb: no devices`** → 先 `crossdive devices`，再重新配对：配对弹窗里那个端口**不是**连接端口。走 Tailscale 时用组网 IP，别用局域网 IP。
- **电脑休眠后手机任务停滞**。连接断开时先执行 `crossdive phone connect <ip:port>`，再用 `crossdive phone bg status` 和一次新的读屏检查进度。
- **Android 后台虚拟屏的 `/tree` 返回 `supported:false`** → 预期行为：虚拟屏基本不暴露辅助功能树，CrossDive 会自动走截图视觉模式。看实时预览，点归一化坐标。
- **点击返回 ok 但界面没变** → id 过期了；重试前先重新 `crossdive screen`，连续两次没反应就换 `--image` + 坐标。
- **`crossdive run` 找不到模型** → 先跑 `crossdive models` 看本机哪些运行时活着；也可以显式带 `--base-url`。结果行会打印实际用的端点与模型。
- **不知道某个 App 怎么排布** → `crossdive apps` 看内置 8 份手册；没有手册就用通用 `screen → click → 再读` 循环。

## 许可证

MIT —— 见 [LICENSE](LICENSE)。

本项目的 Android 后台虚拟屏思路（第二块屏 + 浏览器实时预览 + 交还用户）来自 Mika 的 Apache-2.0 虚拟屏工作，想法归她，这里的实现是自己写的。也谢谢 Skydive 之后那一批开源同行——Freefall、Opensky、localdive——是它们在公开场合证明了桌面 Agent 应该是什么手感。
