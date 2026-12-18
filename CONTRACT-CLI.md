# CrossDive CLI 契约

> 默认输出紧凑纯文本。安装、权限检查和读屏支持 `--json` 供宿主解析。
> Windows 的 `--json` 使用标准 Unicode 转义，可直接通过 Windows PowerShell 5.1 的 `ConvertFrom-Json` 读取中文和 Emoji，无需调整终端代码页。`permissions --open --json` 的 `opened` 只表示是否打开设置，授权状态需用 `--check` 验证。
> 一般退出码为 `0` 成功、`1` 运行时失败、`2` 参数错误。`permissions` 和 `doctor` 缺少所检查的必需权限时也返回 `2`，宿主应读取 JSON 判断原因。
> 命令名、子命令名、flag 名一律小写短横线，**不得改名**；文档（SKILL.md / README / LAUNCH）只允许引用这里列的写法。
> 安装主路径是 npm：`npx -y crossdive@0.1.1 <命令>`（0.1.1 为当前发布版），`init` 写下的 `shim.path` 等价。本文列命令名时写 `crossdive <命令>`，指的都是这个 CLI；源码 ZIP 仅在离线时使用。

## 顶层命令

| 命令 | 说明 |
|---|---|
| `crossdive init [--all] [--target <name> \| --skills-dir <绝对目录>] [--mcp] [--no-mcp] [--force] [--json]` | 默认安装 Skill 和 CLI 启动器。`--target` 限制宿主范围，`--mcp` 为所选支持的宿主注册 MCP。仅支持 MCP 的 Claude Desktop 在自动检测到或显式指定时通过 MCP 接入。`--no-mcp` 禁止所有 MCP 写入。 |
| `crossdive doctor [--target <name> \| --skills-dir <绝对目录>] [--json]` | 6 项体检：桌面驱动/四项权限、ADB+设备、本地模型端点、宿主 Skill、语音/ASR（可选）、互通/LAN（可选）；**缺必需权限 exit 2** |
| `crossdive demo` | 3 秒真 Overlay + 只读控件树演示（**绝不点击/输入**） |
| `crossdive devices [--json]` | 列出桌面/Android 设备 |
| `crossdive screen [--device <spec>] [--image [<path>]] [--json]` | 读编号控件树；`--image` 附带缩放 JPEG |
| `crossdive click [--id <n>] [--x <0-1000> --y <0-1000>] [--device <spec>] [--double] [--right] [--label "<text>"]` | 点击（桌面会先闪 0.4s 光圈波纹） |
| `crossdive type "<text>" [--enter] [--device <spec>]` | 输入文本（中文/Emoji 必须可用） |
| `crossdive key "<keys>" [--device <spec>]` | 组合键，如 `ctrl+c`、`alt+tab`、`enter`、`esc` |
| `crossdive scroll <up\|down\|left\|right> [--amount <n>] [--x <0-1000>] [--y <0-1000>] [--device <spec>]` | 滚动 |
| `crossdive phone pair <ip:port> <code>` | 无线调试配对（封装 `adb pair`） |
| `crossdive phone connect <ip:port>` | 无线调试连接 |
| `crossdive phone bg <start\|stop\|handoff\|status> [--device android:<serial>] [--json]` | `status` 返回 `running`，正常未运行时退出码为 0，已知后台屏失联时返回错误。`start` 提供本次 `previewUrl`。 |
| `crossdive phone app <package>` | 在目标屏打开 App |
| `crossdive swipe <x1> <y1> <x2> <y2> [--device android:<serial>]` | 在上次读屏确认的 Android 屏幕滑动，坐标范围 0 到 1000。也可用 `crossdive phone swipe`。 |
| `crossdive phone back` / `crossdive phone home` | 返回 / 回主屏 |
| `crossdive overlay <status\|flash\|hide>` | 悬浮层控制；`flash` 接受 `--x --y --label`；`status/flash` 支持 `--hold <秒>` |
| `crossdive models [--vision] [--prefer largest\|fastest] [--json]` | 探测本机本地模型运行时（1234/11434/8080/8000/18099），列出 ctx / vision 并给出硬件建议 |
| `crossdive phone net [--json]` | 只读诊断：本机网卡、tailscale 节点、adb 设备地址类型与可达性，附 4 种跨网连法 |
| `crossdive voice [--lang <bcp47>] [--max-sec <n>] [--silence-ms <n>] [--asr-url <url>] [--asr-model <id>] [--asr-key-file <path>] [--wav <file.wav>] [--run] [--device <spec>] [--json]` | 零模型语音：先原生识别，失败回落录音 + ASR 复用；`--run` 把转写当 goal 执行 |
| `crossdive apps [<id>] [--json]` | 列出/查看内置 per-App 操作手册（`skills/crossdive/apps/*.md`） |
| `crossdive permissions [--check] [--only <id>] [--open <id>] [--json]` | macOS 默认显示四项权限。`--only` 单独检查一项，`--open` 打开对应的 macOS 设置，二者互斥。可用 ID 为 `accessibility`、`screen-recording`、`microphone`、`speech` 和 `input-monitoring`。Windows 用 `--only accessibility` 探测前台窗口。 |
| `crossdive uninstall [--skills-dir <绝对目录>] [--dry-run] [--json]` | 只撤销 crossdive 写过的东西（skill / MCP 条目 / shim） |
| `crossdive mcp` | 启动 stdio MCP Server（转交 `src/mcp/server.ts`） |
| `crossdive run "<goal>" [--base-url <url>] [--model <name>] [--max-steps <n>]` | Strata 本地独立循环（转交 `src/agent/loop.ts`） |

