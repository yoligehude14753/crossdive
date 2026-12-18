#!/usr/bin/env bash
# CrossDive Demo 1 · Desktop (Skydive-style), 14 s, one command:
#   stage (Chrome app window on the right 68%) → real repo CLI actions → screencapture → ffmpeg
#
#   ./scripts/record-desktop-demo.sh                  # real app window, excalidraw.com
#   ./scripts/record-desktop-demo.sh --stage local    # offline fallback, scripts/desktop-stage.html
#   ./scripts/record-desktop-demo.sh --dry-run        # print crop rect + action list, touch nothing
#
# Output: assets/demo-desktop.mp4 (H.264 30 fps, ≤3 MB) + assets/demo-desktop.gif (1000 px / 15 fps, ≤3 MB)
#
# Layout: left 32 % = this terminal (commands + ✓ lines scroll there), right 68 % = the app window.
# The crop rect is the usable screen minus the menu bar (and minus the Dock, which Finder already
# excludes), so nothing private from the menu bar leaks into the frame.
#
# Privacy by construction: Chrome runs on a throwaway --user-data-dir, so the window has no cookies,
# no logins, no bookmark bar, no other tabs — and `kill $CHROME_PID` only kills that throwaway
# instance, never the Chrome you are signed into.
#
# Overrides (all optional): TOP_INSET, RECT_DX, RECT_DY, BOX1_FX/FY, BOX2_FX/FY (canvas fractions),
# CHROME_BIN, STEP_SLEEP.
set -euo pipefail

REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$REPO_ROOT"

SECONDS_REC=14
STAGE="excalidraw"
OUT_DIR="assets"
REGION_OVERRIDE=""
DRY_RUN=0
KEEP_MOV=0
ACT_FAIL=0
SIZE_FAIL=0

usage() {
  cat <<'EOF'
record-desktop-demo.sh — 一条命令录完 Demo 1（桌面 / Skydive 风格）

用法:
  ./scripts/record-desktop-demo.sh [选项]

选项:
  --stage <excalidraw|local>  右窗目标页；默认 excalidraw.com，local = scripts/desktop-stage.html（离线兜底）
  --seconds <n>               录制秒数，默认 14
  --out-dir <dir>             产物目录，默认 assets
  --region "x,y,w,h"          手动指定录制区域（点）：默认 = 可用屏幕去掉菜单栏
  --keep-mov                  保留中间 .mov（默认录制完就删）
  --dry-run                   只打印区域坐标与动作序列，不启动 Chrome、不录制、不动你的桌面
  -h, --help                  这份帮助

布局: 左 32% 留给你当前的终端窗口（脚本输出 + ✓ 行会滚在那里），右 68% 是 Chrome 应用窗口。
      开始前脚本会打印录制区域，并等你 3 秒把终端贴到左侧。

可调环境变量: TOP_INSET（默认 25）· RECT_DX/RECT_DY（矩形工具相对窗口左上角像素）
             · BOX1_FX/FY、BOX2_FX/FY（画布比例坐标）· CHROME_BIN · STEP_SLEEP（默认 0.8）
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --keep-mov) KEEP_MOV=1; shift ;;
    --stage) STAGE="${2:-}"; shift 2 ;;
    --stage=*) STAGE="${1#*=}"; shift ;;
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

case "$STAGE" in
  excalidraw|local) ;;
  *) printf '✗ --stage 只能是 excalidraw 或 local（收到：%s）\n' "$STAGE" >&2; exit 2 ;;
esac
[[ "$SECONDS_REC" =~ ^[0-9]+$ ]] || { printf '✗ --seconds 必须是整数\n' >&2; exit 2; }

STEP_SLEEP="${STEP_SLEEP:-0.8}"
TOP_INSET="${TOP_INSET:-25}"
CHROME_BIN="${CHROME_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"

# ── 本仓库 CLI（真实调用，产生真实波纹） ───────────────────────────────────────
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
# Finder 的桌面窗口 bounds = 可用区域（已排除 Dock）；仅用于算坐标，绝不写磁盘。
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

