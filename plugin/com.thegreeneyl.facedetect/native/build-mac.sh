#!/usr/bin/env bash
# Rebuilds the native YuNet addon for macOS (arm64) and installs it into the
# plugin at mac/arm64/facedetect.uxpaddon, ad-hoc signed for local testing.
#
# Prereqs: Xcode, Homebrew OpenCV (`brew install opencv`). Run from anywhere:
#     bash native/build-mac.sh
#
# This is the exact invocation that produced the working build. It compiles the
# SDK utilities + facedetect.cpp via the SDK's template-dev Xcode project,
# injecting the SDK + OpenCV header/library paths (the stock project sets none).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"            # com.thegreeneyl.facedetect
XCODE_DIR="$(cd "$PLUGIN_DIR/../template-dev/mac" && pwd)"  # the SDK template project

OPENCV="$(brew --prefix opencv)"
DEST="$PLUGIN_DIR/mac/arm64"
ARCH="${ARCH:-arm64}"

echo "Plugin:   $PLUGIN_DIR"
echo "Project:  $XCODE_DIR"
echo "OpenCV:   $OPENCV"
echo "Arch:     $ARCH"

# Keep the SDK's copy of the source in sync with the canonical one.
cp "$SCRIPT_DIR/src/facedetect.cpp" "$XCODE_DIR/facedetect.cpp"

cd "$XCODE_DIR"
rm -rf out
xcodebuild -project sample-1.xcodeproj -configuration Release -arch "$ARCH" \
  HEADER_SEARCH_PATHS="../src/api ../src/utilities $OPENCV/include/opencv4" \
  LIBRARY_SEARCH_PATHS="$OPENCV/lib" \
  OTHER_LDFLAGS="-lopencv_core -lopencv_imgcodecs -lopencv_imgproc -lopencv_objdetect -lopencv_dnn" \
  CONFIGURATION_BUILD_DIR="$PWD/out" \
  CODE_SIGNING_ALLOWED=NO \
  build

mkdir -p "$DEST"
cp "out/sample-uxp-addon.uxpaddon" "$DEST/facedetect.uxpaddon"
codesign --force --sign - "$DEST/facedetect.uxpaddon"

echo
echo "Installed: $DEST/facedetect.uxpaddon"
codesign -v "$DEST/facedetect.uxpaddon" && echo "Signature OK"
echo "Done. Reload the plugin in UDT and click Test."
