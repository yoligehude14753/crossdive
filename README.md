# CrossDive

Let your AI agent read and operate your computer and Android phone. In the conversation you already use, ask “What’s in my current window?” or “Copy the address from my phone into this spreadsheet.”

![license](https://img.shields.io/badge/license-MIT-blue) ![node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen)

## Install in your current agent

Download `crossdive-0.1.1.zip` from [the v0.1.1 release](https://github.com/yoligehude14753/crossdive/releases/download/v0.1.1/crossdive-0.1.1.zip), extract it to a directory you can keep, then open it in your agent. You’ll need Node.js 20 or later and npm.

**Paste this into your agent**

```text
Install CrossDive from this directory for this agent only. With Node.js 20+, run npm ci and then npm run build, stopping on failure. On Windows use npm.cmd. Run node dist/src/cli.js init --target <host> --no-mcp --json with the current host key (Codex=codex, Claude Code=claude, Cursor=cursor, WorkBuddy AI/WorkBuddy=workbuddy, Qoder=qoder, AGY=agy, Gemini=gemini). For another Skills host, replace --target <host> with --skills-dir and the quoted absolute directory it scans for Skills. Ask if unsure. For Claude Desktop use only --target claude-desktop --json, then call get_screen_state for desktop after restart.
Check ok and warnings. After a successful Skill install, use the quoted absolute shim.path returned by init (prefix with & in PowerShell) to run permissions --check --only accessibility --json. Only if macOS confirms Accessibility is missing, run permissions --open accessibility, tell me which app to enable and recheck after approval. On Windows check windowsAccess.status. Continue only for available (0). For permission-denied (2), ask me to switch to a normal window. For unavailable (1), report the reason and let me unlock Windows or handle UAC if needed. Never elevate. Stop and report probe errors. After a successful check, run screen --device desktop --json once.
Use only this turn’s successful desktop read (CLI JSON stdout or MCP result). Require readStatus=readable and actual window or control details. Report only what was returned, omitting sensitive data. A title or Pane alone verifies only the outer window. If evidence is missing, report the failure. Never infer results from installation, exit code, history, cached data or another tool. Don’t click, type, take screenshots or set up my phone, voice or models.
```

**Or run one command from the source directory** for Codex.

macOS / Linux

```bash
npm ci && npm run build && node dist/src/cli.js init --target codex --no-mcp --json
```

Windows PowerShell 5.1 / PowerShell 7 / cmd

```powershell
cmd.exe /d /c "npm.cmd ci && npm.cmd run build && node dist/src/cli.js init --target codex --no-mcp --json"
```

The command installs files only. Ask the same agent “What’s in my current window?” If the host needs to reload Skills, start a fresh conversation and repeat the request. A successful read verifies only the information returned for that window.

### Host selection and updates

- `--target agy` installs Antigravity (AGY) user Skills in `~/.gemini/config/skills`. `--target gemini` uses `~/.gemini/skills`. Other keys are `claude` (Claude Code), `codex`, `cursor`, `workbuddy`, `qoder` and `agents` (shared `~/.agents/skills`). With no target or custom directory, the installer detects multiple hosts.
- Claude Code and Codex use the profile roots in `CLAUDE_CONFIG_DIR` and `CODEX_HOME` respectively. WorkBuddy checks `WORKBUDDY_CONFIG_DIR` first, then `CODEBUDDY_CONFIG_DIR`. Without an override, `--target workbuddy` writes to both `~/.workbuddy-ai/skills` (WorkBuddy AI) and `~/.workbuddy/skills` (WorkBuddy). Auto-detection uses only existing profile roots.
- When `CROSSDIVE_HOME` is set, the profile directory for an explicit `--target` must be inside that home. If a profile override points outside it, `init` stops before writing. Clear the conflicting variable or choose a directory inside the isolated home.
- For another host, build first and run `node dist/src/cli.js init --skills-dir "<absolute-directory>" --no-mcp --json`. Substitute the actual directory the host scans for Skills. The installer writes `crossdive/SKILL.md` directly inside it. You can also set `CROSSDIVE_SKILLS_DIR`. Both methods exclude `--target`, `--all` and `--mcp`. Pass the same directory to `doctor` or `uninstall`. A directory-specific uninstall leaves the shared launcher and MCP intact.
- Skill hosts get `SKILL.md` and a local CLI launcher by default. `--no-mcp` prevents all MCP writes. To register tools for a supported host, use `--mcp` instead. Claude Desktop supports MCP only. After building, run `node dist/src/cli.js init --target claude-desktop --json`, restart as indicated by `restartHosts`, then call `get_screen_state` with `device` set to `desktop` and require `readStatus=readable`. This path has no `shim.path`.
- The launcher and MCP use absolute paths to Node and the built CLI. Keep the source, dependencies and build in place. Rerun the installation command after moving them or changing Node paths. In the examples below, `crossdive` stands for the `shim.path` returned by `init --json`. Quote paths containing spaces.
- Reinstalling updates recognized older versions and unedited managed Skills. If the installer reports local edits, review them before using `--force` to overwrite them.

## Permissions

The first check uses `permissions --check --only accessibility --json`.

- **Windows** returns an empty `items` list. On Windows, `permissions --check` checks UI Automation access to the foreground window by default. An explicit check of a macOS-only permission reports an unverified result and exits with code `1`. Read `windowsAccess.status` for UI Automation access to the foreground window. For `available` (exit `0`), proceed to the desktop read. For `permission-denied` (`2`), switch to a non-elevated window or complete the step manually. For `unavailable` (`1`), read the diagnostic and unlock Windows, handle UAC or return to the interactive desktop if needed, then retry. The agent must never elevate automatically. In PowerShell, assign the full absolute `shim.path` from this `init --json` result to `$shim` and run `& "$shim" permissions --check --only accessibility --json`.
- **macOS** exits with `0` for granted, `2` for missing and `1` for a failed probe. Enable the app macOS identifies, follow `restartRequired` and recheck.
- **Linux** returns an empty `items` list. Proceed to the desktop read.

| Task | macOS permission | Check |
|---|---|---|
| Read controls, click or type | Accessibility | `crossdive permissions --check --only accessibility --json` |
| Capture a screenshot | Screen Recording | `crossdive permissions --check --only screen-recording --json` |
| Record audio separately | Microphone | `crossdive permissions --check --only microphone --json` |
| Use native macOS speech recognition | Speech Recognition | `crossdive permissions --check --only speech --json` |

On macOS, use `crossdive permissions --open <id>` only for a confirmed missing permission required by the task. The host’s own voice input needs no separate CrossDive recording. `crossdive permissions` lists all four states. Reserve `crossdive doctor --json` for troubleshooting.

## Demo

![CrossDive desktop demo — status pill, labelled ripples, a diagram drawn by clicks](assets/demo.gif)

The first screen is one real CLI run: the status pill slides out, then a run of labelled clicks draws on a live canvas. Every click flashes a 0.4 s ripple carrying its label, and none of it takes focus. `phone bg start` opens a second display on the phone over `adb` with nothing installed, the browser preview streams it live, `bg handoff` requests a move back to the main display, `bg stop` releases it.

The recording is regenerated from the repo checkout with `./scripts/record-desktop-demo.sh` and `./scripts/record-phone-demo.sh`; `scripts/` is not shipped in the npm package, so ignore those two commands unless you cloned the repo.

## Reach and connectivity

Nothing here requires the phone and the computer to stay on one LAN, and nothing requires a permanent connection.

Full playbook — four tiers (same Wi-Fi / USB / mesh / SSH hop) with preconditions, the exact commands, the output that counts as success and the three usual failures per tier: [docs/connectivity.md](docs/connectivity.md). Debug any of them with `crossdive phone net`.

| Mode | When | What you run |
|---|---|---|
| **Local, same machine** (default) | Desktop only | nothing — the desktop driver is a local process, zero network |
| **Same Wi-Fi, wireless debugging** | The everyday phone case, least setup | `crossdive phone pair <ip:port> <code>` once, then `crossdive phone connect <ip:port>` |
| **USB** | No network at all (locked-down Wi-Fi, airplane mode, hotel) | plug in and enable USB debugging — `adb` talks over the cable, no `phone connect` needed; `crossdive devices` shows it, `--device android:<serial>` targets it explicitly |
| **Across networks** | Phone on cellular, computer somewhere else | put both on a private mesh (Tailscale / ZeroTier), then `crossdive phone connect <100.x.y.z:5555>`; or SSH-tunnel the phone's `adb` port to your box and connect to `127.0.0.1:<tunnel-port>` |

Phone apps may keep running while the computer is disconnected. The agent needs a working link to read the screen or issue commands. After reconnecting, run `crossdive phone bg status` and read the target display again before continuing.

For a local preview, open the exact `previewUrl` returned by `crossdive phone bg start --json` for this session and display in a local browser. It may contain a token. Never construct, reuse, log or share the URL in chat. If it is missing, report that no preview was returned.

## App playbooks

Knowing how to read a tree is not the same as knowing how WeChat is laid out. `crossdive apps` lists the bundled playbooks, `crossdive apps <id>` prints one:

```bash
crossdive apps               # id · name · platform · tree: node|shot
crossdive apps wechat        # entry points, the fixed bottom bar, the "ask before you send" boundaries
```

Eight ship in the box:

| id | Platform · tree | Entry points it documents |
|---|---|---|
| `wechat` | Android · shot | the four tabs (微信 / 通讯录 / 发现 / 我); tapping a chat row, pressing 发送, and opening 我 → 服务 are ask-first |
| `feishu` | Android · shot | Messenger / Calendar / 云文档 / Contacts; opening a doc and sending are ask-first |
| `chrome` | both · node | omnibox via `ctrl+l`, `ctrl+1…9` for tabs, the ⋮ menu; navigating and submitting are ask-first |
| `android-settings` | Android · node | top-level list, Developer options, Reset options (page only — never the reset itself) |
| `macos-system-settings` | desktop · node | the sidebar, Privacy & Security, and the four panes in **Permissions** above |
| `calculator` | both · node | keypad, `AC` / `C`, `=` — the fastest smoke test on any device |
| `notes` | desktop · node | Folders / Notes sidebar, New Note, search; sharing a note is ask-first |
| `files` | both · node | hamburger menu, search, sort; moving or renaming a file is ask-first |

Each playbook says `tree: node` (click by `--id`, stable) or `tree: shot` (virtual display without an accessibility tree: read the preview and click normalized `--x/--y`, with the intent in `--label`), plus which actions count as *outward* and must be confirmed first.

**An app with no playbook is not a dead end.** Use the generic loop: `screen` → pick the element whose role and label match the intent → `click --id` / `type` → **re-read** → decide. Two no-ops in a row means your ids are stale or the tree is empty — re-read and fall back to `--image` plus coordinates. Playbooks are shortcuts, not prerequisites.

## Why

Skydive-style agents stop at the desktop, and most of them take the machine hostage while they work: a floating window that grabs focus, a cursor that fights yours, a status pill parked on the thing you are reading.

Two gaps stayed open:

1. **The phone is where half the work is.** The app with no desktop build, the 2FA prompt, the price that only exists in the mobile app. Desktop-only agents hand you a screenshot and a shrug.
2. **"Local" usually means "one part is local".** Local speech, local clicker, cloud planner — the screen still leaves the machine.

CrossDive closes both: Android is a first-class target, the overlay is click-through by construction, and the entire loop can run against a model on your own hardware.

## What it does

```
        your agent (Codex · Claude Code · Cursor · WorkBuddy · Qoder · Antigravity)
                             │  MCP over stdio  /  shell
                    ┌────────▼──────────┐
                    │     crossdive     │  one coordinate space, [0,1000]
                    │  tree → click →   │  click-through overlay, never focused
                    │      re-read      │
                    └───┬───────────┬───┘
       desktop helper   │           │   adb (USB or Wi-Fi, no APK to install)
              ┌─────────▼───┐   ┌───▼─────────────────────────────┐
              │ macOS       │   │ Android · background display    │
              │ Windows     │   │ second display, main screen     │
              │ Linux/X11   │   │ stays free · 127.0.0.1:27190    │
              └─────────────┘   └──────────────┬──────────────────┘
                                               │
                              browser preview (live) + one-command handoff
```

### Desktop — macOS, Windows, Linux

A native helper per OS (Accessibility / UI Automation / X11) answers with a numbered element tree:

```
$ crossdive screen
desktop · System Settings · 1440x900
[1] AXWindow "System Settings" @(500,60)
[7] AXButton "Appearance" @(180,300)

$ crossdive click --id 7 --label "open Appearance" --hold 0.4
✓ click · desktop · Clicking "open Appearance" → (259,270)
```

Click by **id**, not by guessed pixels — ids survive layout drift; `--x/--y` stay as the fallback. Every click flashes a 0.4 s ripple carrying your `--label`, so a human watching always knows what just happened; `--hold <seconds>` keeps that ripple up longer, `--hold 0` skips the wait entirely. The overlay is click-through: it never takes focus, never blocks the app underneath.

### Android — a second display, not your screen

`crossdive phone bg start` creates a background virtual display over `adb`. Check the returned `displayId` before acting. For a sensitive step, pause and use `crossdive phone bg handoff` to request a move to the main screen. Check the result before reporting a handoff. Use `crossdive phone bg stop` to release the display.

### One output shape, all devices

Coordinates are integer `[0,1000]` on both axes everywhere, and the default output is compact text the model reads cheaply (`--json` when a host wants structure). Same mental model on a 1440×900 desktop and a 1080×2400 phone.

| Desktop | Android | Overlay, apps & agent |
|---|---|---|
| `crossdive doctor` | `crossdive phone pair <ip:port> <code>` | `crossdive overlay status` |
| `crossdive permissions` | `crossdive phone connect <ip:port>` | `crossdive overlay flash --x 500 --y 500 --label "test"` |
| `crossdive devices` | `crossdive phone bg start` | `crossdive apps` / `crossdive apps wechat` |
| `crossdive screen --image <path>` | `crossdive phone bg handoff` | `crossdive mcp` |
| `crossdive click --id <n> --label "…"` | `crossdive phone app <package>` | `crossdive run "<goal>" --max-steps 25` |
| `crossdive type "<text>" --enter` | `crossdive phone swipe <x1> <y1> <x2> <y2>` | `crossdive demo` / `crossdive voice` |
| `crossdive key "ctrl+l"` / `crossdive scroll down --amount 3` | `crossdive phone back` / `crossdive phone home` | `crossdive init` / `crossdive uninstall` |

## Compare

| | **CrossDive** | Skydive (OpenAI) | Freefall | Opensky | localdive |
|---|---|---|---|---|---|
| **Cross-device reach** | macOS · Windows · Linux · **Android** | macOS only | macOS 14+ | macOS · Windows · Linux | macOS · Windows · Linux |
| **Click-through overlay, no focus steal** | **yes** — native status bar + 0.4 s labelled ripple over the target app | partial — annotations inside the ChatGPT window | — (not documented) | — (not documented) | — (not documented) |
| **Android background virtual display** | **yes** — second display, browser preview, one-command handoff | no | no | no | no |
| **Fully local, zero cost** | **yes** — CLI + overlay + Strata loop; no account, no API key, cloud optional | no — paid chat plan, cloud model | partial — local models optional | partial — offline Ollama mode | yes |
| **Install** | Source, Node.js 20+ and npm | ChatGPT desktop app + plan | macOS app download | signed installers | pip / npm |
| **License** | MIT | proprietary | MIT | MIT | Apache-2.0 |

`partial` = partly true / model-dependent. `—` = not documented in that project's own README; it does not mean "impossible". Snapshot of public READMEs on 2026-12-17 — re-check before quoting them anywhere.

## Local models (Strata)

Start Strata in one line — no TUI, GPU vision, 128k context, everything confirmed up front:

```bash
strata launch --family qwen4 --model compact --vision gpu --context 128k --yes --no-tui
```

Two checkpoints cover the whole range:

- **`Qwen4-35B-A3B compact`** — the default. Fits 12 GB of VRAM, or 16 GB of unified memory on a Mac. Sparse MoE, so it still reads the numbered tree, picks the right element and finishes multi-step desktop ↔ Android goals without retrying its way there.
- **`Qwen3.8-Flash-Next`** — the fast flagship: ~125B total parameters with ~6B active. Runs on 12 GB of VRAM plus 32 GB of RAM and answers in well under a second; take it when the goal is long and the machine has the room.

Dense 14B/32B checkpoints still work, they are just worse value per gigabyte at this task.

### What is already running? `crossdive models`

```bash
crossdive models
# endpoint                  | model                            | ctx   | vision
# http://127.0.0.1:11434/v1 | qwen3-vl:4b-instruct             | 32k   | yes
# http://127.0.0.1:8080/v1  | Qwen4-35B-A3B-compact            | 128k  | yes
# 硬件：24 GB · Apple M4 · metal · 建议 13B   ← hardwareProfile()
```

It probes **LM Studio (`1234`) · Ollama (`11434`) · llama.cpp (`8080`) · vLLM (`8000`) · a personal tunnel (`18099`)** in parallel (800 ms each, silent when absent), reads each model's **real context length and vision capability** — `architecture.input_modalities`, then Ollama's `/api/show` capabilities, then name hints — and picks one: `--vision` filters to models that can actually see, `--prefer largest|fastest` decides the rest. `crossdive run` uses the same pick, so you do not have to know the model name. Nothing is invented: a model with no reported context shows `?`, not a guess.

Strata serves an OpenAI-compatible endpoint on **`http://127.0.0.1:8080/v1`**, and that is what `crossdive run` talks to. Ollama is the other everyday option and keeps its own port, `11434`:

```bash
crossdive run "open Settings, turn on dark mode, screenshot the result" \
  --base-url http://127.0.0.1:8080/v1 --max-steps 20
```

Any OpenAI-compatible endpoint works the same way — llama.cpp, LM Studio, vLLM, or a personal tunnel such as `http://127.0.0.1:18099/v1` in front of a remote box. With no `--base-url` it runs `crossdive models` discovery and picks the best local model that fits the job (vision-aware), and the result prints which `baseUrl` and model it actually used.

| Model | Memory, order of magnitude | What it handles |
|---|---|---|
| **`Qwen4-35B-A3B compact`** (MoE, ~3B active) | ~12 GB | **default** — read tree, click, type, multi-step goals |
| **`Qwen3.8-Flash-Next`** (~125B total / ~6B active) | 12 GB VRAM + 32 GB RAM | fastest flagship — long goals, fastest first action |
| dense 14B | ~16 GB | multi-step forms, desktop ↔ Android handoff |
| dense 32B | ~24 GB | long goals, fewer retries, better element picking |

Sizes are **empirical** orders of magnitude for 4-bit-class weights: quantisation, context length and runtime all move the real number by several GB. VRAM figures assume the model fits alongside your desktop; on unified-memory Macs treat them as RAM.

The loop is built for local models specifically: it keeps every text action in context (cheap, KV-cache friendly) but only the **two most recent screenshots**, older frames collapse to `[screenshot omitted to preserve KV cache]`. It reads the element tree first and only attaches an image when the tree is empty or the model asks. Loop guards stop it: `Esc` twice kills the run instantly, three identical actions in a row abort, and `--max-steps` caps the whole thing.

## Voice (zero-model ASR)

`crossdive voice` records one utterance (16 kHz, 16-bit, mono WAV), transcribes it and prints the text; with `--run` it hands that text to the same loop that drives the screen. No model is bundled and nothing is downloaded — it reuses an ASR surface you already have, first match wins:

1. **Whatever you point it at.** `--asr-url` or `CROSSDIVE_ASR_URL`: any OpenAI-compatible `POST /v1/audio/transcriptions` — Qwen3-ASR, `whisper-server`, Groq, OpenAI itself. The token is read from `--asr-key-file <path>` (or `CROSSDIVE_ASR_KEY`) and never printed or logged.
2. **A box already listening.** `:8178`, `:8000` and `:8080` are probed for `/v1/audio/transcriptions`, so a transcription server you started last week is picked up with no flags at all.
3. **A local CLI.** `mlx_whisper` first, then `whisper-cli` / `whisper-cpp`.
4. **macOS system speech.** `SFSpeechRecognizer`, fully on-device when the language pack allows it, partials streamed straight onto the overlay. This one needs **Microphone + Speech Recognition** (see Permissions above) — grant both before the first recording.

```bash
crossdive voice                  # transcribe and print — read it before it acts
crossdive voice --run            # same take, then execute the transcript as the goal
crossdive voice --lang zh-CN --max-sec 20 --silence-ms 1500
```

Only 16 kHz mono WAV leaves the machine, and a silent take short-circuits to an empty transcript instead of a failed request. `Esc` twice stops the recording, same as everywhere else. `doctor` shows which source it found, as an optional check that never fails the report.

## Safety

- **`Esc` twice, always.** Physical emergency stop — the running loop and the overlay die immediately. Say it out loud at the start of any desktop session.
- **`SKILL.md` is the contract.** The limits are plain language in a file you can read and edit: stop and ask before real payments, before sending anything outward, before deleting data or changing account settings.
- **Keep sensitive steps private.** Pause at payment or password screens and check the result of `crossdive phone bg handoff`. If it fails, stop and report the failure.

## Requirements

- **Node.js 20+ and npm** for source installation.
- **Desktop** supports macOS 13+ (Command Line Tools and task-specific permissions), Windows 10/11 (UI Automation) and Linux with X11 (partial Wayland support).
- **Android:** 11+; validated on Android 15 (API 35). `adb` from platform-tools. Wireless debugging over the same Wi-Fi is the easiest path; USB works with no network, and Tailscale/ZeroTier or an SSH tunnel covers every other topology.
- **Local models (optional):** any OpenAI-compatible endpoint; ~12 GB VRAM for the default `Qwen4-35B-A3B compact` (16 GB unified memory on a Mac).
- **Network access** is typically needed for `npm ci` to fetch dependencies. Local desktop drivers work offline. Remote phones and model endpoints must be reachable.

## Troubleshooting

- **Command not found**. Use the absolute `shim.path` from this installation’s `init --json`. On Windows keep the full `.cmd` filename and prefix the quoted path with `&` in PowerShell.
- **No MCP tools after installation**. Skill hosts call the launcher directly. If you requested MCP, inspect `mcpRows` and reopen any host listed in `restartHosts`.
- **You want it gone** → `crossdive uninstall --dry-run`, then `crossdive uninstall`. It removes only crossdive's own keys and files.
- **The macOS helper does not build** → you only need the Command Line Tools: `xcode-select --install`. The helper is Objective-C compiled by the system `clang` on first run and cached — no Xcode app, no Swift toolchain, nothing to configure.
- **No content on the first read**. For `readStatus` of `empty`, bring a normal app to the foreground and retry. For `permission-denied`, check the relevant permission. For `unavailable`, inspect the driver error. Require `readable` and actual window or control details from this read. A missing status or exit code `0` alone is inconclusive.
- **`--image` writes no file**. On macOS check `screen-recording` first. If granted, inspect the capture error and output path.
- **macOS speech recognition denied**. If the `speech` check confirms a missing grant, run `crossdive permissions --open speech`.
- **`adb: no devices`** → `crossdive devices`, then re-pair: the port in the pairing dialog is **not** the connect port. Behind Tailscale use the mesh IP, not the LAN IP.
- **Phone task stalled after sleep**. If the link dropped, reconnect with `crossdive phone connect <ip:port>`. Check `crossdive phone bg status` and read the display again to see what changed.
- **`/tree` returns `supported:false` on the Android background display** → expected: a virtual display rarely exposes an accessibility tree, so CrossDive automatically switches to the screenshot vision path. Click normalized coordinates you read off the live preview.
- **Click reports ok but nothing changed** → ids were stale; re-read `crossdive screen` before retrying, and after two no-ops switch to `--image` + coordinates.
- **`crossdive run` sees no model** → it only speaks OpenAI-compatible endpoints; pass `--base-url http://127.0.0.1:8080/v1` (Strata) or `http://127.0.0.1:11434/v1` (Ollama). The result line prints the endpoint it actually used.
- **You do not know how an app is laid out** → `crossdive apps` for the eight bundled playbooks; with no playbook, use the generic `screen → click → re-read` loop.

## License

MIT — see [LICENSE](LICENSE).

The Android background-display approach in this project (second display + live browser preview + handoff) follows an idea from Mika's Apache-2.0 virtual-display work; the credit is hers, the implementation here is original. Thanks also to the Skydive-alternative crowd — Freefall, Opensky and localdive — for proving in public what a desktop agent should feel like.
