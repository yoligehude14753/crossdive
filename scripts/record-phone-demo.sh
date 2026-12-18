#!/usr/bin/env bash
# CrossDive Demo 2 · Android background display, 14 s, one command:
#   stage (terminal left 52% + live phone preview right 48%) → real repo CLI actions → screencapture → ffmpeg
#
#   ./scripts/record-phone-demo.sh
#   ./scripts/record-phone-demo.sh --dry-run     # print crop rect + action list, touch nothing
#
# Output: assets/demo-phone.mp4 (H.264 30 fps, ≤3 MB) + assets/demo-phone.gif (1000 px / 15 fps, ≤3 MB)
#
# The right pane is http://127.0.0.1:27190/stream, i.e. the phone's *background* virtual display —
# never the phone's main screen. Chrome letterboxes a portrait page inside a landscape window; that
# is expected and reads fine in the frame.
#
# Privacy by construction: Chrome runs on a throwaway --user-data-dir (no cookies, no logins, no
# bookmark bar), and cleanup only kills that throwaway instance.
#
# Overrides (all optional): TOP_INSET, PREVIEW_URL, CHROME_BIN, STEP_SLEEP, BG_WAIT_SECS.
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$REPO_ROOT"

SECONDS_REC=14
OUT_DIR="assets"
REGION_OVERRIDE=""
DRY_RUN=0
KEEP_MOV=0
ACT_FAIL=0

usage() {
  cat <<'EOF'
record-phone-demo.sh — 一条命令录完 Demo 2（Android 后台虚拟屏）

用法:
  ./scripts/record-phone-demo.sh [选项]

选项:
  --seconds <n>          录制秒数，默认 14
  --out-dir <dir>        产物目录，默认 assets
  --region "x,y,w,h"     手动指定录制区域（点）：默认 = 可用屏幕去掉菜单栏
  --keep-mov             保留中间 .mov（默认录制完就删）
  --dry-run              只打印区域坐标与动作序列，不启动 Chrome、不录制、不动桌面/手机
  -h, --help             这份帮助

布局: 左 52% 是你当前的终端窗口（命令与 ✓ 行滚在这里），右 48% 是 127.0.0.1:27190/stream 的
      手机竖屏实时预览。开始前脚本会打印录制区域，并等你 3 秒把终端贴到左侧。

前置: 会先 curl 127.0.0.1:27190/health；不通就自动 `phone bg start` 并等就绪，
      等不到就以清晰的错误退出（不会静默录一段黑屏）。

可调环境变量: TOP_INSET（默认 25）· PREVIEW_URL · CHROME_BIN · STEP_SLEEP（默认 0.9）
             · BG_WAIT_SECS（默认 20）
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --keep-mov) KEEP_MOV=1; shift ;;
    --seconds) SECONDS_REC="${2:-}"; shift 2 ;;
    --seconds=*) SECONDS_REC="${1#*=}"; shift ;;
    --out-dir) OUT_DIR="${2:-}"; shift 2 ;;
    --out-dir=*) OUT_DIR="${1#*=}"; shift ;;
    --region) REGION_OVERRIDE="${2:-}"; shift 2 ;;
    --region=*) REGION_OVERRIDE="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) printf '未知参数：%s\n\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

[[ "$SECONDS_REC" =~ ^[0-9]+$ ]] || { printf '✗ --seconds 必须是整数\n' >&2; exit 2; }

STEP_SLEEP="${STEP_SLEEP:-0.9}"
TOP_INSET="${TOP_INSET:-25}"
BG_WAIT_SECS="${BG_WAIT_SECS:-20}"
CHROME_BIN="${CHROME_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
PREVIEW_URL="${PREVIEW_URL:-http://127.0.0.1:27190/stream}"
HEALTH_URL="${PREVIEW_URL%/stream}/health"

xd() {
  if [[ -f "$REPO_ROOT/dist/src/cli.js" ]]; then
    node "$REPO_ROOT/dist/src/cli.js" "$@"
  else
    node --import tsx "$REPO_ROOT/src/cli.ts" "$@"
  fi
}

if [[ "$(uname -s)" != "Darwin" ]]; then
  printf '✗ 这个脚本用 macOS 的 screencapture/osascript 取景，请在 macOS 上跑\n' >&2
  exit 1
fi

