---
id: feishu
name: Feishu / Lark
platform: android
package: com.ss.android.lark
tree: shot
opens: ["tap a chat row", "open a doc from 云文档", "press 发送 Send"]
dock: ["Messenger 消息", "Calendar 日历", "Docs 云文档", "Contacts 通讯录"]
---
## What it is
Feishu / 飞书 — work chat + docs + calendar; the Android client renders with a sparse tree, so treat it
as shot-only. 关键词: 飞书 · 消息 · 云文档 · 日历

## Safe loop
1. `crossdive phone app com.ss.android.lark` → 2. `crossdive screen --device android --image /tmp/cd-lark.jpg`
   → 3. `Read` it, click by normalized `--x/--y` with a `--label` → 4. re-read after every tap.
Never assume a doc is read-only: opening a doc is safe, editing it is not.

## Steps
- Read the latest messages in a chat: open the app → `crossdive screen --device android --image /tmp/cd-lark1.jpg`
  → `Read` → `crossdive click --device android --x 300 --y 260 --label "open first chat"` → re-read.
- Find a person: tap the search field at the top (`--y 85`, `--x 450`) →
  `crossdive type "Li Wei" --device android` → re-read the result list before tapping anything.
- Reach 云文档 without wandering: bottom bar tab three at `y ≈ 963`, `x ≈ 625` →
  `crossdive click --device android --x 625 --y 963 --label "tab Docs"`; docs are listed top-down, no scroll needed.
- Read a doc's title only (cheap verification): tap the doc row, re-read, and report the header line;
  do not scroll into the body unless asked.
- Leave a chat: `crossdive phone back`.

## Never without asking
- Sending a message, reply, reaction, or @-mention.
- Editing a doc, adding a comment, or changing sharing/permission settings.
- Accepting or declining a calendar invite, or creating a meeting.
- Any 审批 (approval) button — those submit real workflow decisions.

## Failure branches
- Shot-only tree: `--image` every read; if the screenshot is stale (same pixels twice after a tap that
  clearly worked), `crossdive screen --device android` again — the frame is cached per call.
- A doc opens in an embedded webview → the tree may come back empty; stay on screenshots and hand the
  edit to the user rather than typing into a rich editor.
- Login/SSO page or 扫码登录 → `crossdive phone bg handoff`.
- Tablet/two-pane layout (chats left, thread right): click only inside the pane you already read.