## Skill 目录

- `--target agy`（别名 `antigravity`）使用 AGY 用户级 `~/.gemini/config/skills`。`--target gemini` 使用 `~/.gemini/skills`。
- Claude Code、Codex 分别以 `CLAUDE_CONFIG_DIR`、`CODEX_HOME` 指定配置根目录。WorkBuddy 优先用 `WORKBUDDY_CONFIG_DIR`，其次用 `CODEBUDDY_CONFIG_DIR`。两者都未设置时，显式 `--target workbuddy` 同时写入 WorkBuddy AI 的 `~/.workbuddy-ai/skills` 和 WorkBuddy 的 `~/.workbuddy/skills`，自动探测仅使用已存在的配置根目录。
- 同时设置 `CROSSDIVE_HOME` 并显式选择 `--target` 时，宿主配置根指向隔离目录之外会让 `init` 在写入前退出，退出码为 `1`。
- `--skills-dir` 优先于 `CROSSDIVE_SKILLS_DIR`，直接指向宿主实际扫描的 Skill 目录，必须为绝对路径。`init` 写入其下的 `crossdive/SKILL.md` 和共享启动器。指定目录的 `uninstall` 仅移除该目录下受管的 CrossDive Skill，保留启动器及 MCP。自定义目录不能与 `--target`、`--all` 或 `--mcp` 同用。

## `--device` 取值

- 省略 → 桌面设备（`desktop`）
- `desktop` → 桌面
- `android` → 第一个在线的 Android 设备
- `android:<serial>` → 指定 serial

## 关键输出约定

- `screen` 文本输出第一行：`<deviceId> · <windowTitle 或 activeApp> · <width>x<height>`，随后每行一个 `[id] Role "label" @(x,y)`。
- `screen --device desktop --json` 返回屏幕状态及 `readStatus`。只有本轮调用成功，返回目标设备、`readStatus=readable` 及实际窗口或控件信息，才可报告所见。仅有标题或 `Pane` 时只确认外层窗口。`empty` 表示没有可用内容，`permission-denied` 表示缺少权限，`unavailable` 表示读屏不可用。缺少状态字段或只有退出码 `0` 都不能判定成功。截图使用 `screenshotPath`，仅 `--image -` 会内联 base64。
- `doctor --json` 结构：`{ ok, exitCode, checks: [{ id, title, ok, optional?, detail, fix? }] }`；`id` 取值 `desktop|android|model|skills|voice|connectivity`；`exitCode` 0 全绿 / 2 缺必需权限 / 1 其它。
- `init` 打印 `宿主 | Skill | MCP 配置 | 状态`。`init --json` 返回 `ok`、`rows`、`mcpRows`、`restartHosts`、`warnings` 和 `nextLine` 等字段。`ok` 只表示安装步骤的结果。Skill 模式下用本次返回的 `shim.path` 绝对路径调用本地 CLI，Windows 保留 `.cmd` 文件名，PowerShell 在带引号的路径前加 `&`，Claude Desktop 单独安装时没有启动器。只为新写入或更新的 MCP 配置提示重启。
- `phone bg start --json` 成功时返回 `ok`、`displayId` 和 `previewUrl`。仅在本机浏览器使用本次会话、目标屏幕实际返回的完整链接。若缺失则报告预览不可用，禁止拼接、复用、写入日志或转发链接及令牌。
- 安装并验证时，由宿主通过启动器执行 `permissions --check --only accessibility --json`，检查通过后执行 `screen --device desktop --json`。仅支持 MCP 的客户端直接调用 `get_screen_state`，指定 `device` 为 `desktop`。只用本轮 CLI 标准输出 JSON 或 MCP 返回判断，不得用历史、缓存或其他工具代替。首次读屏无需 `doctor`。
  - macOS 授权时返回 `0`，确认缺失时返回 `2`，此时才运行 `permissions --open accessibility`。探针失败返回 `1`、`error` 和空的 `items`，不能据此要求授权。
  - Windows 的 `items` 为空。`permissions --check` 默认检查前台窗口的 UI Automation 访问权限。显式检查仅适用于 macOS 的项目会返回未验证，退出码为 `1`。根据 `windowsAccess.status` 判断，`available`（退出码 `0`）表示可继续尝试读屏，`permission-denied`（`2`）提示切换到普通窗口或交给用户操作，`unavailable`（`1`）报告检测原因，必要时等用户解锁、处理 UAC 或恢复交互会话。禁止自动提权。
  - Linux 返回 `0` 和空的 `items`，以实际读屏结果为准。

## 文件所有权（严禁越界）

见计划 §五 每个 Worker 的"独占文件"；共享只读：`src/contracts.ts`、`src/runtime/stop.ts`、`src/drivers/registry.ts`。
