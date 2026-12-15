#!/bin/zsh
# 重新编译并签名桌面 helper。所有操作共用一个二进制、一个签名标识。
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
swiftc -O -o bin/cua-helper helper/main.swift \
  -framework ApplicationServices -framework ImageIO \
  -framework UniformTypeIdentifiers -framework AppKit
codesign --force --sign - --identifier local.computer-use.helper bin/cua-helper
echo "built: $(pwd)/bin/cua-helper"