# ── 屏幕几何 ──────────────────────────────────────────────────────────────────
BOUNDS=$(osascript -e 'tell application "Finder" to get bounds of window of desktop' 2>/dev/null || true)
if [[ "$BOUNDS" =~ ^(-?[0-9]+),\ *(-?[0-9]+),\ *(-?[0-9]+),\ *(-?[0-9]+)$ ]]; then
  SX="${BASH_REMATCH[1]}"; SY="${BASH_REMATCH[2]}"
  SX2="${BASH_REMATCH[3]}"; SY2="${BASH_REMATCH[4]}"
else
  echo "⚠ 拿不到桌面 bounds，退回 1440×880 假设（可用 --region 手动指定）"
  SX=0; SY=0; SX2=1440; SY2=880
fi
SCREEN_W=$((SX2 - SX))
SCREEN_H=$((SY2 - SY))

if [[ -n "$REGION_OVERRIDE" ]]; then
  REGION="$REGION_OVERRIDE"
else
  REGION="$SX,$((SY + TOP_INSET)),$SCREEN_W,$((SCREEN_H - TOP_INSET))"
fi

# 右 48% 给手机预览，左 52% 给终端
CHROME_W=$((SCREEN_W * 48 / 100))
CHROME_X=$((SX2 - CHROME_W))
CHROME_Y=$((SY + TOP_INSET))
CHROME_H=$((SCREEN_H - TOP_INSET))

MOV="${TMPDIR:-/tmp}/crossdive-phone-$$.mov"
PAL="${TMPDIR:-/tmp}/crossdive-phone-$$-palette.png"
MP4="$OUT_DIR/demo-phone.mp4"
GIF="$OUT_DIR/demo-phone.gif"

printf '\n┌─ CrossDive Demo 2 · Android background display ────────────\n'
printf '│ 右窗     : Chrome --app=%s\n' "$PREVIEW_URL"
printf '│ 右窗几何 : %s,%s  %sx%s（屏幕右 48%%，竖屏页会留白）\n' "$CHROME_X" "$CHROME_Y" "$CHROME_W" "$CHROME_H"
printf '│ 录制区域 : %s   (x,y,w,h，单位 pt；已去掉菜单栏/Dock)\n' "$REGION"
printf '│ 左 52%%   : 请把当前终端窗口贴到 %s,%s  %sx%s\n' "$SX" "$((SY + TOP_INSET))" "$((SCREEN_W * 52 / 100))" "$CHROME_H"
printf '│ 时长     : %ss   → %s + %s\n' "$SECONDS_REC" "$MP4" "$GIF"
printf '└────────────────────────────────────────────────────────────\n'

ACTIONS=(
  "phone bg start"
  "phone bg status"
  "phone app com.android.settings"
  "click --device android --x 500 --y 269 --label 搜索设置"
  "type 蓝牙 --device android"
  "scroll down --device android --amount 2"
  "phone bg handoff"
  "phone bg stop"
)

if [[ $DRY_RUN -eq 1 ]]; then
  printf '\n[dry-run] 前置检查：curl -s -m 3 %s（不通则先 crossdive phone bg start 并等就绪）\n' "$HEALTH_URL"
  printf '[dry-run] 将执行 %d 个动作（不会启动 Chrome、不会录制、不会碰手机）：\n' "${#ACTIONS[@]}"
  i=0
  for a in "${ACTIONS[@]}"; do
    i=$((i + 1))
    printf '  %d) crossdive %s\n' "$i" "$a"
  done
  printf '\n[dry-run] 录制命令：screencapture -v -V %s -R "%s" <mov>\n' "$SECONDS_REC" "$REGION"
  printf '[dry-run] 转码命令：ffmpeg -c:v libx264 -crf 20 -pix_fmt yuv420p -r 30 → %s\n' "$MP4"
  printf '[dry-run] 两遍调色板：palettegen=stats_mode=diff + paletteuse=dither=bayer:bayer_scale=3 → %s\n' "$GIF"
  printf '[dry-run] 清理：phone bg stop + 关掉本次 Chrome 临时实例 + overlay hide\n'
  exit 0
fi

command -v ffmpeg >/dev/null 2>&1 || { echo '✗ 需要 ffmpeg：brew install ffmpeg' >&2; exit 1; }
command -v curl >/dev/null 2>&1 || { echo '✗ 需要 curl 做前置健康检查' >&2; exit 1; }

CHROME_PROFILE=""
CHROME_PID=""
REC_PID=""

