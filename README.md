# <img src="site/mark.svg" width="36" height="36" alt=""> CrossDive

[![npm version](https://img.shields.io/npm/v/crossdive)](https://www.npmjs.com/package/crossdive) [![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE) [![node: >=20](https://img.shields.io/badge/node-%E2%89%A520-brightgreen)](https://nodejs.org/en/about/previous-releases)

**English** · [简体中文](README.zh-CN.md) · [Website](https://crossdive.yoliyoli.uk/?lang=en) · [Quick start](#quick-start) · [Offline ZIP v0.1.1](https://github.com/yoligehude14753/crossdive/releases/download/v0.1.1/crossdive-0.1.1.zip)

CrossDive lets your AI assistant read the screen, click buttons, type, and check the result on your computer or Android phone.

> “Trim the first two seconds and add a one-second fade-in.”

[![Simulated Mac video edit showing the trim and fade-in on the timeline. Click to open the demo player.](assets/trim-en.webp)](https://crossdive.yoliyoli.uk/?lang=en&scene=mac-video)

[Watch the editing demo](https://crossdive.yoliyoli.uk/?lang=en&scene=mac-video) · [Download MP4 with audio](https://raw.githubusercontent.com/yoligehude14753/crossdive/main/site/media/mac-video.mp4)

**More demos** · [Switch YouTube videos](https://crossdive.yoliyoli.uk/?lang=en&scene=youtube) · [Preview a CAD print](https://crossdive.yoliyoli.uk/?lang=en&scene=win-cad) · [Find a flight](https://crossdive.yoliyoli.uk/?lang=en&scene=travel) · [Draft a reply](https://crossdive.yoliyoli.uk/?lang=en&scene=mail)

This demo uses a simulated interface. The Chinese train demo uses footage from the 12306 app on a real phone. We haven’t verified that an agent can complete these workflows end to end.

## Quick start

Install **Node.js 20+**. The package is published on npm as [`crossdive`](https://www.npmjs.com/package/crossdive); `npm view crossdive version` prints `0.1.1`. Nothing is cloned — `npx` fetches the package and the launcher records where it landed.
The commands below install the skill for **Codex**. For Claude Code, Antigravity, or WorkBuddy, replace `codex` with `claude`, `agy`, or `workbuddy`, respectively.

**macOS / Linux / Windows**
```bash
npx -y crossdive@0.1.1 init --target codex --no-mcp --json
```

The same line runs in PowerShell and in `cmd.exe`.

Once `ok` is `true`, review any `warnings`, open a new chat in your assistant, and try this prompt.
> What’s in my current desktop window? Only report what you can read right now. Don’t click or type anything.

`init --json` returns `shim.path`, the launcher it wrote. Call that absolute path for later commands; `npx -y crossdive@0.1.1 <command>` is the same CLI.

<details><summary>Other agents, shared skills, and Claude Desktop</summary>

- Use `cursor`, `qoder`, or `gemini` for Cursor, Qoder, or Gemini.
- Use `--target agents` for the shared `~/.agents/skills` directory. For a custom location, replace `--target codex` with `--skills-dir "/absolute/path/to/skills"` using the directory your agent scans.
- Claude Desktop uses MCP: `npx -y crossdive@0.1.1 init --target claude-desktop --json` (no `--no-mcp`), then restart Claude Desktop.
</details>

<details><summary>Offline install (no registry access)</summary>

npm is the main path. When the machine cannot reach the registry, download [`crossdive-0.1.1.zip`](https://github.com/yoligehude14753/crossdive/releases/download/v0.1.1/crossdive-0.1.1.zip), unpack it into a directory you keep, and build from source:

```bash
unzip crossdive-0.1.1.zip
cd crossdive-0.1.1
npm ci && npm run build
node dist/src/cli.js init --target codex --no-mcp --json
```

Keep that directory: the launcher and the MCP entry point into it and into the Node you built with, so moving the directory or switching Node means running `init` again.
</details>

## What we tested on real devices

| Device | Task | Observed result |
| --- | --- | --- |
| macOS | Click the buttons for 128 × 36 in Calculator and read the result. | After seven clicks, the display read `4,608`. |
| Windows 11 | Type `验收 中文🚀 A7` into the focused field and check it. | The test form returned an exact match, including spaces, Chinese characters, and the emoji. |
| Android 11 · K20 Pro | Open Settings on the background display and scroll down once. | Both screen reads succeeded. The frame changed and the control count went from 31 to 30. |

## Devices and permissions

Desktop clicks use your system pointer. A brief ripple marks each click. On Android, the agent can operate an app on a separate virtual display. You can preview it in your browser and release it with `crossdive phone bg stop`.

| Platform | First use |
| --- | --- |
| macOS 13+ | Install Command Line Tools (`xcode-select --install`). Grant Accessibility to the app running the agent when prompted. Screenshots require Screen Recording permission. |
| Windows 10 / 11 | Use an unlocked interactive desktop and a non-elevated window. SSH session 0 cannot read the interactive desktop. Handle UAC prompts on the device. |
| Linux | X11 requires a screenshot tool and `xdotool`. Screen reads provide window information only. Wayland support is limited. |
| Android 11+ | Install Android Platform Tools for `adb`, then connect over USB or wireless debugging. Some Xiaomi and Redmi devices also require **USB debugging (Security settings)**. [Connection guide](docs/connectivity.md) |

<details><summary>Check permissions, read the desktop, or uninstall</summary>

`init --json` returns `shim.path`; use it in place of the command name (prefix `&` before the quoted path in PowerShell).

```bash
SHIM='<shim.path>'
"$SHIM" permissions --check --only accessibility --json
"$SHIM" screen --device desktop --json
"$SHIM" uninstall --dry-run
```

On Windows, proceed only if `windowsAccess.status` is `available`. If `readStatus` is `readable`, use only the details returned by that call; a title alone confirms only the window name. For `unavailable`, check the reported reason.

`uninstall --dry-run` previews removals across all known agents. Review the list before omitting `--dry-run`. For a custom installation, pass the same `--skills-dir` when uninstalling.
</details>

[CLI reference](CONTRACT-CLI.md) · [Agent skill](skills/crossdive/SKILL.md) · [App guides](skills/crossdive/apps/) · [Project status and test results (Chinese)](docs/ARCHITECTURE_FEATURE_LEDGER.md)

[MIT license](LICENSE) · The Android background display draws on Mika’s Apache-2.0 virtual display work. CrossDive implements it independently.
