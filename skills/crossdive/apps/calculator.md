---
id: calculator
name: Calculator
platform: both
package: com.google.android.calculator
tree: node
opens: []
dock: ["数字键盘 keypad", "AC / C", "= equals"]
---
## What it is
Calculator（计算器）— the lowest-risk app to prove the loop works end to end: one screen, no accounts,
nothing to send anywhere. 关键词: 计算器 · 键位 · 验证点击

## Safe loop
1. `crossdive screen` (add `--device android` on the phone) → 2. click digit keys by `--id` → 3. re-read
   the result line instead of assuming the arithmetic landed → 4. report the displayed value verbatim.

## Steps
- Verify the whole chain on a fresh install: open it —
  `crossdive phone app com.google.android.calculator` (Android) or click the Dock icon (desktop) →
  `crossdive screen` → click `7`, `×`, `8`, `=` by `--id` → re-read and quote the result line (`56`).
- Enter a long number without clicking forty keys: click the display once to focus it, then
  `crossdive type "123456789" --device android` and re-read the display.
- Clear between problems: click `AC` (or `crossdive key "esc"` on desktop) and re-read to confirm the
  display shows `0` before starting the next one.
- Copy a result: desktop → `crossdive key "cmd+c"` after clicking the display; Android → long-press the
  display (`crossdive click --device android --x 500 --y 250 --hold 1`) then re-read the popup.
- Switch to the scientific keypad (Android): swipe the keypad left or tap the `⌄`/expand chevron, then
  `crossdive screen` again — new ids, old ones are dead.

## Never without asking
- Nothing here is outward-facing, so no confirmation is required for arithmetic.
- Still ask before: installing an app from a result, or tapping anything that leaves the calculator.

## Failure branches
- Click lands but the display does not change → the keypad was not focused; click the display row first,
  then the key, then re-read.
- Desktop calculator is a small window: `crossdive screen` may report the wrong window if another app is
  frontmost — click the calculator's title bar row first, or `crossdive key "cmd+tab"` to it.
- `--id` fails after a while → the snapshot expired (120 s); re-read with `crossdive screen`.
- Split-screen/scientific layout shifts the keypad → never reuse coordinates across layouts; re-read.
