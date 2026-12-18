# <img src="site/mark.svg" width="36" height="36" alt=""> CrossDive

[English](README.md) · **简体中文** · [官网](https://crossdive.yoliyoli.uk/?lang=zh) · [快速安装](#快速安装) · [离线 ZIP v0.1.1](https://github.com/yoligehude14753/crossdive/releases/download/v0.1.1/crossdive-0.1.1.zip)

**在你常用的 AI 助手里，用一句话操作电脑和 Android 手机。**

CrossDive 让 Codex、Claude Code 等助手读出窗口里的按钮和输入框，按编号点击、输入文字，再读一次屏幕核对结果。接上 Android 后，助手还能在手机的后台虚拟屏里操作应用。

> “把开头两秒剪掉，再加一秒淡入。”

[![Mac 剪辑模拟演示，裁掉开头两秒并加上一秒淡入。点击打开官网播放器。](assets/trim-zh.webp)](https://crossdive.yoliyoli.uk/?lang=zh&scene=mac-video)

[播放剪辑演示](https://crossdive.yoliyoli.uk/?lang=zh&scene=mac-video) · [下载有声 MP4](https://raw.githubusercontent.com/yoligehude14753/crossdive/main/site/media/mac-video-zh.mp4)

**更多演示**　[YouTube 换片](https://crossdive.yoliyoli.uk/?lang=zh&scene=youtube) · [CAD 打印预览](https://crossdive.yoliyoli.uk/?lang=zh&scene=win-cad) · [发送路线到手表](https://crossdive.yoliyoli.uk/?lang=zh&scene=watch) · [查高铁余票](https://crossdive.yoliyoli.uk/?lang=zh&scene=travel) · [起草回信](https://crossdive.yoliyoli.uk/?lang=zh&scene=mail)

高铁片剪自 12306 真机录屏，其余场景使用模拟界面。手表片停在等待同步。以上视频展示操作流程，尚未验证助手能独立完成这些任务。

## 快速安装

准备好 **Node.js 20+**。包已发布在 npm：[`crossdive`](https://www.npmjs.com/package/crossdive)，`npm view crossdive version` 输出 `0.1.1`。不用克隆仓库，`npx` 会拉取安装包，启动器会记住它落地的位置。

下面以 **Codex** 为例。使用 Claude Code、Antigravity 或 WorkBuddy 时，把命令中的 `codex` 分别换成 `claude`、`agy` 或 `workbuddy`。

**macOS / Linux / Windows**

```bash
npx -y crossdive@0.1.1 init --target codex --no-mcp --json
```

PowerShell 和 `cmd.exe` 里是同一行命令。

确认 `ok` 为 `true`，查看 `warnings`，然后在助手里新开一个对话，试试这句话。

> 看看我当前的电脑窗口。只告诉我这次读到了什么，先别点击或输入。

如果应用只公开了窗口标题，助手就只能确认窗口名称。可读的按钮和输入框取决于应用的辅助功能支持。

`init --json` 会返回 `shim.path`，也就是它写下的启动器。之后的命令都用这个绝对路径调用；`npx -y crossdive@0.1.1 <命令>` 是同一个 CLI。

<details>
<summary>其他助手、共享 Skill 目录和 Claude Desktop</summary>

- Cursor、Qoder 和 Gemini 对应 `cursor`、`qoder` 和 `gemini`。
- 多个助手共用 `~/.agents/skills` 时用 `--target agents`。如需指定其他目录，把 `--target codex` 换成 `--skills-dir "助手实际扫描的绝对路径"`。
- Claude Desktop 通过 MCP 接入：执行 `npx -y crossdive@0.1.1 init --target claude-desktop --json`（不带 `--no-mcp`），然后重启 Claude Desktop。

</details>

<details>
<summary>离线安装（机器连不上 npm）</summary>

npm 是主路径。机器访问不了 registry 时，下载 [`crossdive-0.1.1.zip`](https://github.com/yoligehude14753/crossdive/releases/download/v0.1.1/crossdive-0.1.1.zip)，解压到长期保留的目录，从源码构建：

```bash
unzip crossdive-0.1.1.zip
cd crossdive-0.1.1
npm ci && npm run build
node dist/src/cli.js init --target codex --no-mcp --json
```

这个目录要留着：启动器和 MCP 条目都指向它和这次编译用的 Node，移动目录或换 Node 后要重新执行 `init`。

</details>

## 真机上试过的三件事

| 设备 | 操作 | 实测结果 |
| --- | --- | --- |
| macOS | 打开计算器，用鼠标点出 128 × 36，再读出结果。 | 点击 7 次，读回 `4,608`。 |
| Windows 11 | 在当前输入框填入 `验收 中文🚀 A7`，再检查一遍。 | 测试窗口读回的中文、空格和 Emoji 逐字一致。 |
| Android 11 · K20 Pro | 在后台屏打开设置，向下滚动一次。 | 滚动前后都能读到控件，画面已变化，控件数从 31 变为 30。 |

## 设备与权限

桌面操作使用你的系统鼠标，点击时会短暂显示波纹。Android 后台屏可以单独预览，用完后运行 `crossdive phone bg stop` 释放。

| 平台 | 首次使用 |
| --- | --- |
| macOS 13+ | 安装 Command Line Tools（`xcode-select --install`），按提示为运行助手的应用开启「辅助功能」。需要截图时再授予录屏权限。 |
| Windows 10 / 11 | 在已登录、已解锁的桌面操作普通权限窗口。SSH 会话 0 无法读取交互桌面，遇到 UAC 请在设备上处理。 |
| Linux | X11 需要截图工具和 `xdotool`，只能读取窗口信息。Wayland 支持有限。 |
| Android 11+ | 安装含 `adb` 的 Android Platform Tools，通过 USB 或无线调试连接。部分小米、红米设备还需开启「USB 调试（安全设置）」。[连接指南](docs/connectivity.md) |

<details>
<summary>检查权限、手动读屏或卸载</summary>

`init --json` 返回 `shim.path`，用它代替命令名（PowerShell 里在带引号的路径前加 `&`）。

```bash
SHIM='<shim.path>'
"$SHIM" permissions --check --only accessibility --json
"$SHIM" screen --device desktop --json
"$SHIM" uninstall --dry-run
```

Windows 只有在 `windowsAccess.status` 为 `available` 时才能继续读屏。`readStatus` 为 `readable` 时，以这次返回的窗口和控件为准。`empty` 表示没有读到可用控件，`unavailable` 时请查看返回的原因。

`uninstall --dry-run` 预览卸载范围。默认检查所有已知助手，确认后去掉 `--dry-run` 执行。自定义目录安装时，卸载也传入相同的 `--skills-dir`。

</details>

[命令行参考](CONTRACT-CLI.md) · [Skill 使用说明](skills/crossdive/SKILL.md) · [应用操作手册](skills/crossdive/apps/) · [项目现状与验证记录](docs/ARCHITECTURE_FEATURE_LEDGER.md)

[MIT 许可证](LICENSE) · Android 后台屏的设计借鉴了 Mika 的 Apache-2.0 虚拟显示项目，代码由 CrossDive 独立实现。
