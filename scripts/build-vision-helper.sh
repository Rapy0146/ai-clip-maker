#!/bin/bash
# Builds the native Vision-framework helper (face/person/saliency analysis of
# video frames + image rasterizer) into src-tauri/resources/bin/vision-helper.
# Needs only the Command Line Tools (swiftc); no Xcode project.
#
# Usage: scripts/build-vision-helper.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC_DIR="$ROOT/native/vision-helper"
OUT_DIR="$ROOT/src-tauri/resources/bin"
OUT="$OUT_DIR/vision-helper"
TARGET="arm64-apple-macos12.0"
mkdir -p "$OUT_DIR"

SDK="$(xcrun --sdk macosx --show-sdk-path)"
TMP_OUT="$(mktemp -d)/vision-helper"
trap 'rm -rf "$(dirname "$TMP_OUT")"' EXIT

echo "== swiftc ($TARGET)"
xcrun swiftc -O -whole-module-optimization -swift-version 5 \
  -target "$TARGET" -sdk "$SDK" \
  -framework AVFoundation -framework Vision -framework CoreImage -framework CoreMedia \
  -framework CoreVideo -framework CoreGraphics -framework ImageIO -framework AppKit \
  -framework UniformTypeIdentifiers \
  "$SRC_DIR"/*.swift -o "$TMP_OUT"

strip -x "$TMP_OUT" 2>/dev/null || true
# ad-hoc signature (strip invalidates the linker's one; arm64 binaries must be signed)
codesign --force --sign - "$TMP_OUT" >/dev/null 2>&1 || true
mv -f "$TMP_OUT" "$OUT"
chmod 755 "$OUT"

echo "== done: $OUT"
"$OUT" version
file "$OUT"
