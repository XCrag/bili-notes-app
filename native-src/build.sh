#!/bin/sh
# 编译 mac Tier1 sidecar 到 bin-native/。源码变更后重跑即可。
set -eu

dir=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
out="$dir/../bin-native"
mkdir -p "$out"

echo "[build] extract_frame…"
swiftc "$dir/extract_video_frame.swift" -o "$out/extract_frame"

echo "[build] ocr_json…"
swiftc "$dir/ocr_json.swift" -o "$out/ocr_json"

echo "✅ built: $out/extract_frame, $out/ocr_json"
