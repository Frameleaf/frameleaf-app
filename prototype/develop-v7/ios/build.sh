#!/bin/bash
# build.sh <empty folder> <wildcard .mobileprovision> <signing identity>: makes Bench.app with no Xcode project.
# Data/ holds two previews from fixtures.mjs, grids.mjs and run.mjs, with mask.f32, lut.f32 and their lines of cases.txt.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); app="$1/Bench.app"; id=cloud.frameleaf.bench
mkdir -p "$app"
xcrun -sdk iphoneos swiftc -O -swift-version 5 -parse-as-library -target arm64-apple-ios26.0 "$here/Bench.swift" -o "$app/Bench"
cp "$here"/Data/* "$here/../pipeline.metal" "$app/"
cp "$2" "$app/embedded.mobileprovision"
cat > "$app/Info.plist" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$id</string><key>CFBundleName</key><string>Editor Speed Test</string><key>CFBundleExecutable</key><string>Bench</string>
<key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>CFBundleShortVersionString</key><string>1.0</string>
<key>MinimumOSVersion</key><string>26.0</string><key>CFBundleSupportedPlatforms</key><array><string>iPhoneOS</string></array>
<key>UIDeviceFamily</key><array><integer>1</integer></array><key>LSRequiresIPhoneOS</key><true/><key>UILaunchScreen</key><dict/>
<key>UISupportedInterfaceOrientations</key><array><string>UIInterfaceOrientationPortrait</string></array>
</dict></plist>
P
team=$(security cms -D -i "$2" 2>/dev/null | plutil -extract TeamIdentifier.0 raw -)
cat > "$1/bench.entitlements" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>application-identifier</key><string>$team.$id</string><key>com.apple.developer.team-identifier</key><string>$team</string><key>get-task-allow</key><true/></dict></plist>
P
codesign --force --sign "$3" --entitlements "$1/bench.entitlements" "$app"
codesign --verify "$app" && echo "built $app"