cleanup() {
  if [[ -n "$REC_PID" ]] && kill -0 "$REC_PID" 2>/dev/null; then
    kill -INT "$REC_PID" 2>/dev/null || true
  fi
  if [[ -n "$CHROME_PID" ]] && kill -0 "$CHROME_PID" 2>/dev/null; then
    kill "$CHROME_PID" 2>/dev/null || true
    wait "$CHROME_PID" 2>/dev/null || true
  fi
  [[ -n "$CHROME_PROFILE" && -d "$CHROME_PROFILE" ]] && rm -rf "$CHROME_PROFILE"
  xd phone bg stop >/dev/null 2>&1 || true
  xd overlay hide >/dev/null 2>&1 || true
  return 0
}
trap cleanup EXIT INT TERM

# ── 前置：后台虚拟屏就绪？ ───────────────────────────────────────────────────
echo
if curl -fsS -m 3 "$HEALTH_URL" >/dev/null 2>&1; then
  echo '✓ 后台虚拟屏已在跑（27190/health 通）'
else
  echo '⋯ 27190/health 不通，先 crossdive phone bg start'
  if ! out=$(xd phone bg start 2>&1); then
    printf '%s\n' "$out" | sed 's/^/  /'
    cat >&2 <<'ERR'
✗ 后台虚拟屏起不来，录制取消（不会录一段黑屏）。按下面顺序排查：
  1) crossdive devices                       → 手机要在 line 里且 online
  2) crossdive phone connect <ip:port>       → 端口是主界面那个，不是配对弹窗里的
  3) crossdive doctor --json                 → 看 ADB / 虚拟屏那两项
ERR
    exit 1
  fi
  printf '%s\n' "$out" | sed 's/^/  /'
  ready=0
  for _ in $(eval echo {1..$BG_WAIT_SECS}); do
    if curl -fsS -m 2 "$HEALTH_URL" >/dev/null 2>&1; then ready=1; break; fi
    sleep 1
  done
  if [[ "$ready" -ne 1 ]]; then
    echo "✗ ${BG_WAIT_SECS}s 内 ${HEALTH_URL} 仍无响应，录制取消" >&2
    exit 1
  fi
  echo '✓ 后台虚拟屏就绪'
fi

mkdir -p "$OUT_DIR"

# ── 搭台：右侧手机预览（无地址栏、无登录态） ─────────────────────────────────
CHROME_PROFILE=$(mktemp -d "${TMPDIR:-/tmp}/crossdive-chrome.XXXXXX")
if [[ -x "$CHROME_BIN" ]]; then
  "$CHROME_BIN" \
    --app="$PREVIEW_URL" \
    --user-data-dir="$CHROME_PROFILE" \
    --no-first-run --no-default-browser-check --disable-features=Translate \
    --window-position="$CHROME_X,$CHROME_Y" --window-size="$CHROME_W,$CHROME_H" \
    >/dev/null 2>&1 &
  CHROME_PID=$!
elif command -v open >/dev/null 2>&1; then
  open -na "Google Chrome" --args \
    --app="$PREVIEW_URL" \
    --user-data-dir="$CHROME_PROFILE" \
    --no-first-run --no-default-browser-check \
    --window-position="$CHROME_X,$CHROME_Y" --window-size="$CHROME_W,$CHROME_H"
  sleep 2
  CHROME_PID=$(pgrep -f "user-data-dir=$CHROME_PROFILE" | head -1 || true)
  if [[ -z "$CHROME_PID" ]]; then
    echo '✗ 找不到 Google Chrome。装一个，或用 CHROME_BIN=<路径> 指定。' >&2
    exit 1
  fi
else
  echo '✗ 找不到 Google Chrome，也没有 open 命令；装 Chrome 后重跑。' >&2
  exit 1
fi

for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  CNT=$(osascript -e 'tell application "System Events" to count windows of process "Google Chrome"' 2>/dev/null || echo 0)
  [[ "${CNT:-0}" -ge 1 ]] && break
  sleep 0.5
done
osascript >/dev/null 2>&1 <<OSA || echo '⚠ osascript 摆位失败（终端没有辅助功能权限），沿用 Chrome 自己的 --window-position'
tell application "System Events"
  tell process "Google Chrome"
    try
      set position of window 1 to {$CHROME_X, $CHROME_Y}
      set size of window 1 to {$CHROME_W, $CHROME_H}
    end try
  end tell
end tell
OSA

xd overlay hide >/dev/null 2>&1 || true
sleep 1

printf '\n▶ 3 秒后开始录制，把终端窗口贴到左侧 52%%…\n'
for n in 3 2 1; do printf '  %s…\n' "$n"; sleep 1; done

printf '● 录制中：%s\n' "$REGION"
screencapture -v -V "$SECONDS_REC" -R "$REGION" "$MOV" >/dev/null 2>&1 &
REC_PID=$!
sleep 0.8

