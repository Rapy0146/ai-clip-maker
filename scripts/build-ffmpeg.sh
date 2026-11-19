#!/bin/bash
# Builds an LGPL FFmpeg + FFprobe for Apple Silicon with ASS subtitle burning
# (libass + FreeType + HarfBuzz + FriBidi + libunibreak), VideoToolbox and
# AudioToolbox, and copies them into src-tauri/resources/bin.
#
# The subtitle stack is built from pinned source tarballs as static libraries
# (not taken from Homebrew) because Homebrew bottles are compiled for the
# current macOS only (minos = host OS) and Homebrew's harfbuzz drags in glib,
# graphite2, gettext and pcre2. Building it ourselves gives self-contained
# binaries that only link system libraries/frameworks and run on macOS 12+
# (matches bundle.macOS.minimumSystemVersion in tauri.conf.json).
#
# License: no --enable-gpl / --enable-nonfree / --enable-version3, so the
# result is LGPL-2.1-or-later. NOTE: GPL-only filters (boxblur, eq, ...) are
# therefore NOT available in this build.
#
# Usage: scripts/build-ffmpeg.sh            (incremental: reuses downloads/builds)
#        CLEAN=1 scripts/build-ffmpeg.sh    (rebuild everything from the tarballs)
# Everything lands in third_party/ffmpeg-src/ (gitignored).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$ROOT/third_party/ffmpeg-src"
mkdir -p "$WORK"
# make/autotools/FFmpeg configure cannot cope with spaces in paths (the repo
# lives in ".../project genius"), so the build goes through a space-free
# symlink to third_party/ffmpeg-src. All files still live in third_party.
case "$WORK" in
  *[[:space:]]*)
    LINK="${TMPDIR:-/tmp}"; LINK="${LINK%/}/aiclip-ffmpeg-src-$(id -u)"
    ln -sfn "$WORK" "$LINK"
    WORK="$LINK" ;;
esac
DL="$WORK/downloads"          # source tarballs (sha256-verified)
SRC="$WORK/src"               # extracted dependency sources
DEPS="$WORK/deps"             # static prefix for libass & friends
PREFIX="$WORK/install"        # FFmpeg --prefix
OUT="$ROOT/src-tauri/resources/bin"
JOBS="${JOBS:-8}"
MACOS_MIN="12.0"

FFMPEG_VERSION="8.1.3"
FFMPEG_URL="https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz"
FFMPEG_SHA256="7138d28c96d9d3e3af4ee3d8cad72741f8ffb40da90c1112235dea3ecd3178a3"

FREETYPE_VERSION="2.15.0"
FREETYPE_URL="https://downloads.sourceforge.net/project/freetype/freetype2/$FREETYPE_VERSION/freetype-$FREETYPE_VERSION.tar.xz"
FREETYPE_SHA256="93cd47eb719c325107f2d3cf087d06299e944c3b48a40b55537302304dea1dd5"
FRIBIDI_VERSION="1.0.18"
FRIBIDI_URL="https://github.com/fribidi/fribidi/releases/download/v$FRIBIDI_VERSION/fribidi-$FRIBIDI_VERSION.tar.xz"
FRIBIDI_SHA256="1de5e8073d035388b71d0b2d452b1da1f8caeea8a7702997b401fe1b6250727f"
HARFBUZZ_VERSION="15.1.0"
HARFBUZZ_URL="https://github.com/harfbuzz/harfbuzz/releases/download/$HARFBUZZ_VERSION/harfbuzz-$HARFBUZZ_VERSION.tar.xz"
HARFBUZZ_SHA256="0fc7c565443a5f4be7da65ac5ee5bd737d9b158dc908708b7689a0a5796b0c8d"
UNIBREAK_VERSION="8.0.1"
UNIBREAK_URL="https://github.com/adah1972/libunibreak/releases/download/libunibreak_${UNIBREAK_VERSION//./_}/libunibreak-$UNIBREAK_VERSION.tar.gz"
UNIBREAK_SHA256="ac0dcc96c395bc86ff7f86f6b91d8b45bc8c39db775f3f1e73f947a11520737b"
LIBASS_VERSION="0.17.5"
LIBASS_URL="https://github.com/libass/libass/releases/download/$LIBASS_VERSION/libass-$LIBASS_VERSION.tar.xz"
LIBASS_SHA256="2dca25c0e0c837ddf00b52011b3f82cac1e4ddd3ad018227806b0c2288864acc"

