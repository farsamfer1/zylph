#!/usr/bin/env bash
# Rasterise build/icon.svg into the icon set electron-builder consumes.
#
#   build/icon.png          512x512 (source icon for AppImage / desktop)
#   build/icons/NxN.png    16 32 48 64 128 256 512
#
# Chrome renders 512/256/128 straight from the vector (crisp at each size); the
# small sizes are Lanczos-downscaled from the 512 render. No ImageMagick needed.
# Deterministic: same SVG + same Chrome version => same PNG bytes.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

chrome="${CHROME:-google-chrome}"
page="$(mktemp --suffix=.html)"
trap 'rm -f "$page"' EXIT

{
  printf '%s' '<!doctype html><html><head><meta charset="utf-8"><style>'
  printf '%s' 'html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}'
  printf '%s' 'svg{display:block;width:100vw;height:100vh}'
  printf '%s' '</style></head><body>'
  cat build/icon.svg
  printf '%s' '</body></html>'
} >"$page"

render() { # <size> <outfile>
  "$chrome" \
    --headless=new --no-sandbox --disable-gpu --hide-scrollbars \
    --force-device-scale-factor=1 --default-background-color=00000000 \
    --run-all-compositor-stages-before-draw --virtual-time-budget=1500 \
    --window-size="$1,$1" --screenshot="$2" "file://$page" >/dev/null 2>&1
  test -s "$2"
}

mkdir -p build/icons

render 512 build/icon.png
cp build/icon.png build/icons/512x512.png
render 256 build/icons/256x256.png
render 128 build/icons/128x128.png
for s in 64 48 32 16; do
  ffmpeg -y -loglevel error -i build/icon.png -vf "scale=${s}:${s}:flags=lanczos" \
    "build/icons/${s}x${s}.png"
done

ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 build/icon.png
echo "icons written to build/icon.png and build/icons/"