CHROME_X=$((SX + SCREEN_W * 32 / 100))
CHROME_Y=$((SY + TOP_INSET))
CHROME_W=$((SCREEN_W - SCREEN_W * 32 / 100))
CHROME_H=$((SCREEN_H - TOP_INSET))

# 把绝对屏幕像素换算成 crossdive 的 [0,1000] 归一化坐标（对整块屏归一，不是对窗口）
nx() { echo $(( ($1 - SX) * 1000 / SCREEN_W )); }
ny() { echo $(( ($1 - SY) * 1000 / SCREEN_H )); }

RECT_DX="${RECT_DX:-50}"    # Excalidraw 左侧竖排工具条里「矩形」按钮的偏移
RECT_DY="${RECT_DY:-250}"
BOX1_FX="${BOX1_FX:-28}"; BOX1_FY="${BOX1_FY:-42}"
BOX2_FX="${BOX2_FX:-62}"; BOX2_FY="${BOX2_FY:-42}"

RECT_NX=$(nx $((CHROME_X + RECT_DX)));  RECT_NY=$(ny $((CHROME_Y + RECT_DY)))
BOX1_NX=$(nx $((CHROME_X + CHROME_W * BOX1_FX / 100))); BOX1_NY=$(ny $((CHROME_Y + CHROME_H * BOX1_FY / 100)))
BOX2_NX=$(nx $((CHROME_X + CHROME_W * BOX2_FX / 100))); BOX2_NY=$(ny $((CHROME_Y + CHROME_H * BOX2_FY / 100)))

if [[ "$STAGE" == "local" ]]; then
  TARGET_URL="file://$REPO_ROOT/scripts/desktop-stage.html"
else
  TARGET_URL="https://excalidraw.com"
fi

MOV="${TMPDIR:-/tmp}/crossdive-desktop-$$.mov"
PAL="${TMPDIR:-/tmp}/crossdive-desktop-$$-palette.png"
MP4="$OUT_DIR/demo-desktop.mp4"
GIF="$OUT_DIR/demo-desktop.gif"

printf '\n┌─ CrossDive Demo 1 · Desktop ───────────────────────────────\n'
printf '│ 舞台     : %s\n' "$TARGET_URL"
printf '│ 录制区域 : %s   (x,y,w,h，单位 pt；已去掉菜单栏/Dock)\n' "$REGION"
printf '│ 右窗     : Chrome @ %s,%s  %sx%s（屏幕右 68%%）\n' "$CHROME_X" "$CHROME_Y" "$CHROME_W" "$CHROME_H"
printf '│ 左 32%%   : 请把当前终端窗口贴到 %s,%s  %sx%s\n' "$SX" "$((SY + TOP_INSET))" "$((SCREEN_W * 32 / 100))" "$CHROME_H"
printf '│ 时长     : %ss   → %s + %s\n' "$SECONDS_REC" "$MP4" "$GIF"
printf '└────────────────────────────────────────────────────────────\n'

# ── 动作序列（6–8 条，全部走本仓库 CLI，每条点击都带 --label） ────────────────
# 第 1 条照计划：`overlay status` 把状态胶囊打出来；紧随其后的 flash 把目标那句话
# 直接写在胶囊上（`overlay status` 在契约里不吃位置参数，所以文字走带 --label 的 flash）。
ACTIONS=(
  "overlay status"
  "overlay flash --x 500 --y 60 --label Draw a 3-box diagram"
  "click --x $RECT_NX --y $RECT_NY --label Rectangle"
  "click --x $BOX1_NX --y $BOX1_NY --label Place box 1"
  "type Agent"
  "click --x $BOX2_NX --y $BOX2_NY --label Place box 2"
  "type CrossDive"
  "key esc"
)

