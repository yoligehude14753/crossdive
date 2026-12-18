---
id: macos-system-settings
name: macOS System Settings
platform: desktop
tree: node
opens: ["click a sidebar row", "open Privacy & Security", "open the ⋮ menu of a pane"]
dock: ["sidebar: Wi-Fi / Appearance / Accessibility", "search field", "back chevron ‹"]
---
## What it is
macOS 系统设置 — where every TCC grant from the main Skill §2 is actually made. It has a good
accessibility tree: click by `--id`, and confirm each pane change by re-reading the title line.
关键词: 系统设置 · 隐私与安全性 · 辅助功能 · 屏幕录制

## Safe loop
1. `crossdive screen` → 2. click `--id` of the sidebar row → 3. `crossdive screen` again and confirm the
   pane header changed → 4. only then look for the toggle.

## Steps
- Jump straight to a privacy pane without clicking: prefer the deep link from the Skill —
  `crossdive permissions --open screen-recording`, or on the shell side
  `open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"`.
  Verify with `crossdive screen` that the pane title is `Screen Recording`.
- Enable an app for a permission: `crossdive screen` → find the row whose label is the shell app
  (Terminal / iTerm / the host) → `crossdive click --id <n> --label "toggle Terminal on"` →
  re-read and confirm the switch now reads on/`允许`.
- Add an app that is not listed yet: click `+`/`添加` → a file picker opens → `crossdive key "shift+cmd+g"`
  → `crossdive type "/Applications/Utilities/Terminal.app" --enter` → confirm.
- Find a pane by name: `crossdive key "cmd+f"` is not bound here — click the search field at the top of
  the sidebar, `crossdive type "Microphone"`, then click the first result.
- Check the version a pane belongs to: after a macOS upgrade, pane names change (`Privacy` tab merging);
  trust the search field over memory.

## Never without asking
- Turning a permission **off** for any app, or `Reset` / `Reset All` in a privacy pane.
- `Erase All Content and Settings`, Software Update install, startup disk, FileVault, or user accounts.
- Changing Network/DNS/proxy or Security (Gatekeeper, firewall) settings.

## Failure branches
- Row label is the helper, not the shell (`CrossDive` appears instead of `Terminal`) → grant what the
  dialog names, then re-run `crossdive doctor --json`; the check reports which subject is trusted.
- Toggle turns on but the check stays red → the grant applies on relaunch; quit and reopen the host app
  (⌘Q), then re-run the same doctor command.
- Old macOS (System Preferences, not Settings) → same panes under `Security & Privacy`; icons differ, the
  `Privacy_` deep links still work.
- Row missing because the app was never launched with that capability → trigger it once
  (`crossdive screen --image /tmp/cd-first.jpg`), then reopen the pane.