act() {
  printf '\n▸ crossdive %s\n' "$*"
  local out="" rc=0
  out=$(xd "$@" 2>&1) || rc=$?
  if [[ -n "$out" ]]; then printf '%s\n' "$out" | sed 's/^/  /'; fi
  if [[ "$rc" -ne 0 ]]; then
    printf '  ⚠ 该动作返回 %s（录制继续）\n' "$rc"
    ACT_FAIL=$((ACT_FAIL + 1))
  fi
  sleep "$STEP_SLEEP"
  return 0
}

act phone bg status
act phone app com.android.settings
act click --device android --x 500 --y 269 --label "搜索设置"
act type "蓝牙" --device android
act scroll down --device android --amount 2
act phone bg handoff
act phone bg stop

wait "$REC_PID" 2>/dev/null || true
REC_PID=""
printf '\n■ 录制结束：%s\n' "$MOV"

if [[ ! -s "$MOV" ]]; then
  echo '✗ 录出来是空文件：给运行本脚本的终端 App 打开「屏幕录制」权限，然后重启它' >&2
  exit 1
fi

# ── 转码（MP4 ≤3 MB + GIF 两遍调色板 ≤3 MB，超了自动收一档） ─────────────────
LIMIT=$((3 * 1024 * 1024))
size_of() { stat -f%z "$1"; }

encode_mp4() { # $1 crf  $2 宽度
  ffmpeg -y -loglevel error -i "$MOV" -an \
    -vf "scale=$2:-2:flags=lanczos" \
    -c:v libx264 -crf "$1" -pix_fmt yuv420p -r 30 -movflags +faststart "$MP4"
}
encode_gif() { # $1 fps  $2 宽度  $3 颜色数
  ffmpeg -y -loglevel error -i "$MOV" \
    -vf "fps=$1,scale=$2:-1:flags=lanczos,palettegen=stats_mode=diff:max_colors=$3" "$PAL"
  ffmpeg -y -loglevel error -i "$MOV" -i "$PAL" \
    -lavfi "fps=$1,scale=$2:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=3" \
    -loop 0 "$GIF"
}

echo '⋯ 转码 MP4（crf 20 / 1600px 起步，超 3 MB 自动收紧）'
MP4_PROFILE=""
for p in "20 1600" "23 1440" "26 1280" "30 1120"; do
  read -r c w <<<"$p"
  encode_mp4 "$c" "$w"
  MP4_PROFILE="crf $c / ${w}px"
  [[ "$(size_of "$MP4")" -le "$LIMIT" ]] && break
  echo "  超过 3 MB → 收一档（crf $c / ${w}px 不够）"
done

echo '⋯ 转码 GIF（palettegen stats_mode=diff + paletteuse dither=bayer:bayer_scale=3）'
GIF_PROFILE=""
for p in "15 1000 256" "13 1000 192" "12 880 128" "10 800 96" "8 720 64"; do
  read -r f w c <<<"$p"
  encode_gif "$f" "$w" "$c"
  GIF_PROFILE="${f}fps / ${w}px / ${c} 色"
  [[ "$(size_of "$GIF")" -le "$LIMIT" ]] && break
  echo "  超过 3 MB → 收一档（$GIF_PROFILE 不够）"
done

[[ $KEEP_MOV -eq 1 ]] || rm -f "$MOV"
rm -f "$PAL"

echo
echo '┌─ 产物 ─────────────────────────────────────────────────────'
printf '│ MP4 参数 %s\n│ GIF 参数 %s\n' "$MP4_PROFILE" "$GIF_PROFILE"
fail=0
for f in "$MP4" "$GIF"; do
  bytes=$(size_of "$f")
  printf '│ %-26s %8s  %s bytes\n' "$f" "$(du -h "$f" | cut -f1)" "$bytes"
  if [[ "$bytes" -gt "$LIMIT" ]]; then
    printf '│ ✗ %s 超过 3 MB 上限\n' "$f"
    fail=1
  fi
done
printf '└────────────────────────────────────────────────────────────\n'

if [[ "$ACT_FAIL" -gt 0 ]]; then
  printf '⚠ %d 个动作返回非 0（坐标/包名不对，或虚拟屏没起）\n' "$ACT_FAIL"
fi
if [[ "$fail" -eq 1 ]]; then
  echo '✗ 体积断言失败：调低 --seconds、或把 GIF 的 fps/宽度改小' >&2
  exit 1
fi
echo '✓ 体积断言通过（两个产物都 ≤3 MB）'
