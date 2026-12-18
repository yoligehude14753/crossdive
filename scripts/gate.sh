#!/usr/bin/env bash
# CrossDive release gate — 4 checks from the review plan §三.
# Usage: ./scripts/gate.sh            (full: build+test+scan+smoke)
#        ./scripts/gate.sh --fast     (skip the smoke runs)
set -uo pipefail
cd "$(dirname "$0")/.."
FAST="${1:-}"
FAIL=0
say() { printf '\n\033[1m== %s ==\033[0m\n' "$1"; }

say "1/4 build + tests"
npm run clean >/dev/null 2>&1
if npm test 2>&1 | tail -6; then :; else FAIL=1; fi

say "2/4 privacy & terminology scan (must be empty)"
# 术语黑名单属于本机私有数据，放在 scripts/deny-tokens.txt（已 gitignore）。
# 该文件不存在时跳过本项，不影响公开仓库里的构建与测试。
DENY=scripts/deny-tokens.txt
if [ -f "$DENY" ]; then
  PAT=$(grep -v '^\s*#' "$DENY" | grep -v '^\s*$' | paste -sd'|' -)
  HITS=$(grep -rInE "$PAT" \
    --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=internal --exclude="*.dex" --exclude="*.tgz" \
    src helpers skills tests README.md README.zh-CN.md package.json server.json .claude-plugin 2>/dev/null || true)
else
  echo "no $DENY (private list), scan skipped"
  HITS=""
fi
if [ -n "$HITS" ]; then echo "$HITS"; FAIL=1; else echo "CLEAN"; fi

say "3/4 package contents"
PACK=$(npm pack --dry-run 2>&1)
echo "$PACK" | grep -E "LAUNCH\.md|CONTRACT-CLI\.md|internal/" && { echo "!! internal docs are being published"; FAIL=1; }
echo "$PACK" | grep -E "total files|package size" || true

if [ "$FAST" != "--fast" ]; then
  say "4/4 runtime smoke (expects a desktop session with permissions)"
  echo "-- screen (writes the cross-process snapshot)"
  node --import tsx src/cli.ts screen | head -6
  echo "-- click --id 1 in a NEW process (P0-1: must resolve from the snapshot, not fail)"
  node --import tsx src/cli.ts click --id 1 2>&1 | head -3
  echo "-- screen --image (P1-4: bare flag must write a temp file)"
  node --import tsx src/cli.ts screen --image 2>&1 | tail -3
  echo "-- doctor --json (macOS must report real accessibility/screenRecording)"
  node --import tsx src/cli.ts doctor --json | head -c 400; echo
else
  say "4/4 runtime smoke skipped (--fast)"
fi

say "result"
if [ "$FAIL" -eq 0 ]; then echo "GATE PASS"; else echo "GATE FAIL"; fi
exit "$FAIL"
