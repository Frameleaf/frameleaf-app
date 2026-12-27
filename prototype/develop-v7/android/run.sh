#!/bin/bash
# android/run.sh <data> [adb serial]: builds the bench, runs it on a connected phone or emulator, brings the pictures back.
set -e; cd "$(dirname "$0")"; SDK=${ANDROID_HOME:-$HOME/Library/Android/sdk}; ADB="$SDK/platform-tools/adb ${2:+-s $2}"; OUT=$(mktemp -d); T=/data/local/tmp/v7
BT=$(printf '%s\n' "$SDK"/build-tools/* | tail -1)
javac --release 17 -cp "$SDK/platforms/android-36/android.jar" -d "$OUT" Bench.java
"$BT/d8" --min-api 33 --lib "$SDK/platforms/android-36/android.jar" --output "$OUT/bench.jar" "$OUT"/*.class
$ADB shell mkdir -p $T; $ADB push -q ../shaders "$1"/{cases.txt,mask.f32,lut.f32} "$1"/*-grid.* "$1"/?-preview.f32 "$OUT/bench.jar" $T/ >/dev/null
$ADB shell CLASSPATH=$T/bench.jar app_process / Bench $T
for i in 0 1 2 3 4 5 6 7 8 9; do $ADB pull -q $T/$i-preview.android.f32 "$1"/ >/dev/null; done; $ADB shell rm -r $T; rm -r "$OUT"
