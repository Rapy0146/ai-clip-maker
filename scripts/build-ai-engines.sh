#!/bin/bash
# Builds whisper.cpp (speech recognition) and llama.cpp (local language model)
# for Apple Silicon with Metal GPU acceleration, as self-contained static
# binaries, into src-tauri/resources/bin (bundled into the .app later).
#
# Usage: scripts/build-ai-engines.sh      (sources are cloned into third_party/)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TP="$ROOT/third_party"
OUT="$ROOT/src-tauri/resources/bin"
WHISPER_TAG="v1.9.5"
LLAMA_TAG="b12550"
JOBS="$(sysctl -n hw.ncpu)"
mkdir -p "$TP" "$OUT"

[ -d "$TP/whisper.cpp" ] || git clone --depth 1 --branch "$WHISPER_TAG" https://github.com/ggml-org/whisper.cpp "$TP/whisper.cpp"
[ -d "$TP/llama.cpp" ]   || git clone --depth 1 --branch "$LLAMA_TAG"   https://github.com/ggml-org/llama.cpp   "$TP/llama.cpp"

COMMON=(-DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON
        -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=12.0 -DGGML_NATIVE=OFF)

echo "== whisper.cpp"
cmake -S "$TP/whisper.cpp" -B "$TP/whisper.cpp/build" "${COMMON[@]}" \
  -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DWHISPER_SDL2=OFF >/dev/null
cmake --build "$TP/whisper.cpp/build" --target whisper-cli -j "$JOBS" >/dev/null
cp "$TP/whisper.cpp/build/bin/whisper-cli" "$OUT/whisper-cli"

echo "== llama.cpp"
cmake -S "$TP/llama.cpp" -B "$TP/llama.cpp/build" "${COMMON[@]}" \
  -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_CURL=OFF -DLLAMA_OPENSSL=OFF >/dev/null
cmake --build "$TP/llama.cpp/build" --target llama-server -j "$JOBS" >/dev/null
cp "$TP/llama.cpp/build/bin/llama-server" "$OUT/llama-server"

strip -x "$OUT/whisper-cli" "$OUT/llama-server" 2>/dev/null || true
echo "== done"
ls -la "$OUT"
otool -L "$OUT/whisper-cli" "$OUT/llama-server" | grep -v ":" | grep -vE "/System/|/usr/lib/" || echo "no external libraries — self-contained"
