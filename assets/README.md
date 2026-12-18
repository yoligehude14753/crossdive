# assets/

`demo.gif` (referenced from the README first screen) is **not committed**.

Reason: an honest demo recording captures whatever is on the recording machine's
desktop. Regenerate it on a clean desktop instead of shipping someone's screen.

## Regenerate

```bash
# Demo 1 — desktop (Skydive-style): app window on the right, action ripples via the real CLI
./scripts/record-desktop-demo.sh              # excalidraw.com
./scripts/record-desktop-demo.sh --stage local # offline fallback page
./scripts/record-desktop-demo.sh --dry-run     # print the crop rect + action list only

# Demo 2 — Android background virtual display streamed next to the terminal
./scripts/record-phone-demo.sh
./scripts/record-phone-demo.sh --dry-run
```

Both scripts need: screen-recording permission, `ffmpeg`, and a **clean desktop**
(no private windows inside the recorded rect — they print the rect first).
Output: `assets/demo-{desktop,phone}.mp4` (≤3 MB, 1080p) + matching `.gif` (≤3 MB).

Target: `assets/demo.gif` ≤ 5 MB, first frame already shows the top status pill.

For the promotional cut (plan §6.3) record two panes side by side instead:
left = Codex/Claude Code on Windows or macOS with the pill + ripple visible,
right = `http://127.0.0.1:27190/stream` (the Android background display).
Keep it free of real names, card numbers and notification popups.
