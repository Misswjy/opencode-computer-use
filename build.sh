#!/bin/zsh
# 编译并签名 macOS 身份和权限检查 helper。
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
swiftc -O -o bin/cua-helper helper/main.swift helper/Glow.swift helper/Stream.swift -framework ApplicationServices -framework AppKit -framework ScreenCaptureKit -framework VideoToolbox -framework CoreMedia -framework CoreVideo
codesign --force --sign - --identifier local.computer-use.helper bin/cua-helper
codesign --verify --strict -R='identifier "local.computer-use.helper"' bin/cua-helper
echo "built: $(pwd)/bin/cua-helper"
