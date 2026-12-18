---
id: wechat
name: WeChat
platform: android
package: com.tencent.mm
tree: shot
opens: ["tap a chat row", "press 发送 Send", "open 我 → 服务 (Services)"]
dock: ["Chats 微信", "Contacts 通讯录", "Discover 发现", "Me 我"]
---
## What it is
WeChat（微信）— Chinese messaging app; the Android build exposes almost no accessibility
tree, so read pixels from the file left by `crossdive screen --device android --image`. 关键词: 微信 · 会话 · 通讯录 · 底栏

## Safe loop
1. `crossdive phone app com.tencent.mm` → 2. `crossdive screen --device android --image /tmp/cd-wechat.jpg`
   → 3. `Read /tmp/cd-wechat.jpg`, pick a point, click with `--x/--y` (normalized 0–1000) and name the
   intent in `--label` → 4. re-read the same way after every tap.

## Steps
- Open a conversation and only read it:
  `crossdive phone app com.tencent.mm` · `crossdive screen --device android --image /tmp/cd-wx1.jpg` ·
  `Read /tmp/cd-wx1.jpg` · `crossdive click --device android --x 300 --y 380 --label "open first chat row"` ·
  `crossdive screen --device android --image /tmp/cd-wx2.jpg` · `Read /tmp/cd-wx2.jpg` and report the
  visible messages. Reading only — never type into the input box without an explicit ask.
- Search for a contact: tap the magnifier at the top right (`--y 80`, `--x 930`) →
  `crossdive type "Alex" --device android --enter` → re-read and confirm the result list changed.
- Scroll a long conversation: `crossdive scroll up --device android --amount 3` (older messages are
  above); if nothing moves, tap once inside the thread first, then scroll.
- Switch tab with the fixed bottom bar (no scrolling needed): four tabs at `y ≈ 965`, x at roughly
  `120` (Chats) / `370` (Contacts) / `620` (Discover) / `870` (Me) on a 1080-wide screen.
  `crossdive click --device android --x 620 --y 965 --label "tab Discover"`.
- Leave the thread without sending: `crossdive phone back`.

## Never without asking
- Sending any message (text, voice, image) — including "just a test".
- 转账 / 付款 / 红包 / 收付款码, or any page showing an amount and a confirm button.
- Deleting a chat, clearing history, 退出登录, 加好友, changing 隐私 settings.
- Tapping a link that leaves WeChat into a browser.

## Failure branches
- Tree unsupported (`使用截图坐标`) is normal on the virtual display — always pass `--image` here, never
  try `--id` on a shot-only screen. Package/tree facts differ on the tablet build: if the layout looks
  two-pane (list left, chat right), tap the list column only and re-read.
- Login screen, 验证码, or a "new device" verification page → stop, `crossdive phone bg handoff`, and let
  the user log in by hand.
- Keyboard covers the send button after `type` → `crossdive key "esc" --device android` or
  `crossdive phone back`, then re-read.
- A red badge/notification bubble sits where you want to tap → tap 3 px-equivalents lower (y +3) rather
  than hunting for the label.