if [[ $DRY_RUN -eq 1 ]]; then
  printf '\n[dry-run] 将执行 %d 个动作（不会启动 Chrome、不会录制）：\n' "${#ACTIONS[@]}"
  i=0
  for a in "${ACTIONS[@]}"; do
    i=$((i + 1))
    # shellcheck disable=SC2086
    printf '  %d) crossdive %s\n' "$i" "$a"
  done
  printf '\n[dry-run] 录制命令：screencapture -v -V %s -R "%s" <mov>\n' "$SECONDS_REC" "$REGION"
  printf '[dry-run] 转码命令：ffmpeg -c:v libx264 -crf 20 -pix_fmt yuv420p -r 30 → %s\n' "$MP4"
  printf '[dry-run] 两遍调色板：palettegen=stats_mode=diff + paletteuse=dither=bayer:bayer_scale=3 → %s\n' "$GIF"
  printf '[dry-run] 清理：关掉本次 Chrome 临时实例 + crossdive overlay hide\n'
  exit 0
fi

# ── 前置检查 ─────────────────────────────────────────────────────────────────
command -v ffmpeg >/dev/null 2>&1 || { echo '✗ 需要 ffmpeg：brew install ffmpeg' >&2; exit 1; }
command -v screencapture >/dev/null 2>&1 || { echo '✗ 找不到 screencapture（非 macOS？）' >&2; exit 1; }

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
  xd overlay hide >/dev/null 2>&1 || true
  return 0
}
trap cleanup EXIT INT TERM

mkdir -p "$OUT_DIR"

# ── 搭台：Chrome 应用窗口（无地址栏、无书签栏、无登录态） ──────────────────────
CHROME_PROFILE=$(mktemp -d "${TMPDIR:-/tmp}/crossdive-chrome.XXXXXX")
if [[ -x "$CHROME_BIN" ]]; then
  "$CHROME_BIN" \
    --app="$TARGET_URL" \
    --user-data-dir="$CHROME_PROFILE" \
    --no-first-run --no-default-browser-check --disable-features=Translate \
    --window-position="$CHROME_X,$CHROME_Y" --window-size="$CHROME_W,$CHROME_H" \
    >/dev/null 2>&1 &
  CHROME_PID=$!
elif command -v open >/dev/null 2>&1; then
  open -na "Google Chrome" --args \
    --app="$TARGET_URL" \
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

# 等窗口出现，再用 osascript 精确摆位（失败不致命：--window-position 已经摆过）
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

printf '\n▶ %ss 后开始录制，把终端窗口贴到左侧 32%%…\n' "3"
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

# shellcheck disable=SC2086
act overlay status
act overlay flash --x 500 --y 60 --label "Draw a 3-box diagram"
act click --x "$RECT_NX" --y "$RECT_NY" --label "Rectangle"
act click --x "$BOX1_NX" --y "$BOX1_NY" --label "Place box 1"
act type "Agent" --enter
act click --x "$BOX2_NX" --y "$BOX2_NY" --label "Place box 2"
act type "CrossDive" --enter
act key "esc"

wait "$REC_PID" 2>/dev/null || true
REC_PID=""
printf '\n■ 录制结束：%s\n' "$MOV"

if [[ ! -s "$MOV" ]]; then
  echo '✗ 录出来是空文件：给运行本脚本的终端 App 打开「屏幕录制」权限，然后重启它' >&2
  exit 1
fi

# ── 转码：MP4（H.264 / 30fps，≤3 MB）+ GIF（两遍调色板，1000px / 15fps，≤3 MB） ─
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

# ── 收尾：体积断言 ───────────────────────────────────────────────────────────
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
  printf '⚠ %d 个动作返回非 0（多半是坐标没对准；用 RECT_DX/RECT_DY/BOX1_FX 微调，或用 --stage local）\n' "$ACT_FAIL"
fi
if [[ "$fail" -eq 1 ]]; then
  echo '✗ 体积断言失败：调低 --seconds、或把 GIF 的 fps/宽度改小' >&2
  exit 1
fi
echo '✓ 体积断言通过（两个产物都 ≤3 MB）'
