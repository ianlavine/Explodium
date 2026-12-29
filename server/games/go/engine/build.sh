#!/bin/sh
# Builds public/games/go/engine.wasm. Needs Emscripten (emcc) on the path.
# If the app's engine changes, copy go_engine.c and .h here again first.
cd "$(dirname "$0")" || exit 1
emcc -O3 -std=gnu11 -Wno-macro-redefined goweb.c -o ../../../../public/games/go/engine.wasm --no-entry \
  -sSTANDALONE_WASM -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=33554432 -sSTACK_SIZE=1048576
