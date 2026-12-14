#!/bin/sh
# What CI checks for the Mac app (`npm run check:macos`, macOS with Xcode only): the operation catalog still matches
# Rei's published OpenAPI document, the offline checks pass and the app builds. The build is ad hoc signed unless
# Local.xcconfig names a team.
set -eu
cd "$(dirname "$0")/.."
xcodebuild -version
python3 Tests/catalog.py --check
sh Tests/check.sh
xcodebuild -project Rei.xcodeproj -scheme Rei -configuration Debug -destination "platform=macOS,arch=$(uname -m)" \
  -derivedDataPath "${REI_MACOS_DERIVED_DATA:-.build/DerivedData}" -quiet build
