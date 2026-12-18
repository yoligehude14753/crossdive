#!/usr/bin/env bash
# CrossDive Android helper — build android-helper.dex from plain Java sources.
#
#   ./android-helper/build.sh            # -> helpers/android-helper.dex
#   ANDROID_HOME=/path/sdk ./android-helper/build.sh
#
# Toolchain: javac (JDK 17+) against platforms/android-*/android.jar, then d8 --min-api 29.
# No Gradle, no third-party dependency, no APK. Idempotent; exits non-zero on any failure.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SRC_DIR="$SCRIPT_DIR/src"
BUILD_DIR="$SCRIPT_DIR/build"
CLASSES_DIR="$BUILD_DIR/classes"
DEX_DIR="$BUILD_DIR/dex"
OUT_DEX="$ROOT/helpers/android-helper.dex"
MAX_BYTES=$((200 * 1024))

say() { printf '[android-helper] %s\n' "$*"; }
die() { printf '[android-helper] ERROR: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- SDK
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
[ -d "$SDK" ] || die "Android SDK not found at $SDK (set ANDROID_HOME)"

pick_android_jar() {
  local best="" best_num=-1 jar num
  for jar in "$SDK"/platforms/android-*/android.jar; do
    [ -f "$jar" ] || continue
    num="$(basename "$(dirname "$jar")" | sed 's/[^0-9]//g')"
    num="${num:-0}"
    if [ "$num" -gt "$best_num" ]; then best="$jar"; best_num="$num"; fi
  done
  [ -n "$best" ] || die "no platforms/android-*/android.jar under $SDK"
  printf '%s' "$best"
}

pick_d8() {
  local best="" best_ver="" d8 ver
  for d8 in "$SDK"/build-tools/*/d8; do
    [ -x "$d8" ] || continue
    ver="$(basename "$(dirname "$d8")")"
    if [ -z "$best" ] || [ "$(printf '%s\n%s\n' "$best_ver" "$ver" | sort -V | tail -1)" = "$ver" ]; then
      best="$d8"; best_ver="$ver"
    fi
  done
  [ -n "$best" ] || die "no build-tools/*/d8 under $SDK"
  printf '%s' "$best"
}

ANDROID_JAR="$(pick_android_jar)"
D8="$(pick_d8)"

# ---------------------------------------------------------------- JDK
find_javac() {
  local candidate
  for candidate in \
    "${JAVA_HOME:-}/bin/javac" \
    "/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac" \
    "/opt/homebrew/opt/openjdk@21/bin/javac" \
    "/opt/homebrew/opt/openjdk@17/bin/javac" \
    "/usr/local/opt/openjdk@17/bin/javac" \
    "$(command -v javac 2>/dev/null || true)"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then printf '%s' "$candidate"; return 0; fi
  done
  return 1
}

JAVAC="$(find_javac || true)"
[ -n "${JAVAC:-}" ] || die "no javac found (install a JDK 17+ or set JAVA_HOME)"
JAVAC_VERSION="$("$JAVAC" -version 2>&1 | head -1)"

# d8 is a shell wrapper that needs `java`; point JAVA_HOME/PATH at the JDK we just found.
if [ -z "${JAVA_HOME:-}" ] || [ ! -x "${JAVA_HOME}/bin/java" ]; then
  JAVA_HOME="$(cd "$(dirname "$JAVAC")/.." && pwd)"
  export JAVA_HOME
fi
export PATH="$JAVA_HOME/bin:$PATH"
command -v java >/dev/null 2>&1 || die "no java executable (needed by d8); set JAVA_HOME"

say "sdk         : $SDK"
say "android.jar : $ANDROID_JAR"
say "d8          : $D8"
say "javac       : $JAVAC ($JAVAC_VERSION)"
say "java        : $(command -v java) via JAVA_HOME=$JAVA_HOME"

# ---------------------------------------------------------------- clean
[ -d "$SRC_DIR" ] || die "source directory missing: $SRC_DIR"
rm -rf "$BUILD_DIR"
mkdir -p "$CLASSES_DIR" "$DEX_DIR" "$(dirname "$OUT_DEX")"

# ---------------------------------------------------------------- compile
mapfile -t SOURCES < <(find "$SRC_DIR" -name '*.java' | sort)
[ "${#SOURCES[@]}" -gt 0 ] || die "no .java files under $SRC_DIR"
say "compiling ${#SOURCES[@]} source file(s) for Android bootclasspath (source/target 11)"

# android.jar supplies android.* / framework stubs. JDK >= 12 refuses -bootclasspath with
# -target 11, so use the classpath form first and fall back to the legacy pair on old JDKs.
if ! "$JAVAC" \
      -source 11 -target 11 \
      -classpath "$ANDROID_JAR" \
      -encoding UTF-8 -nowarn -Xlint:none \
      -d "$CLASSES_DIR" \
      "${SOURCES[@]}" 2>"$BUILD_DIR/javac.log"; then
  say "javac (classpath mode) failed, retrying with -source 8 -bootclasspath"
  cat "$BUILD_DIR/javac.log" >&2 || true
  rm -rf "$CLASSES_DIR"
  mkdir -p "$CLASSES_DIR"
  "$JAVAC" \
    -source 8 -target 8 \
    -bootclasspath "$ANDROID_JAR" \
    -encoding UTF-8 -nowarn -Xlint:none \
    -d "$CLASSES_DIR" \
    "${SOURCES[@]}" || die "javac failed"
else
  cat "$BUILD_DIR/javac.log" >&2 || true
fi

mapfile -t CLASSES < <(find "$CLASSES_DIR" -name '*.class' | sort)
[ "${#CLASSES[@]}" -gt 0 ] || die "javac produced no class files"

# ---------------------------------------------------------------- dex
say "dexing ${#CLASSES[@]} class file(s) with --min-api 29"
"$D8" --release --min-api 29 --lib "$ANDROID_JAR" --output "$DEX_DIR" "${CLASSES[@]}" || die "d8 failed"
[ -f "$DEX_DIR/classes.dex" ] || die "d8 produced no classes.dex"

mv -f "$DEX_DIR/classes.dex" "$OUT_DEX"
rm -rf "$BUILD_DIR"

SIZE="$(wc -c < "$OUT_DEX" | tr -d ' ')"
KB="$(awk -v b="$SIZE" 'BEGIN { printf "%.1f", b / 1024 }')"
say "wrote ${OUT_DEX#$ROOT/} — ${SIZE} bytes (${KB} KB)"
if [ "$SIZE" -ge "$MAX_BYTES" ]; then
  die "dex is ${SIZE} bytes, over the 200 KB budget"
fi
say "size budget OK (< 200 KB)"
say "push: adb push helpers/android-helper.dex /data/local/tmp/crossdive-helper.dex"
