---
id: android-settings
name: Android Settings
platform: android
package: com.android.settings
tree: node
opens: ["open Developer options", "open Reset options (page only, no reset)"]
dock: ["Search 搜索", "Back 返回", "top-level list"]
---
## What it is
Android 设置 — the reliable place to fix everything §3 of the main Skill needs: wireless debugging,
USB debugging, Wi-Fi, and app info. It exposes a real accessibility tree, so click by `--id`.
关键词: 设置 · 开发者选项 · 无线调试 · Wi-Fi

## Safe loop
1. `crossdive phone app com.android.settings` → 2. `crossdive screen --device android` → 3. click the
   `--id` of the row you want → 4. re-read and confirm the new title line before the next tap.

## Steps
- Turn on wireless debugging: search is faster than browsing —
  `crossdive screen --device android` → tap the "Search" row → `crossdive type "wireless debugging" --device android`
  → click the first result → confirm the toggle row now says `On`.
- Reach Developer options when search fails: scroll to the bottom of the root list
  (`crossdive scroll down --device android --amount 8`), then click `Developer options`.
- Read the pairing port without touching the phone: open `Wireless debugging` → click
  `Pair device with pairing code` → `crossdive screen --device android` and read the `IP:port` and the
  6-digit code out of the dialog to the user.
- Check a permission for one app: root list → `Apps` → click the package row →
  `crossdive screen --device android` → `Permissions`.
- Confirm a state change instead of trusting the tap: re-read and quote the row's summary line, e.g.
  `Connected to <ssid>`. Android silently reverts wireless debugging when Wi-Fi is off.

## Never without asking
- `Reset options` → `Erase all data (factory reset)` — never, at any step.
- Clearing app data / storage, uninstalling, or disabling a system app.
- Revoking another app's permissions, or changing accounts/backup.
- Turning off Wi-Fi or mobile data on a phone the user may be using.

## Failure branches
- Toggle flipped back off immediately → the phone is not on Wi-Fi or the network disallows it; report
  that instead of tapping again (a re-tap loop just re-raises the system dialog).
- Row missing from the root list → it is one level deeper; use search rather than scrolling blindly.
- A system dialog appears (`Allow`, `Cancel`) → `crossdive screen --device android --image /tmp/cd-dlg.jpg`,
  read it, and only tap `Allow` after telling the user what it grants.
- Vendor skins (MIUI/ColorOS/HyperOS) rename rows: `无线调试` may sit under `更多设置`; search by keyword.
