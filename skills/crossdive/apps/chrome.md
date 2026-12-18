---
id: chrome
name: Chrome
platform: both
package: com.android.chrome
tree: node
opens: ["navigate to a URL", "submit a form", "press Send / Post / Buy"]
dock: ["omnibox (ctrl+l)", "tab strip (ctrl+1…9)", "⋮ menu"]
---
## What it is
Chrome on Android or on the desktop — the one app where the keyboard beats clicking: the omnibox,
tabs and find-in-page all have shortcuts. 关键词: 浏览器 · 地址栏 · 标签页 · 网页

## Safe loop
1. `crossdive screen` (add `--device android` for the phone) → 2. prefer `crossdive key "ctrl+l"` +
   `crossdive type "<url>" --enter` over hunting for the address bar → 3. re-read after load →
4. click DOM-ish elements by `--id` when the tree has them, screenshots only as fallback.

## Steps
- Open a URL from anywhere: `crossdive key "ctrl+l"` → `crossdive type "https://example.com" --enter` →
  `crossdive screen` and confirm the page title line changed before reading the body.
- Read the page text: `crossdive screen` returns roles and labels; on a long page
  `crossdive scroll down --amount 5`, then re-read. For a specific phrase: `crossdive key "ctrl+f"` →
  `crossdive type "invoice" --enter` → re-read and report the match counter from the find bar.
- Switch tabs instead of clicking the tab strip: `crossdive key "ctrl+2"` (desktop). On Android tap the
  tab counter at the top right (`crossdive click --device android --x 880 --y 90 --label "tab counter"`),
  then re-read the tab list before choosing one.
- Fill a non-sensitive field: `crossdive click --id <n> --label "focus email field"` →
  `crossdive type "someone@example.com" --device android`.
- Back out of a page: `crossdive key "alt+left"` (desktop) / `crossdive phone back` (Android).

## Never without asking
- Submitting any form that reaches a server: login, signup, checkout, comment, contact form, upload.
- Pressing Send / Post / Buy / Confirm / Delete.
- Downloading a file, or granting a site a permission prompt (camera, mic, notifications, location).
- Typing a password. If the page asks for one, stop and hand it back.

## Failure branches
- Chromium exposes a thin tree by default; empty tree on desktop → `crossdive screen --image /tmp/cd-chrome.jpg`
  and click normalized coordinates, or just use `ctrl+l` + `type` and skip the pixels.
- On the Android virtual display the webview often has no tree at all → screenshot path only.
- A cookie/consent banner swallows the first click → click the "Accept/Reject" row once, re-read, then
  continue with the original target.
- Page still loading (spinner) → re-read once more; if two reads are identical and blank, the network is
  the problem, not the click.