log() { printf '\n== %s\n' "$*"; }

# ---------------------------------------------------------------- host tools
[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || { echo "macOS arm64 only" >&2; exit 1; }
xcrun --find clang >/dev/null || { echo "Command Line Tools required: xcode-select --install" >&2; exit 1; }
BREW="$(command -v brew || echo /opt/homebrew/bin/brew)"
[ -x "$BREW" ] || { echo "Homebrew required (/opt/homebrew)" >&2; exit 1; }
# Only build tools come from Homebrew. nasm is x86-only (not needed on arm64);
# no codec libraries (x264/x265/...) are used.
for formula in pkgconf; do
  "$BREW" list --versions "$formula" >/dev/null 2>&1 || "$BREW" install "$formula"
done
export PATH="$("$BREW" --prefix)/bin:$PATH"

if [ "${CLEAN:-0}" = 1 ]; then
  log "CLEAN=1: removing previous build trees"
  rm -rf "$SRC" "$DEPS" "$PREFIX" "$WORK/ffmpeg-$FFMPEG_VERSION"
fi
mkdir -p "$DL" "$SRC" "$DEPS/lib/pkgconfig" "$DEPS/include" "$OUT"

# ---------------------------------------------------------------- downloads
fetch() { # url sha256 -> prints local path
  local url="$1" sha="$2" f="$DL/$(basename "$1")"
  if [ ! -f "$f" ] || [ "$(shasum -a 256 "$f" | cut -d' ' -f1)" != "$sha" ]; then
    echo "downloading $url" >&2
    curl -fL --retry 3 --silent --show-error -o "$f.part" "$url"
    mv "$f.part" "$f"
  fi
  local got; got="$(shasum -a 256 "$f" | cut -d' ' -f1)"
  [ "$got" = "$sha" ] || { echo "sha256 mismatch for $f: $got" >&2; exit 1; }
  echo "$f"
}
unpack() { # tarball destdir-parent -> extracts (fresh) and prints the source dir
  local tarball="$1" parent="$2" name
  name="$(tar tf "$tarball" | head -1 | cut -d/ -f1)"
  rm -rf "${parent:?}/$name"
  tar xf "$tarball" -C "$parent"
  [ -d "$parent/$name" ] || { echo "failed to extract $tarball" >&2; exit 1; }
  echo "$parent/$name"
}

# ---------------------------------------------------------------- toolchain
export MACOSX_DEPLOYMENT_TARGET="$MACOS_MIN"
export CC=clang CXX=clang++
ARCHFLAGS="-arch arm64 -mmacosx-version-min=$MACOS_MIN"
export CFLAGS="$ARCHFLAGS -O2"
export CXXFLAGS="$ARCHFLAGS -O2"
export LDFLAGS="$ARCHFLAGS"
export CPPFLAGS="-I$DEPS/include"
# Only our static prefix is visible to pkg-config: nothing from /opt/homebrew
# can leak into the link.
unset PKG_CONFIG_PATH
export PKG_CONFIG_LIBDIR="$DEPS/lib/pkgconfig"

stamp_ok() { [ -f "$DEPS/.stamp-$1" ]; }
stamp()    { touch "$DEPS/.stamp-$1"; }

autotools_build() { # srcdir configure-args...   (env MAKE_DIRS: only build these subdirs)
  local dir="$1"; shift
  ( cd "$dir"
    ./configure --prefix="$DEPS" --enable-static --disable-shared "$@" >build.log 2>&1 \
      || { tail -40 build.log; exit 1; }
    if [ -n "${MAKE_DIRS:-}" ]; then
      for sub in $MAKE_DIRS; do
        make -C "$sub" -j"$JOBS" install >>build.log 2>&1 || { tail -40 build.log; exit 1; }
      done
    else
      make -j"$JOBS" >>build.log 2>&1 || { tail -40 build.log; exit 1; }
      make install >>build.log 2>&1 || { tail -40 build.log; exit 1; }
    fi )
}

# ---------------------------------------------------------------- freetype
if ! stamp_ok "freetype-$FREETYPE_VERSION"; then
  log "freetype $FREETYPE_VERSION"
  d="$(unpack "$(fetch "$FREETYPE_URL" "$FREETYPE_SHA256")" "$SRC")"
  # Only TrueType/OpenType/TTC fonts are needed; no zlib/bzip2/png/brotli
  # (gzip'd PCF, colour PNG bitmaps, WOFF2) keeps freetype2.pc dependency-free.
  autotools_build "$d" --with-zlib=no --with-bzip2=no --with-png=no \
    --with-harfbuzz=no --with-brotli=no
  stamp "freetype-$FREETYPE_VERSION"
fi

# ---------------------------------------------------------------- fribidi
if ! stamp_ok "fribidi-$FRIBIDI_VERSION"; then
  log "fribidi $FRIBIDI_VERSION"
  d="$(unpack "$(fetch "$FRIBIDI_URL" "$FRIBIDI_SHA256")" "$SRC")"
  # library only: the CLI's man page needs help2man, and we don't ship the CLI
  MAKE_DIRS="lib" autotools_build "$d"
  make -C "$d" install-pkgconfigDATA >/dev/null
  stamp "fribidi-$FRIBIDI_VERSION"
fi

# ---------------------------------------------------------------- libunibreak
if ! stamp_ok "libunibreak-$UNIBREAK_VERSION"; then
  log "libunibreak $UNIBREAK_VERSION"
  d="$(unpack "$(fetch "$UNIBREAK_URL" "$UNIBREAK_SHA256")" "$SRC")"
  autotools_build "$d"
  stamp "libunibreak-$UNIBREAK_VERSION"
fi

# ---------------------------------------------------------------- harfbuzz
# Single-file (unity) build of src/harfbuzz.cc with only the FreeType
# integration enabled (no glib/graphite2/icu/cairo/CoreText backends).
if ! stamp_ok "harfbuzz-$HARFBUZZ_VERSION"; then
  log "harfbuzz $HARFBUZZ_VERSION"
  d="$(unpack "$(fetch "$HARFBUZZ_URL" "$HARFBUZZ_SHA256")" "$SRC")"
  ( cd "$d/src"
    $CXX $CXXFLAGS -std=c++11 -fno-exceptions -fno-rtti -fno-threadsafe-statics \
      -fvisibility-inlines-hidden -DNDEBUG \
      -DHAVE_FREETYPE=1 -DHAVE_FT_GET_VAR_BLEND_COORDINATES=1 -DHAVE_FT_SET_VAR_BLEND_COORDINATES=1 \
      -DHAVE_FT_DONE_MM_VAR=1 -DHAVE_FT_GET_TRANSFORM=1 \
      -DHAVE_PTHREAD=1 -DHAVE_UNISTD_H=1 -DHAVE_SYS_MMAN_H=1 -DHAVE_XLOCALE_H=1 -DHAVE_STDBOOL_H=1 \
      -DHAVE_ATEXIT=1 -DHAVE_MPROTECT=1 -DHAVE_SYSCONF=1 -DHAVE_GETPAGESIZE=1 -DHAVE_MMAP=1 \
      -DHAVE_ISATTY=1 -DHAVE_NEWLOCALE=1 -DHAVE_USELOCALE=1 \
      -I"$DEPS/include/freetype2" -c harfbuzz.cc -o harfbuzz.o
    rm -f libharfbuzz.a && ar rcs libharfbuzz.a harfbuzz.o
    install -m 644 libharfbuzz.a "$DEPS/lib/"
    mkdir -p "$DEPS/include/harfbuzz"
    install -m 644 hb.h hb-*.h "$DEPS/include/harfbuzz/"
    sed -e 's/^#mesondefine HB_HAS_FREETYPE$/#define HB_HAS_FREETYPE 1/' \
        -e 's/^#mesondefine \(.*\)$/\/* #undef \1 *\//' \
        hb-features.h.in > "$DEPS/include/harfbuzz/hb-features.h" )
  cat > "$DEPS/lib/pkgconfig/harfbuzz.pc" <<EOF
prefix=$DEPS
libdir=\${prefix}/lib
includedir=\${prefix}/include

Name: harfbuzz
Description: HarfBuzz text shaping library (static, FreeType only)
Version: $HARFBUZZ_VERSION
Requires.private: freetype2
Libs: -L\${libdir} -lharfbuzz
Libs.private: -lc++ -lm
Cflags: -I\${includedir}/harfbuzz
EOF
  stamp "harfbuzz-$HARFBUZZ_VERSION"
fi

# ---------------------------------------------------------------- libass
# CoreText font provider (system fonts via the macOS font database), no
# fontconfig. Fonts can additionally be supplied with the ass filter's fontsdir.
if ! stamp_ok "libass-$LIBASS_VERSION"; then
  log "libass $LIBASS_VERSION"
  d="$(unpack "$(fetch "$LIBASS_URL" "$LIBASS_SHA256")" "$SRC")"
  autotools_build "$d" --disable-fontconfig --enable-coretext --enable-libunibreak \
    --disable-directwrite --disable-test --disable-compare --disable-profile --disable-fuzz
  grep -q 'CORETEXT' "$d/config.h" || { echo "libass built without CoreText" >&2; exit 1; }
  stamp "libass-$LIBASS_VERSION"
fi

# ---------------------------------------------------------------- ffmpeg
log "ffmpeg $FFMPEG_VERSION"
FFSRC="$WORK/ffmpeg-$FFMPEG_VERSION"
if [ ! -x "$FFSRC/configure" ]; then
  FFSRC="$(unpack "$(fetch "$FFMPEG_URL" "$FFMPEG_SHA256")" "$WORK")"
fi
[ "$(cat "$FFSRC/VERSION")" = "$FFMPEG_VERSION" ] || { echo "unexpected FFmpeg VERSION" >&2; exit 1; }

# --disable-autodetect: nothing is picked up implicitly (e.g. from Homebrew);
# every external/system dependency below is explicit.
FFMPEG_FLAGS=(
  --prefix="$PREFIX"
  --arch=arm64 --target-os=darwin --cc=clang --cxx=clang++
  --pkg-config=pkg-config --pkg-config-flags=--static
  --extra-cflags="-mmacosx-version-min=$MACOS_MIN -I$DEPS/include"
  --extra-ldflags="-mmacosx-version-min=$MACOS_MIN -L$DEPS/lib"
  --enable-static --disable-shared
  --disable-autodetect
  --disable-doc --disable-ffplay
  --enable-pthreads
  --enable-videotoolbox --enable-audiotoolbox
  --enable-zlib --enable-bzlib --enable-iconv
  --enable-libass --enable-libfreetype --enable-libharfbuzz --enable-libfribidi
)
( cd "$FFSRC"
  ./configure "${FFMPEG_FLAGS[@]}" >configure.out 2>&1 || { tail -40 configure.out; tail -60 ffbuild/config.log; exit 1; }
  sed -n '/^External libraries:/,/^Enabled/p' configure.out
  grep -E '^License:' configure.out
  make -j"$JOBS" >make.log 2>&1 || { grep -E 'error' make.log | head -40; tail -20 make.log; exit 1; }
  make install >>make.log 2>&1 )

# ---------------------------------------------------------------- install
log "copying to $OUT"
for b in ffmpeg ffprobe; do
  install -m 755 "$PREFIX/bin/$b" "$OUT/$b"
  codesign -v "$OUT/$b" 2>/dev/null || codesign --force -s - "$OUT/$b"
done

log "checks"
"$OUT/ffmpeg" -hide_banner -version | head -1
if "$OUT/ffmpeg" -hide_banner -buildconf | grep -qE -- '--enable-(gpl|nonfree)'; then
  echo "ERROR: GPL/nonfree build" >&2; exit 1
fi
echo "linked libraries:"
otool -L "$OUT/ffmpeg" "$OUT/ffprobe"
if otool -L "$OUT/ffmpeg" "$OUT/ffprobe" | grep -v ':$' | grep -vE '^\s*(/System/Library/|/usr/lib/)'; then
  echo "ERROR: non-system dylib dependency (see above)" >&2; exit 1
fi
echo "minimum macOS: $(otool -l "$OUT/ffmpeg" | awk '/LC_BUILD_VERSION/{f=1} f&&/minos/{print $2; exit}')"
echo "== done"
